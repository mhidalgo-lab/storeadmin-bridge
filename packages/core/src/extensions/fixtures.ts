// SPDX-License-Identifier: Apache-2.0
// Checks an extension without a store. Each case calls a tool through the real runtime; only the store is replaced, by
// invented answers from the tests file. A request the case does not cover is refused.
import { isInputRequiredResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Platform } from '../commerce/connection.ts';
import { createStores } from '../commerce/stores.ts';
import { createBudget, DEFAULT_LIMITS, systemClock, type ToolContext, webCryptoRandom } from '../context.ts';
import { ERROR_META_KEY, ErrorCode, toToolErrorResult } from '../errors.ts';
import { createLogger } from '../logger.ts';
import type { FetchLike } from '../outbound.ts';
import { envelopeRenderer, newEnvelopeId } from '../output/envelope.ts';
import { forTerminal } from '../output/hidden.ts';
import type { Pack } from '../registry.ts';
import { Secret } from '../secret.ts';
import { parseInput } from '../server.ts';
import type { ToolDefinition, ToolOutput } from '../tool.ts';
import { storeViews } from '../tools/shared.ts';
import { canonicalJson } from '../writes/fingerprint.ts';
import { MemoryWriteApprovals } from '../writes/memory.ts';
import { APPROVAL_INPUT_KEY, runWrite } from '../writes/runner.ts';
import type { CodeExtension } from './code/declaration.ts';
import { codeExtensionPack } from './code/runtime.ts';
import {
  labelName,
  type ManifestOperation,
  platformsOf,
  type RestOperation,
  servedName,
  shownName,
} from './manifest.ts';
import { extensionPack } from './runtime.ts';
import { type Extension, readYaml } from './text.ts';

/** Name of the store views in `answers`, unless the manifest has an operation of that name. */
const VIEWS = 'store_views';
const INVENTED_VIEWS = [
  { id: 1, code: 'default' },
  { id: 2, code: 'fr' },
];
const BODYLESS: ReadonlySet<number> = new Set([204, 205, 304]);

type Row = Record<string, unknown>;
const isObject = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

const reply = z.strictObject({ http_status: z.number().int().min(200).max(599), body: z.unknown() });
/** A plain value is the body of a 200. Another status is written `{ http_status: 404, body: ... }`. */
const answer = z.unknown().transform((v, ctx) => {
  if (!isObject(v) || !Object.hasOwn(v, 'http_status')) return { status: 200, body: v };
  const parsed = reply.safeParse(v);
  if (parsed.success) return { status: parsed.data.http_status, body: parsed.data.body ?? null };
  ctx.addIssue('an answer with http_status has a status from 200 to 599 and at most a body');
  return z.NEVER;
});

const texts = z.array(z.string().min(1)).default([]);
/** The one change that a write must send, as it arrives at the store. */
const writeRequestSchema = z.strictObject({
  method: z.enum(['POST', 'PUT']),
  path: z.string().max(300).describe('From /V1, with the values in it'),
  scope: z.string().max(40).default('all'),
  body: z.unknown(),
});
const caseSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(120)
    .regex(/^\P{Cc}*$/u, 'must be one line'),
  tool: z.string().max(64),
  args: z.record(z.string(), z.unknown()).default({}),
  customer_data: z.boolean().default(false),
  answers: z.record(z.string(), answer).default({}),
  /** For a tool that writes: what the person answers. Default: they approve. */
  approval: z.enum(['approve', 'decline']).optional(),
  expect: z
    .strictObject({
      rows: z.number().int().min(0).optional(),
      error: z.enum(Object.values(ErrorCode) as [ErrorCode, ...ErrorCode[]]).optional(),
      shows: texts,
      hides: texts,
      request: writeRequestSchema.optional(),
    })
    .prefault({}),
});
const fileSchema = z.strictObject({ cases: z.array(caseSchema).min(1).max(200) });
type Case = z.infer<typeof caseSchema>;

