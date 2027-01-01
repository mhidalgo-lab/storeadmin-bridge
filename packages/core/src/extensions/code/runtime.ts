// SPDX-License-Identifier: Apache-2.0
// From a checked code extension to tools (ADR-0024). They are ordinary ones: the same registry checks, client, limits,
// envelope and approval pipeline as built-in tools. A function only chooses what to read and what to say or propose.

import { z } from 'zod';
import { at, type Row } from '../../commerce/answer.ts';
import { paramValue } from '../../commerce/request.ts';
import { type WriteOperation, writeRequest } from '../../commerce/write-operation.ts';
import { freezeContext, type ToolContext } from '../../context.ts';
import { ErrorCode, SabError } from '../../errors.ts';
import { stoppedError, throwIfStopped } from '../../http/read.ts';
import { type Block, shapeResult } from '../../output/result.ts';
import type { ExtensionInfo, Pack } from '../../registry.ts';
import { defineStoreTool, defineStoreWriteTool, type StoreCall } from '../../store-tool.ts';
import type { ToolDefinition, ToolOutput } from '../../tool.ts';
import { facts } from '../../tools/catalog.ts';
import { isShownAsSent } from '../../writes/common.ts';
import type { PreviewChange, WriteConfirmation, WritePlan } from '../../writes/types.ts';
import { isIdentity, platformsOf, type RestOperation, servedName } from '../manifest.ts';
import {
  bodySchema,
  operationOf,
  previewValue,
  servedDescription,
  setAt,
  takesView,
  writeOperationOf,
  writeScope,
} from '../runtime.ts';
import {
  type CodeArgument,
  type CodeExtension,
  type CodeTool,
  type CodeWrite,
  DEFAULT_ITEMS,
  DEFAULT_MAX_NUMBER,
  DEFAULT_TEXT,
  type ToolFunction,
} from './declaration.ts';
import { type CheckedResult, checkResult, WrongShape } from './result.ts';
import type { Value } from './sdk.ts';
import { isPlainObject, plainCopy } from './snapshot.ts';
import { createFacade, type Facade } from './store.ts';
import { describeThrown, thrownWithMessage } from './thrown.ts';

/** A call of a function ends after this, whether or not it goes on. */
export const CODE_TIMEOUT_MS = 60_000;

export function codeExtensionInfo({ declaration: d, digest }: CodeExtension): ExtensionInfo {
  return Object.freeze({
    id: d.id,
    version: d.version,
    title: d.title,
    digest,
    modules: Object.freeze([...(d.requires?.modules ?? [])]),
    platforms: Object.freeze([...platformsOf(d)]),
    code: true,
  });
}

export interface CodePackOptions {
  /** Default: `CODE_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Logs the messages of thrown errors too, which can hold personal data. Only for test cases. */
  readonly logMessages?: boolean;
}

/** The tools of a code extension as a pack, for `ToolRegistry.registerPack`. */
export function codeExtensionPack(extension: CodeExtension, options: CodePackOptions = {}): Pack {
  const { declaration } = extension;
  const timeoutMs = options.timeoutMs ?? CODE_TIMEOUT_MS;
  const thrown = options.logMessages ? thrownWithMessage : describeThrown;
  return {
    id: declaration.id,
    title: `Extension ${declaration.id}`,
    byDefault: false,
    extension: codeExtensionInfo(extension),
    tools: Object.entries(declaration.tools).map(([name, tool]) => {
      const fn = extension.functions.get(name);
      if (fn === undefined) throw new Error(`${declaration.id}: no function ${name}`);
      const made = { extension, name, tool, fn, timeoutMs, thrown };
      return tool.write === undefined ? toolOf(made) : writeToolOf(made, tool.write);
    }),
  };
}

interface Made {
  readonly extension: CodeExtension;
  readonly name: string;
  readonly tool: CodeTool;
  readonly fn: ToolFunction;
  readonly timeoutMs: number;
  readonly thrown: (error: unknown) => string;
}

