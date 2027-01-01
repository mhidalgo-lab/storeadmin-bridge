// SPDX-License-Identifier: Apache-2.0
// The declaration of a code extension (ADR-0024): the data part of its default export. It is checked with the rules of a
// manifest (ADR-0014), by the same code. The functions are kept apart, and are never looked into.
import { z } from 'zod';
import type { Platform } from '../../commerce/connection.ts';
import { forTerminal } from '../../output/hidden.ts';
import { SECRET_FIELD_RE } from '../../registry.ts';
import {
  askedBy,
  checkAsked,
  checkFields,
  FIELD,
  headSchema,
  issueMessages,
  isWrite,
  LINE,
  type ManifestOperation,
  NAME,
  type Operation,
  operationProblems,
  operationsSchema,
  type RestOperation,
  servedName,
  textProblems,
} from '../manifest.ts';
import { takesView } from '../runtime.ts';
import { manifestDigest } from '../text.ts';
import { type Argument, CODE_API_VERSION } from './sdk.ts';
import { copier, deepFreeze, isPlainObject, NotPlain } from './snapshot.ts';

/** With its boxes and what is read back by nobody, a write still fits the budget of a call. */
export const MAX_CODE_REQUESTS = 15;
const MAX_ARGUMENTS = 15;
/** Of one text argument, and what it is when the extension does not say. */
const MAX_TEXT = 5_000;
export const DEFAULT_TEXT = 200;
export const MAX_ITEMS = 500;
export const DEFAULT_ITEMS = 100;
export const DEFAULT_MAX_NUMBER = 1e12;
export const CODE_SERVER_ARGUMENTS: readonly string[] = ['connection', 'store_view', 'approval_id'];

const about = { description: LINE(200).optional(), optional: z.boolean().optional() };
const length = z.number().int().min(1).max(MAX_TEXT).optional();
const integer = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional();
const argumentSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('string'),
    minLength: z.number().int().min(0).max(MAX_TEXT).optional(),
    maxLength: length,
    ...about,
  }),
  z.strictObject({ type: z.literal('integer'), min: integer, max: integer, ...about }),
  z.strictObject({
    type: z.literal('number'),
    min: z.number().optional(),
    max: z.number().optional(),
    ...about,
  }),
  z.strictObject({ type: z.literal('boolean'), ...about }),
  z.strictObject({
    type: z.literal('string[]'),
    maxItems: z.number().int().min(1).max(MAX_ITEMS).optional(),
    maxLength: length,
    ...about,
  }),
  z.strictObject({
    type: z.literal('enum'),
    values: z
      .array(z.string().regex(/^[\w-]{1,40}$/))
      .min(1)
      .max(20),
    ...about,
  }),
]);

const fieldList = z.array(FIELD).max(60);
const toolSchema = z.strictObject({
  title: LINE(40),
  description: z.string().min(30).max(600),
  input: z
    .record(NAME, argumentSchema)
    .refine((a) => Object.keys(a).length <= MAX_ARGUMENTS, `has more than ${MAX_ARGUMENTS} arguments`),
  reads: z
    .record(NAME, z.strictObject({ fields: fieldList.min(1), personalData: fieldList.optional() }))
    .default({}),
  maxRequests: z.number().int().min(0).max(MAX_CODE_REQUESTS),
  storeScope: z.enum(['global', 'hidden']),
  write: z
    .strictObject({
      operation: NAME,
      scope: z.enum(['all', 'store_view']),
      confirm: z
        .array(z.strictObject({ title: LINE(120), when: z.string().max(200).optional() }))
        .min(1)
        .max(5)
        .optional(),
      irreversible: z.boolean().optional(),
      shows: z
        .record(z.string().regex(/^[A-Za-z_]\w{0,39}$/), LINE(80))
        .refine((s) => Object.keys(s).length <= 10, 'has more than 10 labels')
        .optional(),
    })
    .optional(),
});