/** The shape of a tests file, for the record of the public contract (ADR-0033). */
export function fixtureFileJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(fileSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}

export interface FixtureCase {
  readonly name: string;
  /** Empty when the case passes. */
  readonly failures: readonly string[];
}

export interface FixtureReport {
  /** Why the tests file is refused. No case runs then. */
  readonly errors: readonly string[];
  readonly cases: readonly FixtureCase[];
  /** What the cases do not cover. */
  readonly warnings: readonly string[];
}

/** Whether a REST path, with or without a store view, is this template. */
const pathOf = (rest: string): RegExp => {
  const path = rest.slice(rest.indexOf(' ') + 1);
  return new RegExp(`^(?:/rest(?:/[A-Za-z]\\w*)?|/invented)${path.replace(/\{\w+\}/g, '[^/]+')}$`);
};
const methodOf = (rest: string): string => rest.slice(0, rest.indexOf(' '));

const literals = (rest: string): number => rest.split('/').filter((s) => !s.startsWith('{')).length;

/** The operation of a request. Of two that fit, the one with more fixed parts, then the one the case answers. */
function operationOf(
  operations: Readonly<Record<string, ManifestOperation>>,
  url: URL,
  method: string,
  body: unknown,
  answers: Case['answers'],
): string | undefined {
  const fits = Object.entries(operations).flatMap(([name, op]) => {
    const score =
      'rest' in op
        ? methodOf(op.rest) === method && pathOf(op.rest).test(url.pathname)
          ? literals(op.rest)
          : undefined
        : isObject(body) && body['query'] === op.graphql
          ? 0
          : undefined;
    return score === undefined ? [] : [{ name, score: score * 2 + (Object.hasOwn(answers, name) ? 1 : 0) }];
  });
  return fits.sort((a, b) => b.score - a.score)[0]?.name;
}

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** What the cases are run against: a manifest or a code extension. */
interface Subject {
  readonly id: string;
  readonly operations: Readonly<Record<string, ManifestOperation>>;
  readonly platforms: readonly Platform[];
  readonly pack: Pack;
}

const subjectOf = (extension: Extension | CodeExtension): Subject => {
  const m = 'manifest' in extension ? extension.manifest : extension.declaration;
  return {
    id: m.id,
    operations: m.operations,
    platforms: platformsOf(m),
    pack:
      'manifest' in extension
        ? extensionPack(extension)
        : codeExtensionPack(extension, { logMessages: true }),
  };
};

/** A store that answers from one case, and notes what was wrong with the requests. */
function storeOf({ operations }: Subject, test: Case, called: Set<string>) {
  const failures = new Set<string>();
  /** A retry is the same request again, and the declared cost does not count it. */
  const requests = new Set<string>();
  /** Every request that would change the store. */
  const writes: Array<z.infer<typeof writeRequestSchema>> = [];
  let refused = false;
  const respond = (status: number, body: unknown) =>
    new Response(BODYLESS.has(status) ? null : JSON.stringify(body), { status });
  const noRoute = (failure: string) => {
    failures.add(failure);
    return respond(404, { message: 'Request does not match any route.' });
  };
  const fetch: FetchLike = async (address, init) => {
    const url = new URL(address);
    const body: unknown = init.body === undefined ? undefined : JSON.parse(String(init.body));
    const method = init.method ?? 'GET';
    let name = operationOf(operations, url, method, body, test.answers);
    const views =
      name === undefined && method === 'GET' && pathOf((storeViews as RestOperation).rest).test(url.pathname);
    if (method !== 'GET' && url.pathname !== '/graphql') {
      const path = url.pathname.slice(url.pathname.indexOf('/V1/'));
      const scope = /\/rest\/(\w+)\/V1\//.exec(url.pathname)?.[1] ?? new Headers(init.headers).get('store');
      writes.push({ method: method as 'POST', path, scope: scope ?? '', body });
    }
    if (views) name = VIEWS;
    // After a 401 the server asks for the modules, to tell a bad credential from a missing permission.
    if (name === undefined && refused && url.pathname.endsWith('/V1/modules')) return respond(200, []);
    requests.add(`${address} ${init.body ?? ''}`);
    if (name === undefined) return noRoute(`a request that no operation declares: ${method} ${url.pathname}`);
    called.add(name);
    const given = Object.hasOwn(test.answers, name) ? test.answers[name] : undefined;
    if (given === undefined) {
      if (views) return respond(200, INVENTED_VIEWS);
      return noRoute(`the case has no answer for the operation "${name}"`);
    }
    refused ||= given.status === 401;
    const format = views ? undefined : operations[name]?.answer?.format;
    if (format === 'json-string' && given.status === 200) {
      const text = given.body;
      if (typeof text !== 'string' || (test.expect.error === undefined && !isJson(text)))
        failures.add(
          `answers.${name}: this store answers with JSON inside a string, so write the answer as a text, such as '{"id": 1}'`,
        );
    }
    return respond(given.status, given.body);
  };
  return { fetch, failures, requests, writes };
}