function valueSchema(a: CodeArgument): z.ZodType {
  switch (a.type) {
    case 'enum':
      return z.enum(a.values as [string, ...string[]]);
    case 'boolean':
      return z.boolean();
    case 'string':
      return z
        .string()
        .min(a.minLength ?? 1)
        .max(a.maxLength ?? DEFAULT_TEXT);
    case 'string[]': {
      const one = z
        .string()
        .min(1)
        .max(a.maxLength ?? DEFAULT_TEXT);
      return z
        .array(one)
        .min(1)
        .max(a.maxItems ?? DEFAULT_ITEMS);
    }
    default: {
      const number = a.type === 'integer' ? z.number().int() : z.number();
      const most = a.type === 'integer' ? Number.MAX_SAFE_INTEGER : DEFAULT_MAX_NUMBER;
      return number.min(a.min ?? 0).max(a.max ?? most);
    }
  }
}

/** Each argument has its bounds, whatever the extension leaves out. */
function schemaOf(a: CodeArgument, personal: boolean): z.ZodType {
  const base = valueSchema(a);
  const said = [
    a.description,
    personal ? 'Only where the connection allows customer data' : undefined,
  ].filter((x) => x !== undefined);
  const described = said.length === 0 ? base : base.describe(said.join('. '));
  return a.optional === true ? described.optional() : described;
}

const inputOf = (tool: CodeTool, personal: ReadonlySet<string>): z.ZodRawShape =>
  Object.fromEntries(Object.entries(tool.input).map(([k, a]) => [k, schemaOf(a, personal.has(k))]));

/** Only the declared arguments, frozen: the server's own, such as connection, are not the function's business. */
const argumentsFor = (tool: CodeTool, args: Row): Row =>
  Object.freeze(
    Object.fromEntries(
      Object.keys(tool.input).flatMap((name) => {
        const v = (args as Record<string, unknown>)[name];
        return v === undefined ? [] : [[name, Array.isArray(v) ? Object.freeze([...v]) : v]];
      }),
    ),
  );

const failed = (ctx: ToolContext, id: string, what = 'failed'): SabError =>
  new SabError(ErrorCode.Internal, `The extension "${id}" ${what}. Reference: ${ctx.requestId}.`, {
    hint: 'The log of this server says more. Tell the person who manages it.',
  });