const declarationSchema = z.strictObject({
  apiVersion: z.literal(CODE_API_VERSION),
  ...headSchema,
  operations: operationsSchema,
  tools: z
    .record(NAME, toolSchema)
    .refine((o) => Object.keys(o).length > 0 && Object.keys(o).length <= 20, 'needs 1 to 20 tools'),
});

/** The shape of a declaration, for the record of the public contract (ADR-0033). */
export function codeDeclarationJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(declarationSchema, { target: 'draft-2020-12', io: 'input' }) as Record<
    string,
    unknown
  >;
}

export type CodeArgument = Argument;

export interface CodeWrite {
  readonly operation: string;
  readonly scope: 'all' | 'store_view';
  readonly confirm?:
    | ReadonlyArray<{ readonly title: string; readonly when?: string | undefined }>
    | undefined;
  readonly irreversible?: boolean | undefined;
  readonly shows?: Readonly<Record<string, string>> | undefined;
}

export interface CodeTool {
  readonly title: string;
  readonly description: string;
  readonly input: Readonly<Record<string, CodeArgument>>;
  readonly reads: Readonly<
    Record<string, { readonly fields: string[]; readonly personalData?: string[] | undefined }>
  >;
  readonly maxRequests: number;
  readonly storeScope: 'global' | 'hidden';
  readonly write?: CodeWrite | undefined;
}

export interface CodeDeclaration {
  readonly apiVersion: typeof CODE_API_VERSION;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly requires?: { readonly modules: string[] } | undefined;
  readonly platforms?: Platform[] | undefined;
  readonly operations: Record<string, ManifestOperation>;
  readonly tools: Record<string, CodeTool>;
}

/** `run` of a tool that reads, `plan` of one that writes. */
export type ToolFunction = (input: unknown, store: unknown) => unknown;

export interface CodeExtension {
  /** A frozen copy of what was checked. Everything the server says and does follows it. */
  readonly declaration: CodeDeclaration;
  /** `sha256:` of the declaration without its version. The code of the functions is not part of it. */
  readonly digest: string;
  /** The declaration as it was written, as JSON: what a team server records, so that a later one can be compared. */
  readonly text: string;
  /** By the name of the tool in the declaration. */
  readonly functions: ReadonlyMap<string, ToolFunction>;
}