/** The rows of an answer; a single record is one. A code extension may answer with several lists. */
function rowsOf(out: ToolOutput | undefined, code: boolean): Row[] {
  const structured = (out?.structured ?? {}) as Row;
  const { items, record } = structured as { items?: Row[]; record?: Row };
  if (!code) return items ?? (record === undefined ? [] : [record]);
  const { tables } = structured as { tables?: ReadonlyArray<{ rows: Row[] }> };
  return tables?.flatMap((t) => t.rows) ?? (record === undefined ? [] : [record]);
}

async function runCase(
  extension: Subject,
  fromCode: boolean,
  tool: ToolDefinition,
  test: Case,
  called: Set<string>,
): Promise<{ readonly failures: string[]; readonly rows: readonly Row[]; readonly checked?: boolean }> {
  const store = storeOf(extension, test, called);
  /** What a server would only log: the author of a code extension needs it. */
  const logged: string[] = [];
  const logger = createLogger({
    level: 'error',
    sink: (line) => {
      const { thrown, why } = JSON.parse(line) as { thrown?: string; why?: string };
      const said = thrown ?? why;
      if (said !== undefined) logged.push(said.split('\n').slice(0, 3).join(' '));
    },
  });
  const stores = createStores(
    [
      {
        name: 'fixtures',
        ...(extension.platforms.includes('self-managed')
          ? {
              url: 'https://store.example.com',
              platform: 'self-managed',
              credential: { kind: 'bearer', token: new Secret('invented-token') },
            }
          : {
              url: 'https://fixtures.api.commerce.adobe.com/invented',
              platform: 'saas',
              credential: {
                kind: 'ims',
                clientId: 'invented-client',
                orgId: 'INVENTED@AdobeOrg',
                token: new Secret('invented-adobe-token'),
              },
            }),
        customerData: test.customer_data,
        extensions: [extension.id],
        writes: { experimental: true, extensions: [extension.id] },
      },
    ],
    'fixtures',
    { fetch: store.fetch, loginHint: () => '' },
  );
  const context = (): ToolContext => ({
    requestId: '0000000000000000',
    clock: systemClock,
    random: webCryptoRandom,
    logger,
    budget: createBudget(DEFAULT_LIMITS.callBudget),
    limits: DEFAULT_LIMITS,
    stores,
    grantedTools: [tool.name],
    ...(approvals === undefined ? {} : { writes: approvals }),
  });
  const approvals =
    tool.write === undefined
      ? undefined
      : new MemoryWriteApprovals({ clock: systemClock, random: webCryptoRandom, logger });
  const unknown = Object.keys(test.args).filter((a) => !Object.hasOwn(tool.inputSchema.shape, a));
  let out: ToolOutput | undefined;
  let text: string;
  let code: string | undefined;
  /** What the person was asked to approve. */
  let preview = '';
  const ctx = context();
  try {
    if (tool.write === undefined) out = await tool.handler(parseInput(tool, test.args), ctx);
    else {
      const args = parseInput(tool, test.args);
      const client = { canElicitForm: true, canElicitUrl: false };
      const asked = await runWrite(tool, args, ctx, client);
      if (!isInputRequiredResult(asked)) out = asked;
      else {
        const question = asked.inputRequests?.[APPROVAL_INPUT_KEY]?.params as {
          message: string;
          requestedSchema: { properties: Record<string, unknown> };
        };
        preview = [
          question.message,
          ...Object.values(question.requestedSchema.properties).map((p) => (p as { title: string }).title),
        ].join('\n');
        // The fixture plays the person: every box ticked, or a refusal.
        const content = Object.fromEntries(
          Object.keys(question.requestedSchema.properties).map((k) => [k, true]),
        );
        const answered = await runWrite(tool, args, context(), {
          ...client,
          requestState: String(asked.requestState),
          inputResponses: {
            [APPROVAL_INPUT_KEY]:
              test.approval === 'decline' ? { action: 'decline' } : { action: 'accept', content },
          },
        });
        if (isInputRequiredResult(answered)) throw new Error('the change was asked about twice');
        out = answered;
      }
    }
    text = [preview, out.text].filter((t) => t !== '').join('\n');
  } catch (error) {
    const result = toToolErrorResult(error, ctx.requestId, {
      renderUntrusted: envelopeRenderer(newEnvelopeId(ctx.random)),
    });
    text = [preview, (result.content[0] as { text: string }).text].filter((t) => t !== '').join('\n');
    code = (result._meta?.[ERROR_META_KEY] as { code: string } | undefined)?.code;
  }

  const { expect } = test;
  const rows = rowsOf(out, fromCode);
  const failures = [...store.failures];
  if (code !== expect.error) for (const said of logged) failures.push(`the extension logged: ${said}`);
  for (const a of unknown) failures.push(`args.${a}: the tool has no such argument`);
  for (const name of Object.keys(test.answers))
    if (name !== VIEWS && !Object.hasOwn(extension.operations, name))
      failures.push(`answers.${name}: there is no operation of this name`);
  if (store.requests.size > tool.cost)
    failures.push(`${store.requests.size} requests, more than the declared cost of ${tool.cost}`);
  // The first line of the answer, which follows the preview of a write.
  const said = text.slice(preview === '' ? 0 : preview.length + 1).split('\n')[0];
  if (code !== expect.error)
    failures.push(
      expect.error === undefined
        ? `the tool failed: ${said}`
        : `expected ${expect.error}, but ${code === undefined ? 'the tool answered' : said}`,
    );
  else if (expect.rows !== undefined && rows.length !== expect.rows)
    failures.push(`expected ${expect.rows} row(s), got ${rows.length}`);
  for (const s of expect.shows)
    if (!text.includes(s)) failures.push(`the answer does not show ${JSON.stringify(s)}`);
  // Hidden means hidden from both forms of the answer.
  const structured = JSON.stringify(out?.structured ?? {});
  for (const s of expect.hides)
    if (text.includes(s) || structured.includes(JSON.stringify(s).slice(1, -1)))
      failures.push(`the answer shows ${JSON.stringify(s)}, which it must not`);
  if (tool.write === undefined) {
    if (test.approval !== undefined || expect.request !== undefined)
      failures.push('approval and expect.request are only for a tool that writes');
    return { failures, rows };
  }
  const sent = store.writes;
  if (sent.length > 1) failures.push(`${sent.length} changes were sent, and one approval sends one`);
  if (test.approval === 'decline' && sent.length > 0) failures.push('a declined change was sent');
  if (expect.request !== undefined) {
    const [first] = sent;
    if (first === undefined) failures.push('no change was sent');
    else if (canonicalJson(first) !== canonicalJson(expect.request))
      failures.push(`the change sent is ${canonicalJson(first)}`);
  }
  // Rows of a write are its changes, not fields of a record.
  return { failures, rows: [], checked: expect.request !== undefined && sent.length === 1 };
}