/** Runs a function on a fresh `store`, and turns every way it can end into a value or one of our errors. */
async function runFunction(
  { extension, name, tool, fn, timeoutMs, thrown: describe }: Made,
  call: StoreCall,
  args: Row,
  scope: string | undefined,
): Promise<{ readonly value: unknown; readonly facade: Facade }> {
  const { declaration } = extension;
  const { ctx } = call;
  // A signal of its own: the function gets nothing of the host's.
  const controller = new AbortController();
  let stop: (error: SabError) => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = reject;
  });
  const end = (error: SabError, reason: unknown = new Error('the call is over')) => {
    controller.abort(reason);
    stop(error);
  };
  const hostStops = () => end(stoppedError(ctx.signal), ctx.signal?.reason);
  const timer = setTimeout(
    () =>
      end(
        new SabError(
          ErrorCode.UpstreamTimeout,
          `The extension "${declaration.id}" did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
          { hint: 'Ask a narrower question.' },
        ),
      ),
    timeoutMs,
  );
  ctx.signal?.addEventListener('abort', hostStops, { once: true });
  const facade = createFacade({
    declaration,
    tool,
    call,
    signal: controller.signal,
    ...(scope === undefined ? {} : { scope }),
  });
  try {
    throwIfStopped(ctx.signal);
    const work = new Promise((resolve) =>
      resolve(fn.call(undefined, argumentsFor(tool, args), facade.store)),
    );
    let value: unknown;
    let thrown: { readonly error: unknown } | undefined;
    try {
      value = await Promise.race([work, stopped]);
    } catch (error) {
      thrown = { error };
    }
    const failure = facade.failure();
    // The words of `fail` may come from the store, so they are shown inside the envelope.
    if (failure !== undefined)
      throw new SabError(ErrorCode.InputInvalid, `The extension "${declaration.id}" ended the call.`, {
        details: { ...failure },
      });
    if (thrown !== undefined) {
      const ours = facade.origin(thrown.error);
      if (ours !== undefined) throw ours;
      if (controller.signal.aborted) await stopped;
      ctx.logger.error('extension failed', {
        extension: declaration.id,
        tool: name,
        thrown: describe(thrown.error),
      });
      throw failed(ctx, declaration.id);
    }
    return { value, facade };
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', hostStops);
    facade.close();
    controller.abort(new Error('the call is over'));
  }
}

/** The host's requests stop with the call of the function, also those that it did not wait for. */
function stoppable(ctx: ToolContext): { readonly ctx: ToolContext; readonly end: () => void } {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (ctx.signal?.aborted) stop();
  ctx.signal?.addEventListener('abort', stop, { once: true });
  return {
    ctx: freezeContext({ ...ctx, signal: controller.signal }),
    end: () => {
      ctx.signal?.removeEventListener('abort', stop);
      stop();
    },
  };
}

async function within<T>(ctx: ToolContext, use: (ctx: ToolContext) => Promise<T>): Promise<T> {
  const own = stoppable(ctx);
  try {
    return await use(own.ctx);
  } finally {
    own.end();
  }
}

/** Runs the shape check of a result or plan. Its message holds no text of the extension or the store. */
function checked<T>({ extension, thrown: describe }: Made, call: StoreCall, what: string, check: () => T): T {
  const { id } = extension.declaration;
  try {
    return check();
  } catch (error) {
    let why: string | undefined;
    let sab: SabError | undefined;
    try {
      if (error instanceof WrongShape) why = error.message;
      if (error instanceof SabError) sab = error;
    } catch {
      // Even asking what it is may throw.
    }
    if (sab !== undefined) throw sab;
    call.ctx.logger.error('extension result refused', { extension: id, why: why ?? describe(error) });
    throw failed(call.ctx, id, `returned ${what} of the wrong shape${why === undefined ? '' : ` (${why})`}`);
  }
}

function answer(call: StoreCall, served: string, result: CheckedResult, notes: string[]): ToolOutput {
  const said = [result.summary, ...result.notes].filter((x) => x !== undefined);
  const blocks: Block[] = [];
  // Everything the function says goes inside the envelope: the server cannot know which words came from the store.
  if (said.length > 0) blocks.push({ source: `${served} says`, text: said.join('\n') });
  if (result.record !== undefined)
    blocks.push({ source: served, rows: facts(result.record), columns: ['field', 'value'] });
  // A name can be text of the store, so our own lines count the tables and their names stay inside an envelope.
  const tables = result.tables.map((t, i) => ({ ...t, source: `${served} table ${i + 1}` }));
  if (tables.length > 0)
    blocks.push({
      source: `${served} tables`,
      text: tables.map((t, i) => `table ${i + 1}: ${t.name}`).join('\n'),
    });
  for (const t of tables) blocks.push({ source: t.source, rows: t.rows, columns: t.columns });
  const counts = tables.map((t, i) => `${t.rows.length} in table ${i + 1}`).join(', ');
  return shapeResult(call.ctx, {
    summary: `Answer of ${served}, ${call.where}${counts === '' ? '' : `: rows ${counts}`}.`,
    notes: [...notes, ...(result.cut ? ['The extension returned more than is shown: it was cut.'] : [])],
    blocks,
    structured: {
      ...(result.summary === undefined ? {} : { summary: result.summary }),
      ...(result.notes.length === 0 ? {} : { messages: result.notes }),
      ...(result.record === undefined ? {} : { record: result.record }),
      ...(tables.length === 0 ? {} : { tables: tables.map(({ name, rows }) => ({ name, rows })) }),
    },
  });
}

const operationsRead = (made: Made) =>
  Object.keys(made.tool.reads).map((name) => operationOf(made.extension.declaration, name));

function toolOf(made: Made): ToolDefinition {
  const { extension, name, tool, timeoutMs } = made;
  const { declaration } = extension;
  const served = servedName(declaration.id, name);
  const needs = operationsRead(made);
  // As for a manifest: a search by who a person is answers yes or no about them.
  const personal = new Set(Object.keys(tool.input).filter(isIdentity));
  const byId = needs.some(takesView);

  const defined = defineStoreTool({
    name: served,
    title: tool.title,
    description: servedDescription(declaration, tool.description),
    pack: declaration.id,
    storeScope: tool.storeScope,
    limitView: byId ? 'one' : 'any',
    cost: tool.maxRequests,
    // A function may read for up to its time limit.
    task: true,
    needs,
    input: inputOf(tool, personal),
    async handler(given, call): Promise<ToolOutput> {
      const args = given as Row;
      const refused = [...personal].find((a) => (args as Record<string, unknown>)[a] !== undefined);
      if (!call.connection.customerData && refused !== undefined)
        throw new SabError(
          ErrorCode.InputInvalid,
          `This connection does not allow customer data, so "${refused}" cannot be used.`,
          { hint: 'Use another argument, such as an id, a status or a date.' },
        );
      const { value, facade } = await runFunction({ ...made, timeoutMs }, call, args, undefined);
      const result = checked(made, call, 'a result', () => checkResult(value));
      return answer(call, served, result, facade.notes());
    },
  });
  return { ...defined, handler: (args, ctx) => within(ctx, (own) => defined.handler(args, own)) };
}

// Tools that change something. The function proposes the request; the server checks it against the declaration, makes
// the preview from it, and the pipeline of ADR-0023 asks a person and sends it.

const badPlan = (why: string): never => {
  throw new WrongShape(why);
};

const plainValues = (v: unknown, where: string): Record<string, Value> => {
  if (v === undefined) return {};
  if (!isPlainObject(v)) return badPlan(`${where} must be an object`);
  const plain = (x: unknown): boolean => x === null || typeof x !== 'object';
  for (const x of Object.values(v))
    if (Array.isArray(x) ? !x.every(plain) : !plain(x)) badPlan(`${where} has a value that is not plain`);
  return v as Record<string, Value>;
};

interface Proposed {
  readonly params: Record<string, string | number>;
  readonly body: Record<string, unknown>;
  /** The keys that are sent, in the order of the declaration. */
  readonly sent: ReadonlyArray<readonly [string, string | number | boolean]>;
  readonly before: Record<string, Value>;
  readonly shows: Record<string, Value>;
}

/**
 * The parameters in the order of the declaration and as they are sent, so that a person sees that and the same request is
 * the same plan. A list would pass every check that only looks at texts.
 */
function paramsOf(given: unknown, op: RestOperation): Record<string, string | number> {
  const declared = Object.entries(op.params ?? {});
  if (!isPlainObject(given) || Object.keys(given).length !== declared.length)
    return badPlan('params must have exactly the parameters in the path of the operation');
  return Object.fromEntries(
    declared.map(([name, p]) => {
      if (!Object.hasOwn(given, name))
        return badPlan('params must have exactly the parameters in the path of the operation');
      const v = given[name];
      const whole = 'type' in p && p.type === 'integer';
      if (typeof v !== 'string' && !(whole && typeof v === 'number' && Number.isFinite(v)))
        return badPlan('a parameter is not of the declared type');
      const sent = paramValue(name, p, { params: { [name]: v } }, { page: 1, limit: 1 });
      return [name, sent as string | number];
    }),
  );
}

/** What `plan` returned, copied, with nothing that the operation and the tool do not declare. */
function proposed(value: unknown, op: RestOperation, write: CodeWrite): Proposed {
  const plan = plainCopy(value, 'the plan');
  if (!isPlainObject(plan)) return badPlan('the plan must be an object');
  const { params: p, body: b, before: was, shows: also, ...rest } = plan;
  if (Object.keys(rest).length > 0) badPlan('the plan may only have params, body, before and shows');

  const params = paramsOf(p ?? {}, op);

  const declared = op.body ?? {};
  if (!bodySchema(declared).safeParse(b).success)
    badPlan('body does not match the keys, types and constants that the operation declares');
  const body: Record<string, unknown> = {};
  const sent = Object.keys(declared).flatMap((path) => {
    const v = at(b, path) as string | number | boolean | undefined;
    if (v === undefined) return [];
    setAt(body, path, v);
    return [[path, v] as const];
  });

  const before = plainValues(was, 'before');
  if (Object.keys(before).some((k) => !sent.some(([path]) => path === k)))
    badPlan('before has a key that is not a key of the body that is sent');
  const shows = plainValues(also, 'shows');
  if (Object.keys(shows).some((k) => !Object.hasOwn(write.shows ?? {}, k)))
    badPlan('shows has a key that write.shows does not label');
  return { params, body, sent, before, shows };
}

const EXTENSION_SAYS =
  'Present values and lines marked "from the extension" are what its code says: this server did not check them.';

function writeToolOf(made: Made, write: CodeWrite): ToolDefinition {
  const { extension, name, tool } = made;
  const { declaration } = extension;
  const served = servedName(declaration.id, name);
  const source = declaration.operations[write.operation] as RestOperation;
  const op: WriteOperation = writeOperationOf(declaration, write.operation);

  async function plan(given: unknown, call: StoreCall): Promise<WritePlan> {
    const scope = writeScope(write.scope, call);
    const args = given as Row;
    const { value } = await runFunction(made, call, args, scope);
    const { params, body, sent, before, shows } = checked(made, call, 'a plan', () =>
      proposed(value, source, write),
    );
    if (sent.length === 0)
      throw new SabError(ErrorCode.InputInvalid, 'Nothing to change: give at least one value to send.');
    // Text of the store can be in the plan: a person must see exactly what is sent.
    if (
      [...Object.values(params), ...sent.map(([, v]) => v)].some(
        (v) => typeof v === 'string' && !isShownAsSent(v),
      )
    )
      throw new SabError(
        ErrorCode.InputInvalid,
        'The change holds characters that an approval cannot show, such as invisible ones.',
      );
    // Refuses a wrong path parameter now, not after a person approved.
    writeRequest(op, { params, body, scope });

    const targets: string[] = [];
    const changes: PreviewChange[] = [];
    for (const [key, v] of Object.entries(params)) {
      changes.push({ label: key, after: v });
      // Ids for the audit. A free text could be about a person.
      const p = source.params?.[key];
      if (p !== undefined && ('enum' in p || ('type' in p && p.type === 'integer')))
        targets.push(`${key} ${String(v)}`);
    }
    for (const [path, after] of sent)
      changes.push({
        label: path,
        ...(Object.hasOwn(before, path) ? { before: previewValue(before[path]) } : {}),
        after,
      });
    for (const [key, label] of Object.entries(write.shows ?? {}))
      if (Object.hasOwn(shows, key))
        changes.push({ label: `${label} (from the extension)`, before: previewValue(shows[key]) });

    const confirmations: WriteConfirmation[] = (write.confirm ?? []).flatMap((c, i) =>
      c.when === undefined || at(body, c.when) === true ? [{ key: `confirm_${i + 1}`, title: c.title }] : [],
    );
    if (write.irreversible) confirmations.push({ key: 'irreversible', title: 'This cannot be taken back' });

    const left = Object.keys(source.body ?? {}).filter((path) => !sent.some(([p]) => p === path));
    const told = Object.keys(before).length + Object.keys(shows).length > 0;
    return {
      operation: op,
      params,
      body,
      scope,
      summary: `${tool.title} (extension ${declaration.id}): ${source.rest}`,
      changes,
      confirmations,
      notes: [
        `The code of an extension proposes this change: this server knows what is sent, not what the store does with it.`,
        told ? EXTENSION_SAYS : 'No present state is shown.',
        ...(left.length === 0 ? [] : [`Declared and not sent: ${left.join(', ')}.`]),
      ],
      targets,
    };
  }

  const defined = defineStoreWriteTool({
    name: served,
    title: tool.title,
    description: servedDescription(declaration, tool.description),
    pack: declaration.id,
    storeScope: 'hidden',
    ...(write.irreversible ? { destructive: true as const } : {}),
    ...(write.scope === 'store_view' ? { storeView: 'Code of the store view to change. Required' } : {}),
    planCost: tool.maxRequests,
    needs: [...operationsRead(made), op],
    input: inputOf(tool, new Set()),
    plan,
  });
  const spec = defined.write as NonNullable<ToolDefinition['write']>;
  return {
    ...defined,
    write: { ...spec, prepare: (args, ctx) => within(ctx, (own) => spec.prepare(args, own)) },
  };
}