export interface CodeCheck {
  readonly extension?: CodeExtension;
  /** Why it is refused. Empty when `extension` is present. */
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface Split {
  readonly data: Record<string, unknown>;
  readonly functions: Map<string, { run?: ToolFunction; plan?: ToolFunction }>;
}

/** Copies the data, and takes `run` and `plan` of each tool out of it. Each property is read once. */
function split(input: unknown): Split {
  if (!isPlainObject(input)) throw new NotPlain('the default export must be an object');
  const copy = copier();
  const data: Record<string, unknown> = {};
  const functions: Split['functions'] = new Map();
  for (const key of Object.keys(input)) {
    const value = input[key];
    if (key === '__proto__') throw new NotPlain('it has a key called __proto__');
    if (key !== 'tools' || !isPlainObject(value)) {
      if (value !== undefined) data[key] = copy(value, key.slice(0, 40), 1);
      continue;
    }
    const tools: Record<string, unknown> = {};
    for (const name of Object.keys(value)) {
      if (name === '__proto__') throw new NotPlain('tools has a key called __proto__');
      const tool = value[name];
      const where = `tools.${name.slice(0, 40)}`;
      if (!isPlainObject(tool)) {
        tools[name] = copy(tool, where, 2);
        continue;
      }
      const own: { run?: ToolFunction; plan?: ToolFunction } = {};
      const rest: Record<string, unknown> = {};
      for (const part of Object.keys(tool)) {
        if (part === '__proto__') throw new NotPlain(`${where} has a key called __proto__`);
        const v = tool[part];
        if (v === undefined) continue;
        if ((part === 'run' || part === 'plan') && typeof v === 'function') own[part] = v as ToolFunction;
        else rest[part] = copy(v, `${where}.${part.slice(0, 40)}`, 3);
      }
      tools[name] = rest;
      functions.set(name, own);
    }
    data[key] = tools;
  }
  return { data, functions };
}

function checkArguments(tool: CodeTool, fail: (what: string) => void): void {
  for (const [name, a] of Object.entries(tool.input)) {
    if (name in Object.prototype) fail(`an argument cannot be called "${name}"`);
    if (SECRET_FIELD_RE.test(name)) fail(`argument "${name}" looks like a secret`);
    if (CODE_SERVER_ARGUMENTS.includes(name))
      fail(`the argument "${name}" belongs to the server: give it another name`);
    if ((a.type === 'integer' || a.type === 'number') && (a.min ?? 0) > (a.max ?? DEFAULT_MAX_NUMBER))
      fail(`input.${name}: min is above max`);
    if (a.type === 'string' && (a.minLength ?? 1) > (a.maxLength ?? DEFAULT_TEXT))
      fail(`input.${name}: minLength is above maxLength`);
  }
}

function checkWrite(
  d: CodeDeclaration,
  tool: CodeTool,
  write: CodeWrite,
  fail: (what: string) => void,
): void {
  if (tool.storeScope !== 'hidden')
    fail('a tool that writes needs storeScope: hidden; write.scope says where');
  const op = Object.hasOwn(d.operations, write.operation) ? d.operations[write.operation] : undefined;
  if (op === undefined) {
    fail(`write.operation: there is no operation "${write.operation}"`);
    return;
  }
  if (!isWrite(op)) {
    fail('write.operation: it must be a POST or PUT');
    return;
  }
  const body = (op as RestOperation).body ?? {};
  for (const c of write.confirm ?? []) {
    if (c.when === undefined) continue;
    const key = Object.hasOwn(body, c.when) ? body[c.when] : undefined;
    // A key that may be left out would leave the store to decide, without a box.
    if (key === undefined || !('type' in key) || key.type !== 'boolean' || key.optional === true)
      fail(`write.confirm.when: "${c.when}" must be a boolean key of the body that is not optional`);
  }
}

function check(d: CodeDeclaration, functions: Split['functions']): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const used = new Set<string>();
  for (const [name, op] of Object.entries(d.operations))
    for (const problem of operationProblems(op)) errors.push(`operations.${name}: ${problem}`);

  for (const [name, t] of Object.entries(d.tools)) {
    const fail = (what: string) => errors.push(`tools.${name}: ${what}`);
    const warn = (what: string) => warnings.push(`tools.${name}: ${what}`);
    if (servedName(d.id, name).length > 64) fail('the served name is longer than 64 characters');
    checkArguments(t, fail);
    const own = functions.get(name);
    if (t.write === undefined) {
      if (own?.run === undefined) fail('needs a function run');
      if (own?.plan !== undefined) fail('plan is only for a tool with write');
      if (Object.keys(t.reads).length === 0 || t.maxRequests < 1)
        fail('a tool that reads needs reads, and maxRequests of at least 1');
    } else {
      if (own?.plan === undefined) fail('needs a function plan');
      if (own?.run !== undefined) fail('run is only for a tool without write');
      if (Object.keys(t.reads).length > 0 && t.maxRequests < 1) fail('reads needs maxRequests of at least 1');
      used.add(t.write.operation);
      checkWrite(d, t, t.write, fail);
      const op = d.operations[t.write.operation];
      if (op !== undefined && 'rest' in op) warn(`CHANGES the store: ${op.rest}`);
    }
    for (const [opName, read] of Object.entries(t.reads)) {
      used.add(opName);
      const op = Object.hasOwn(d.operations, opName) ? d.operations[opName] : undefined;
      if (op === undefined) {
        fail(`reads: there is no operation "${opName}"`);
        continue;
      }
      if (isWrite(op)) {
        fail(`reads.${opName}: it changes the store, so it cannot be read`);
        continue;
      }
      // Refused here, or every call with a store view would fail in use.
      if (takesView(op as Operation) && t.maxRequests < 2)
        fail(
          `reads.${opName}: takes the id of a store view, so maxRequests must be 2 or more: finding it is a request`,
        );
      const marked = read.personalData ?? [];
      const at = (what: string) => fail(`reads.${opName}: ${what}`);
      const warnAt = (what: string) => warn(`reads.${opName}: ${what}`);
      const unmarked = checkFields(read.fields, marked, () => [], at, warnAt);
      checkAsked(read.fields, marked, askedBy(op), true, unmarked, at, warnAt);
    }
    if (t.storeScope === 'global') warn('shown to people limited to some stores');
  }
  for (const name of Object.keys(d.operations))
    if (!used.has(name)) errors.push(`operations.${name}: nothing uses it`);