const hasValue = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== '' && (!Array.isArray(v) || v.some(hasValue));

/** The tools that no case covers, and what of them none does. */
function uncovered(
  extension: Extension | CodeExtension,
  filled: ReadonlyMap<string, ReadonlySet<string>>,
  checked: ReadonlySet<string>,
): string[] {
  const warnings: string[] = [];
  const noRequest = (name: string) => `tools.${name}: no case checks the change it sends (expect.request)`;
  if (!('manifest' in extension)) {
    // What a function returns is not declared, so there are no columns to cover.
    for (const [name, tool] of Object.entries(extension.declaration.tools))
      if (!filled.has(name)) warnings.push(`tools.${name}: no case`);
      else if (tool.write !== undefined && !checked.has(name)) warnings.push(noRequest(name));
    return warnings;
  }
  const { manifest } = extension;
  for (const [name, tool] of Object.entries(manifest.tools)) {
    const columns = filled.get(name);
    if (columns === undefined) {
      warnings.push(`tools.${name}: no case`);
      continue;
    }
    if (tool.write !== undefined) {
      if (!checked.has(name)) warnings.push(noRequest(name));
      continue;
    }
    const empty = tool.fields.filter((f) => !columns.has(shownName(f)));
    if (empty.length > 0)
      warnings.push(`tools.${name}: no case answered ${empty.join(', ')} with a value that is shown`);
    const unlabelled = tool.fields.filter(
      (f) => Object.hasOwn(manifest.lookups ?? {}, f) && !columns.has(labelName(f)),
    );
    if (unlabelled.length > 0)
      warnings.push(`tools.${name}: no case showed a label for ${unlabelled.join(', ')}`);
  }
  return warnings;
}

/** Runs the cases of a tests file against an extension. Never throws. */
export async function runFixtures(
  extension: Extension | CodeExtension,
  text: string,
): Promise<FixtureReport> {
  const refuse = (errors: string[]): FixtureReport => ({
    errors: errors.map(forTerminal),
    cases: [],
    warnings: [],
  });
  const read = readYaml(text);
  if ('problem' in read) return refuse([`tests: ${read.problem}`]);
  const parsed = fileSchema.safeParse(read.data);
  if (!parsed.success)
    return refuse(
      parsed.error.issues
        .slice(0, 20)
        .map((i) => `${i.path.map(String).join('.') || 'tests'}: ${i.message.slice(0, 200)}`),
    );

  const subject = subjectOf(extension);
  const fromCode = !('manifest' in extension);
  const tools = new Map(subject.pack.tools.map((t) => [t.name, t]));
  const called = new Set<string>();
  /** For each tool with a case, the columns that some answer filled. */
  const filled = new Map<string, Set<string>>();
  /** Tools that write and have a case which checks the request. */
  const checked = new Set<string>();
  const cases: FixtureCase[] = [];
  for (const test of parsed.data.cases) {
    const tool = tools.get(servedName(subject.id, test.tool));
    if (tool === undefined) {
      cases.push({ name: test.name, failures: [`there is no tool "${test.tool}"`] });
      continue;
    }
    const result = await runCase(subject, fromCode, tool, test, called);
    const { failures, rows } = result;
    if (result.checked) checked.add(test.tool);
    cases.push({ name: test.name, failures });
    const columns = filled.get(test.tool) ?? new Set<string>();
    filled.set(test.tool, columns);
    for (const row of rows)
      for (const [column, v] of Object.entries(row)) if (hasValue(v)) columns.add(column);
  }

  const warnings = uncovered(extension, filled, checked);
  for (const name of Object.keys(subject.operations))
    if (!called.has(name)) warnings.push(`operations.${name}: no case calls it`);
  const safe = cases.map((c) => ({ name: forTerminal(c.name), failures: c.failures.map(forTerminal) }));
  return { errors: [], cases: safe, warnings };
}