  const texts: Array<[string, string]> = [['title', d.title]];
  for (const [name, t] of Object.entries(d.tools)) {
    texts.push([`tools.${name}.title`, t.title], [`tools.${name}.description`, t.description]);
    for (const [arg, a] of Object.entries(t.input))
      if (a.description !== undefined) texts.push([`tools.${name}.input.${arg}`, a.description]);
    for (const [i, c] of (t.write?.confirm ?? []).entries())
      texts.push([`tools.${name}.write.confirm.${i}.title`, c.title]);
    for (const [key, label] of Object.entries(t.write?.shows ?? {}))
      texts.push([`tools.${name}.write.shows.${key}`, label]);
  }
  for (const [name, op] of Object.entries(d.operations)) {
    for (const [path, f] of Object.entries(('rest' in op ? op.body : undefined) ?? {}))
      if ('value' in f && typeof f.value === 'string')
        texts.push([`operations.${name}.body.${path}.value`, f.value]);
    for (const [p, v] of Object.entries(op.params ?? {}))
      if (!('use' in v) && v.description !== undefined)
        texts.push([`operations.${name}.params.${p}`, v.description]);
    if ('graphql' in op) texts.push([`operations.${name}.graphql`, op.graphql.replaceAll('\t', ' ')]);
  }
  errors.push(...textProblems(texts));
  if (!/unofficial/i.test(d.title)) warnings.push('title: say that the extension is unofficial (ADR-0002)');
  return { errors, warnings };
}

const refused = (errors: string[], warnings: string[] = []): CodeCheck => ({
  errors: errors.map(forTerminal),
  warnings: warnings.map(forTerminal),
});

/** Checks the default export of a module. Never throws. */
export async function parseCodeExtension(defaultExport: unknown): Promise<CodeCheck> {
  try {
    const { data, functions } = split(defaultExport);
    const parsed = declarationSchema.safeParse(data);
    if (!parsed.success) return refused(issueMessages(parsed.error.issues, 'extension'));
    const declaration = parsed.data as unknown as CodeDeclaration;
    const { errors, warnings } = check(declaration, functions);
    if (errors.length > 0) return refused(errors, warnings);
    const { version: _version, ...digested } = data;
    return {
      extension: Object.freeze({
        declaration: deepFreeze(declaration),
        digest: await manifestDigest(digested),
        text: JSON.stringify(data),
        functions: new Map(
          [...functions].map(([name, f]) => [name, (f.run ?? f.plan) as ToolFunction] as const),
        ),
      }),
      errors: [],
      warnings: warnings.map(forTerminal),
    };
  } catch (error) {
    // A getter or a proxy may throw anything, so only our own errors are read.
    let why = 'cannot be read';
    try {
      if (error instanceof NotPlain) why = error.message;
    } catch {
      // Even asking what it is may throw.
    }
    return refused([`extension: ${why}`]);
  }
}

/** A recorded `text`, when it still is the declaration of `digest` and this version accepts it. Never throws. */
export async function readCodeDeclaration(
  text: string,
  digest: string,
): Promise<CodeDeclaration | undefined> {
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const { version: _version, ...digested } = data;
    if ((await manifestDigest(digested)) !== digest) return undefined;
    const parsed = declarationSchema.safeParse(data);
    return parsed.success ? (parsed.data as unknown as CodeDeclaration) : undefined;
  } catch {
    return undefined;
  }
}
