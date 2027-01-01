// SPDX-License-Identifier: Apache-2.0
// The extension manifest, version 1 (ADR-0003, ADR-0014). `parseManifest` takes the parsed YAML or JSON of a manifest
// and refuses anything it does not fully understand. A manifest is data: nothing in it is ever executed.
import { z } from 'zod';
import { PLATFORMS, type Platform } from '../commerce/connection.ts';
import { neutralise } from '../output/envelope.ts';
import { forTerminal, markHidden } from '../output/hidden.ts';
import { type CachePolicy, MAX_CACHE_TTL_MS } from '../query-cache.ts';
import { SECRET_FIELD_RE } from '../registry.ts';
import { isShownAsSent } from '../writes/common.ts';

export const MANIFEST_API_VERSION = 'storeadmin-bridge/v1';

export const NAME: z.ZodString = z
  .string()
  .max(40)
  .regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, 'must be snake_case');
/** A field of an answer; a dot goes into a nested object. */
export const FIELD: z.ZodString = z
  .string()
  .max(80)
  .regex(/^(?!.*__proto__)[A-Za-z_]\w*(?:\.[A-Za-z_]\w*){0,3}$/, 'must be a field name, nested with dots');
export const LINE = (max: number): z.ZodString => z.string().min(3).max(max);

const CONDITIONS = ['eq', 'in', 'gteq', 'lteq', 'like'] as const;
const USES = ['store_view', 'page', 'limit'] as const;

const IN = z.literal('query').optional().describe('REST: sent as ?name=value instead of in the path');
const OPTIONAL = z.boolean().optional().describe('Only with in: query: the argument may be left out');

const paramSchema = z
  .union([
    z.strictObject({
      use: z.enum(USES).describe('Filled in by the server: never an argument of the tool'),
      in: IN,
    }),
    z.strictObject({
      type: z.enum(['string', 'integer']),
      in: IN,
      optional: OPTIONAL,
      argument: NAME.optional().describe('Name of the tool argument, when the parameter has another one'),
      description: LINE(200).optional(),
    }),
    z.strictObject({
      enum: z
        .array(z.string().regex(/^[\w-]{1,40}$/))
        .min(1)
        .max(20),
      in: IN,
      optional: OPTIONAL,
      argument: NAME.optional(),
      description: LINE(200).optional(),
    }),
  ])
  .describe('A path parameter, a query-string parameter or a GraphQL variable');

const BODY_PATH = /^[A-Za-z_]\w{0,39}(?:\.[A-Za-z_]\w{0,39}){0,3}$/;
const MAX_BODY_FIELDS = 20;
/** Of a text that a write sends: the longest it may be, and what it is when the manifest does not say. */
const MAX_WRITE_TEXT = 5_000;
export const DEFAULT_WRITE_TEXT = 200;
const ENUM = z
  .array(z.string().regex(/^[\w-]{1,40}$/))
  .min(1)
  .max(20);

const sent = {
  argument: NAME.optional().describe('Name of the tool argument. Default: the path with _ for the dots'),
  description: LINE(200).optional(),
  optional: z.boolean().optional().describe('The argument may be left out, and then the key is not sent'),
};
const bodyFieldSchema = z
  .union([
    z.strictObject({
      value: z
        .union([z.string().max(500), z.number(), z.boolean()])
        .describe('A constant: sent as it is written here'),
    }),
    z.strictObject({
      type: z.enum(['string', 'integer', 'number', 'boolean']),
      maxLength: z.number().int().min(1).max(MAX_WRITE_TEXT).optional().describe('Only for a string'),
      ...sent,
    }),
    z.strictObject({ enum: ENUM, ...sent }),
  ])
  .describe('One key of the body of a write: from an argument of the tool, or a constant');

const answerSchema = z
  .strictObject({
    format: z
      .enum(['json', 'json-string'])
      .default('json')
      .describe('json-string: JSON inside a JSON string'),
    rows: z
      .string()
      .max(80)
      .regex(/^\w+(?:\.\w+){0,4}$/)
      .optional()
      .describe(
        'Where the list is, such as items or data.blogPosts.items. Without it the answer is one record',
      ),
    keyed: z.boolean().default(false).describe('The rows are an object keyed by name instead of a list'),
    total: FIELD.optional().describe('Where the total is. Default for a search: total_count'),
    error: FIELD.optional().describe('A field that is present only when a 200 answer reports a failure'),
  })
  .describe('How to read the answer. Default: a search has its rows in items, anything else is one record');

const shared = {
  params: z.record(z.string().regex(/^[A-Za-z]\w{0,39}$/), paramSchema).optional(),
  answer: answerSchema.optional(),
};
const restSchema = z.strictObject({
  rest: z
    .string()
    .max(200)
    .regex(
      /^(?:GET|POST|PUT) \/V[1-9]\/[A-Za-z0-9_-]+(?:\/(?:[A-Za-z0-9_-]+|\{[A-Za-z]\w*\}))*$/,
      'must be "GET /V1/name/...", "POST ..." or "PUT ...", and the name cannot be a parameter',
    ),
  body: z
    .record(z.string().regex(BODY_PATH, 'must be a key of the body, nested with dots'), bodyFieldSchema)
    .optional()
    .describe('Only for POST and PUT, where it is required: every key that is sent, by its path'),
  search: z
    .record(FIELD, z.array(z.enum(CONDITIONS)).min(1))
    .optional()
    .describe(
      'Fields that can be searched and how. Present, even if empty: the endpoint takes searchCriteria',
    ),
  sort: z
    .array(FIELD)
    .min(1)
    .max(10)
    .optional()
    .describe('Fields to sort by; the first is the default, newest first'),
  ...shared,
});
const graphqlSchema = z.strictObject({ graphql: z.string().min(10).max(4000), ...shared });

const operationSchema = z.union([restSchema, graphqlSchema]);

const scopeSchema = z
  .union([
    z.enum(['global', 'hidden']),
    z.strictObject({ filter: FIELD.describe('A searchable field that holds the store view id') }),
    z.strictObject({ check: FIELD.describe('A field of the record that holds the store view id') }),
    z.strictObject({ param: z.string().max(40).describe('A parameter with use: store_view') }),
  ])
  .describe('How the tool respects a person limited to some store views. hidden: not offered to them');

const toolSchema = z.strictObject({
  title: LINE(40),
  description: z.string().min(30).max(600).describe('What it is for, and which neighbouring tool it is not'),
  operation: NAME,
  fields: z
    .array(FIELD)
    .max(60)
    .default([])
    .describe('The only fields that are ever shown. For a write, those of write.before'),
  personalData: z.array(FIELD).max(60).optional().describe('Hidden unless the project allows customer data'),
  storeScope: scopeSchema,
  write: z
    .strictObject({
      scope: z
        .enum(['all', 'store_view'])
        .describe(
          'Where the change is made: in the whole store, or in the store view of the argument store_view',
        ),
      before: NAME.optional().describe(
        'The reading operation that shows the present state. Without it only a POST that creates something',
      ),
      compare: z
        .record(z.string().regex(BODY_PATH), FIELD)
        .optional()
        .describe('Which key of the body changes which field of before'),
      confirm: z
        .array(
          z.strictObject({
            title: LINE(120).describe('What the person confirms in a box of its own'),
            when: NAME.optional().describe('Only when this boolean argument is true'),
          }),
        )
        .min(1)
        .max(5)
        .optional(),
      irreversible: z.boolean().optional().describe('It cannot be taken back: a box of its own says so'),
    })
    .optional()
    .describe('Required, and only allowed, when the operation is a POST or PUT'),
});

/** What a manifest and a code extension (ADR-0024) say about themselves. */
export const headSchema: {
  readonly id: z.ZodString;
  readonly version: z.ZodString;
  readonly title: z.ZodString;
  readonly requires: z.ZodType<{ modules: string[] } | undefined>;
  readonly platforms: z.ZodType<Platform[] | undefined>;
} = {
  id: z
    .string()
    .max(30)
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'must be kebab-case'),
  version: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/, 'must be a version such as 1.0.0'),
  title: LINE(80),
  requires: z
    .strictObject({
      modules: z
        .array(z.string().regex(/^[A-Za-z0-9]+_[A-Za-z0-9]+$/))
        .min(1)
        .max(10),
    })
    .optional()
    .describe('Used to suggest the extension for a store. Its paths decide whether it works'),
  platforms: z
    .array(z.enum(PLATFORMS))
    .min(1)
    .max(PLATFORMS.length)
    .refine((p) => new Set(p).size === p.length, 'names a platform twice')
    .optional()
    .describe(
      'Where it works. Default: self-managed only. saas: Adobe Commerce as a Cloud Service, which has no PHP modules',
    ),
};
export const operationsSchema: z.ZodType<Record<string, ManifestOperation>> = z
  .record(NAME, operationSchema)
  .refine(
    (o) => Object.keys(o).length > 0 && Object.keys(o).length <= 40,
    'needs 1 to 40 operations',
  ) as z.ZodType as z.ZodType<Record<string, ManifestOperation>>;

const manifestSchema = z.strictObject({
  apiVersion: z.literal(MANIFEST_API_VERSION),
  ...headSchema,
  operations: operationsSchema,
  lookups: z
    .record(FIELD, z.strictObject({ operation: NAME, key: FIELD, label: FIELD }))
    .optional()
    .describe('Adds a label to an id, from a small list that is read once and cached'),
  tools: z
    .record(NAME, toolSchema)
    .refine((o) => Object.keys(o).length > 0 && Object.keys(o).length <= 20, 'needs 1 to 20 tools'),
});

type Opt<T> = T | undefined;
export type ManifestParam =
  | { use: 'store_view' | 'page' | 'limit'; in?: Opt<'query'> }
  | {
      type: 'string' | 'integer';
      in?: Opt<'query'>;
      optional?: Opt<boolean>;
      argument?: Opt<string>;
      description?: Opt<string>;
    }
  | {
      enum: string[];
      in?: Opt<'query'>;
      optional?: Opt<boolean>;
      argument?: Opt<string>;
      description?: Opt<string>;
    };
export interface ManifestAnswer {
  format: 'json' | 'json-string';
  rows?: Opt<string>;
  keyed: boolean;
  total?: Opt<string>;
  error?: Opt<string>;
}
interface OperationParts {
  params?: Opt<Record<string, ManifestParam>>;
  answer?: Opt<ManifestAnswer>;
}
export type BodyField =
  | { value: string | number | boolean }
  | {
      type: 'string' | 'integer' | 'number' | 'boolean';
      maxLength?: Opt<number>;
      argument?: Opt<string>;
      description?: Opt<string>;
      optional?: Opt<boolean>;
    }
  | { enum: string[]; argument?: Opt<string>; description?: Opt<string>; optional?: Opt<boolean> };
export interface ManifestWrite {
  scope: 'all' | 'store_view';
  before?: Opt<string>;
  compare?: Opt<Record<string, string>>;
  confirm?: Opt<Array<{ title: string; when?: Opt<string> }>>;
  irreversible?: Opt<boolean>;
}
export interface RestOperation extends OperationParts {
  rest: string;
  body?: Opt<Record<string, BodyField>>;
  search?: Opt<Record<string, Array<'eq' | 'in' | 'gteq' | 'lteq' | 'like'>>>;
  sort?: Opt<string[]>;
}
export interface GraphqlOperation extends OperationParts {
  graphql: string;
}
export type ManifestOperation = RestOperation | GraphqlOperation;
export interface ManifestTool {
  title: string;
  description: string;
  operation: string;
  fields: string[];
  personalData?: Opt<string[]>;
  storeScope: 'global' | 'hidden' | { filter: string } | { check: string } | { param: string };
  write?: Opt<ManifestWrite>;
}
export interface Manifest {
  apiVersion: 'storeadmin-bridge/v1';
  id: string;
  version: string;
  title: string;
  requires?: Opt<{ modules: string[] }>;
  platforms?: Opt<Platform[]>;
  operations: Record<string, ManifestOperation>;
  lookups?: Opt<Record<string, { operation: string; key: string; label: string }>>;
  tools: Record<string, ManifestTool>;
}

/** Whether an operation changes something: a POST or PUT of an extension. */
export const isWrite = (op: ManifestOperation): boolean => 'rest' in op && !op.rest.startsWith('GET ');

export interface ToolArgument {
  readonly type: 'string' | 'integer' | 'number' | 'boolean' | 'string[]';
  readonly required: boolean;
  readonly enum?: readonly string[];
}

/** Paths that hand out or manage access are never an operation, whatever their method. */
export const DENIED_PATH_RE: RegExp =
  /^\/V\d\/(?:(?:integration|tfa|passkey|analytics|adminuisdk|applepay|payments-sdk|payments-config|oauth2ac|webhooks|eventing|oope_\w+)(?:\/|$)|system\/config(?:\/|$)|customers\/[^/]+\/password(?:\/|$))/i;
const PERSONAL_RE =
  /(?:^|[_.])(?:email|name|firstname|lastname|nickname|phone|telephone|street|address|city|postcode|comment|text|message|ip|dob|taxvat)$/i;
/** What identifies a person whatever the module is: never searched, nor used as a label, without permission. */
const IDENTITY_RE =
  /(?:^|[_.])(?:email(?:_?address)?|(?:first|last|nick|customer)_?name|(?:tele)?phone(?:_?number)?|street|postcode|dob|taxvat)$/i;
export const isIdentity = (name: string): boolean =>
  IDENTITY_RE.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
/** A guess from the name of a field, or of the object it is in. A person decides. */
export const looksPersonal = (field: string): boolean =>
  field.split('.').some((part) => PERSONAL_RE.test(part) || isIdentity(part));
/** Names a label may have without being about a person: the name of a status or of a warehouse. A warning is enough. */
const PLAIN_LABEL_RE = /(?:^|[_.])(?:name|text)$/i;
/** The value of `answer.error` is shown whatever the connection allows, so it must be about a failure. */
const FAILURE_WORD_RE = /^(?:err|errors?|faults?|fail(?:ed|ures?)?|exceptions?|problems?)$/i;
const reportsFailure = (field: string): boolean =>
  (field.split('.').at(-1) ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split('_')
    .some((word) => FAILURE_WORD_RE.test(word));
/** Arguments that every tool has. */
export const SERVER_ARGUMENTS: readonly string[] = ['connection', 'store_view'];
/** The name a field has in an answer: `customer.name` is shown as `customer_name`. */
export const shownName = (field: string): string => field.replaceAll('.', '_');
export const labelName = (field: string): string => `${shownName(field)}_label`;

const SUFFIX: Readonly<Record<(typeof CONDITIONS)[number], string>> = {
  eq: '',
  in: '',
  gteq: '_from',
  lteq: '_to',
  like: '_contains',
};

/** Whether the operation is read page by page: then the tool gets `limit` and `cursor`. */
export const isPaged = (op: ManifestOperation): boolean =>
  ('rest' in op && op.search !== undefined) ||
  Object.values(op.params ?? {}).some((p) => 'use' in p && p.use === 'page');

/** Whether the answer is a list for certain. The server cuts one that the store does not page into pages itself. */
export const isList = (op: ManifestOperation): boolean =>
  isPaged(op) || op.answer?.rows !== undefined || op.answer?.keyed === true;

/** Where the value of an argument goes. */
export type ArgumentTarget =
  | { readonly param: string }
  | { readonly field: string; readonly condition: (typeof CONDITIONS)[number] }
  | { readonly body: string }
  | 'paging';
export interface PlannedArgument extends ToolArgument {
  readonly target: ArgumentTarget;
  readonly description?: string;
  /** Of a text in a body. */
  readonly maxLength?: number;
}

/**
 * The arguments a tool gets from its operation: parameters, then search fields or keys of the body. The manifest never
 * lists them.
 */
export function argumentPlan(op: ManifestOperation): Map<string, PlannedArgument> {
  const out = new Map<string, PlannedArgument>();
  const add = (name: string, arg: PlannedArgument) => {
    // Every object already has these: the value of an argument left out would be found all the same.
    if (name in Object.prototype) throw new Error(`an argument cannot be called "${name}"`);
    if (out.has(name)) throw new Error(`two arguments are called "${name}"`);
    out.set(name, arg);
  };
  for (const [name, p] of Object.entries(op.params ?? {})) {
    if ('use' in p) continue;
    add(p.argument ?? name, {
      ...('enum' in p ? { type: 'string', enum: p.enum } : { type: p.type }),
      required: p.optional !== true,
      target: { param: name },
      ...(p.description === undefined ? {} : { description: p.description }),
    });
  }
  for (const [field, conditions] of Object.entries('rest' in op ? (op.search ?? {}) : {})) {
    const search = (type: ToolArgument['type'], condition: (typeof CONDITIONS)[number]) =>
      add(`${shownName(field)}${SUFFIX[condition]}`, { type, required: false, target: { field, condition } });
    if (conditions.includes('in')) search('string[]', 'in');
    else if (conditions.includes('eq')) search('string', 'eq');
    for (const c of ['gteq', 'lteq', 'like'] as const) if (conditions.includes(c)) search('string', c);
  }
  for (const [path, f] of Object.entries(('rest' in op ? op.body : undefined) ?? {})) {
    if ('value' in f) continue;
    add(f.argument ?? shownName(path), {
      ...('enum' in f ? { type: 'string', enum: f.enum } : { type: f.type }),
      required: f.optional !== true,
      target: { body: path },
      ...(f.description === undefined ? {} : { description: f.description }),
      ...('maxLength' in f && f.maxLength !== undefined ? { maxLength: f.maxLength } : {}),
    });
  }
  if (isList(op)) {
    add('limit', { type: 'integer', required: false, target: 'paging' });
    add('cursor', { type: 'string', required: false, target: 'paging' });
  }
  return out;
}

export function toolArguments(op: ManifestOperation): Map<string, ToolArgument> {
  return new Map(
    [...argumentPlan(op)].map(([name, a]) => [
      name,
      { type: a.type, required: a.required, ...(a.enum === undefined ? {} : { enum: a.enum }) },
    ]),
  );
}

/** A colon in a selection. In parentheses it gives an argument or a variable its value. */
function hasAlias(document: string): boolean {
  let inside = 0;
  for (const c of document) {
    if (c === '(') inside++;
    else if (c === ')') inside--;
    else if (c === ':' && inside < 1) return true;
    // Unbalanced: a colon further on could not be told apart.
    if (inside < 0) return true;
  }
  return inside !== 0;
}

/** What is wrong with a GraphQL document, or undefined. One named or anonymous query, no fragments, no introspection. */
export function graphqlProblem(document: string, variables: readonly string[]): string | undefined {
  if (/["#]/.test(document)) return 'may not contain strings or comments: use variables';
  if (/@/.test(document)) return 'may not contain directives';
  if (/\b__/.test(document)) return 'may not use introspection';
  if (hasAlias(document)) return 'may not rename fields (name: field): the real name must be visible';
  let depth = 0;
  let outside = '';
  let bodies = 0;
  for (const c of document) {
    if (c === '{') {
      if (depth === 0) bodies++;
      depth++;
    } else if (c === '}') depth--;
    else if (depth === 0) outside += c;
    if (depth < 0) return 'has unbalanced braces';
  }
  if (depth !== 0) return 'has unbalanced braces';
  if (bodies !== 1 || !/^query\b(?:\s+\w+)?(?:\s*\([^()]*\))?$/.test(outside.trim()))
    return 'must be exactly one query';
  const declared = [...outside.matchAll(/\$(\w+)\s*:/g)].map((m) => m[1] as string).sort();
  if (declared.join() !== [...variables].sort().join()) return 'must declare exactly the variables in params';
  return undefined;
}

export interface ManifestCheck {
  readonly manifest?: Manifest;
  /** Why it is refused. Empty when `manifest` is present. */
  readonly errors: readonly string[];
  /** What a person should look at before installing it. */
  readonly warnings: readonly string[];
}

/** The name a tool is served under: it always carries the extension id, so it cannot replace another tool. */
export const servedName = (manifestId: string, tool: string): string =>
  `${manifestId.replaceAll('-', '_')}_${tool}`;

/** An operation as written: defaults are not filled in yet. */
export type OperationSource = (Omit<RestOperation, 'answer'> | Omit<GraphqlOperation, 'answer'>) & {
  readonly answer?: Partial<ManifestAnswer>;
};

/** A named operation, ready to run: from an extension, or built in. */
export type Operation = ManifestOperation & {
  readonly id: string;
  /** Where it exists. Absent: on every platform. */
  readonly platforms?: readonly Platform[];
  /** Its answers may be kept for a while (ADR-0025). Only for data that changes rarely and that nobody writes here. */
  readonly cache?: CachePolicy;
};

/** Where an extension works. A PHP module cannot be installed on the Cloud Service, so that one must be named. */
export const platformsOf = (m: Pick<Manifest, 'platforms'>): readonly Platform[] =>
  m.platforms ?? ['self-managed'];

/** A built-in operation. Throws when the module loads if it breaks a rule that extensions must follow. */
export function defineOperation(
  id: string,
  source: OperationSource,
  platforms?: readonly Platform[],
  cache?: CachePolicy,
): Operation {
  const op = operationSchema.parse(source) as ManifestOperation;
  const problems = operationProblems(op);
  if (cache !== undefined) {
    if (!('rest' in op) || !op.rest.startsWith('GET ')) problems.push('only a REST read can be cached');
    if (!(cache.ttlMs > 0 && cache.ttlMs <= MAX_CACHE_TTL_MS))
      problems.push('the lifetime of a cached answer is at most 10 minutes');
  }
  if (problems.length > 0) throw new Error(`${id}: ${problems.join('; ')}`);
  return Object.freeze({
    ...op,
    id,
    ...(platforms === undefined ? {} : { platforms }),
    ...(cache === undefined ? {} : { cache }),
  });
}

/** What is wrong with an operation. The same rules hold for built-in ones. */
export function operationProblems(op: ManifestOperation): string[] {
  const problems: string[] = [];
  const fail = (what: string) => problems.push(what);
  const params = Object.entries(op.params ?? {});
  if ('rest' in op) {
    const path = op.rest.slice(op.rest.indexOf(' ') + 1);
    if (isWrite(op)) writeProblems(op, fail);
    else if (op.body !== undefined) fail('only a POST or PUT has a body');
    if (DENIED_PATH_RE.test(path)) fail('this path is not allowed in an extension');
    const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((x) => x[1] as string);
    if (new Set(inPath).size !== inPath.length) fail('a path parameter appears twice');
    const listed = params.filter(([, p]) => p.in === undefined).map(([k]) => k);
    if ([...inPath].sort().join() !== listed.sort().join())
      fail('params must list exactly the parameters in the path; others need in: query');
    for (const [k, p] of params) {
      if (p.in === undefined) {
        if ('optional' in p && p.optional) fail(`"${k}" is in the path, so it cannot be optional`);
      } else if (inPath.includes(k)) fail(`"${k}" is in the path, so it cannot be in the query too`);
      else if (/^(?:fields|searchCriteria)$/i.test(k)) fail(`"${k}" is sent by the server`);
      if (SECRET_FIELD_RE.test(k)) fail(`parameter "${k}" looks like a secret`);
    }
    if (op.search !== undefined && params.some(([, p]) => 'use' in p && p.use !== 'store_view'))
      fail('a search already has pages: use page and limit are not allowed with it');
    if (op.sort !== undefined && op.search === undefined) fail('sort needs search');
  } else {
    if (params.some(([, p]) => p.in !== undefined || ('optional' in p && p.optional)))
      fail('in and optional are only for REST');
    const problem = graphqlProblem(
      op.graphql,
      params.map(([k]) => k),
    );
    if (problem !== undefined) fail(`the query ${problem}`);
    if (!op.answer?.rows?.startsWith('data.')) fail('a query needs answer.rows starting with data.');
    if (op.answer?.format === 'json-string') fail('a query answers with json');
  }
  const error = op.answer?.error;
  if (error !== undefined && (!reportsFailure(error) || SECRET_FIELD_RE.test(error) || looksPersonal(error)))
    fail(
      `answer.error: "${error}" does not look like the report of a failure, and its value is always shown`,
    );
  const uses = params.flatMap(([, p]) => ('use' in p ? [p.use] : []));
  if (new Set(uses).size !== uses.length) fail('each use can appear once');
  if (uses.includes('page') !== uses.includes('limit')) fail('page and limit go together');
  try {
    for (const arg of toolArguments(op).keys())
      if (SECRET_FIELD_RE.test(arg)) fail(`argument "${arg}" looks like a secret`);
  } catch (e) {
    fail((e as Error).message);
  }
  return problems;
}

/** What only a write must keep to: a reviewer sees every key that can be sent, and nothing else is sent. */
function writeProblems(op: RestOperation, fail: (what: string) => void): void {
  if (op.search !== undefined || op.sort !== undefined) fail('a write has no search or sort');
  for (const [k, p] of Object.entries(op.params ?? {}))
    if ('use' in p || p.in !== undefined)
      fail(`"${k}": every parameter of a write is an argument in its path`);
  const a = op.answer;
  if (
    a !== undefined &&
    (a.rows !== undefined || a.total !== undefined || a.keyed || a.format === 'json-string')
  )
    fail('the answer of a write is not shown: only answer.error applies');
  const paths = Object.keys(op.body ?? {});
  if (paths.length === 0 || paths.length > MAX_BODY_FIELDS)
    fail(`a POST or PUT needs a body with 1 to ${MAX_BODY_FIELDS} keys`);
  for (const [path, f] of Object.entries(op.body ?? {})) {
    const keys = path.split('.');
    if (keys.some((k) => k in Object.prototype || k === 'prototype'))
      fail(`body: "${path}" is not a safe key`);
    if (keys.some((k) => SECRET_FIELD_RE.test(k))) fail(`body: "${path}" looks like a secret`);
    if (paths.some((other) => other.startsWith(`${path}.`)))
      fail(`body: "${path}" is a value, so no other key can be inside it`);
    if ('maxLength' in f && f.maxLength !== undefined && f.type !== 'string')
      fail(`body: "${path}": maxLength is only for a string`);
    if ('value' in f && typeof f.value === 'string' && !isShownAsSent(f.value))
      fail(`body: "${path}" has characters that an approval cannot show`);
  }
}

function reserves(op: ManifestOperation, name: string): boolean {
  try {
    return argumentPlan(op).has(name);
  } catch {
    return false; // Reported by operationProblems.
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const CONTROL_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029]/;

type Say = (what: string) => void;

const isMarkedIn = (marked: readonly string[], f: string): boolean =>
  marked.some((p) => f === p || f.startsWith(`${p}.`) || shownName(f) === shownName(p));

/** The fields an answer shows. `also`: other names a field is shown under. Returns those that may be personal data. */
export function checkFields(
  fields: readonly string[],
  marked: readonly string[],
  also: (field: string) => readonly string[],
  fail: Say,
  warn: Say,
): string[] {
  const secret = fields.filter((f) => SECRET_FIELD_RE.test(f));
  if (secret.length > 0) fail(`field(s) ${secret.join(', ')} look like secrets`);
  if (new Set(fields).size !== fields.length) fail('a field is listed twice');
  const shown = fields.flatMap((f) => [shownName(f), ...also(f)]);
  const twice = shown.filter((n, i) => shown.indexOf(n) !== i);
  if (twice.length > 0 && new Set(fields).size === fields.length)
    fail(`two fields would be shown as ${[...new Set(twice)].join(', ')}`);
  const unmarked = fields.filter((f) => looksPersonal(f) && !isMarkedIn(marked, f));
  if (unmarked.length > 0) warn(`${unmarked.join(', ')} may be personal data`);
  if (fields.some((f) => shownName(f) === '__proto__')) fail('a field would be shown as __proto__');
  return unmarked;
}

/** What an operation can be asked about: search fields, parameters and keys of a body. */
export const askedBy = (op: ManifestOperation): string[] => [
  ...Object.keys(('rest' in op ? op.search : undefined) ?? {}),
  ...Object.keys(op.params ?? {}),
  ...Object.keys(('rest' in op ? op.body : undefined) ?? {}),
];

export function checkAsked(
  fields: readonly string[],
  marked: readonly string[],
  asked: readonly string[],
  searches: boolean,
  unmarked: readonly string[],
  fail: Say,
  warn: Say,
): void {
  const stray = marked.filter((f) => !fields.includes(f) && !asked.includes(f));
  if (stray.length > 0)
    fail(`personalData lists ${stray.join(', ')}, which the tool neither shows nor takes`);
  const searched = (searches ? asked : []).filter(
    (f) => looksPersonal(f) && !isIdentity(f) && !isMarkedIn(marked, f) && !unmarked.includes(f),
  );
  if (searched.length > 0) warn(`${searched.join(', ')} can be searched by, and may be personal data`);
}

/** Texts that the model or a person reads. `where` ending in `.description` or `.graphql` may have line breaks. */
export function textProblems(texts: ReadonlyArray<readonly [string, string]>): string[] {
  const errors: string[] = [];
  for (const [where, text] of texts) {
    // The person who installs it must be able to see everything the model will read.
    if (markHidden(text) !== text || CONTROL_RE.test(text))
      errors.push(`${where}: contains characters a person cannot see`);
    if (text.includes('\n') && !/\.(?:description|graphql)$/.test(where))
      errors.push(`${where}: must be one line`);
    if (neutralise(text) !== text) errors.push(`${where}: may not mention the data envelope`);
  }
  return errors;
}

function check(m: Manifest): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const used = new Set<string>();

  for (const [name, op] of Object.entries(m.operations))
    for (const problem of operationProblems(op)) errors.push(`operations.${name}: ${problem}`);

  for (const [field, l] of Object.entries(m.lookups ?? {})) {
    const op = Object.hasOwn(m.operations, l.operation) ? m.operations[l.operation] : undefined;
    used.add(l.operation);
    if (op === undefined) errors.push(`lookups.${field}: there is no operation "${l.operation}"`);
    else if (isWrite(op)) errors.push(`lookups.${field}: its operation must read`);
    // An operation that is wrong in itself is reported above, and its arguments cannot be derived.
    else if (operationProblems(op).length === 0 && [...toolArguments(op).values()].some((a) => a.required))
      errors.push(`lookups.${field}: its operation may not need arguments`);
    if (!Object.values(m.tools).some((t) => t.write === undefined && t.fields.includes(field)))
      errors.push(`lookups.${field}: no tool shows this field`);
    for (const f of [l.key, l.label]) {
      if (SECRET_FIELD_RE.test(f)) errors.push(`lookups.${field}: "${f}" looks like a secret`);
      if (isIdentity(f))
        errors.push(`lookups.${field}: "${f}" looks like personal data, which cannot be a label`);
    }
    if (looksPersonal(l.label) && !isIdentity(l.label)) {
      if (PLAIN_LABEL_RE.test(l.label)) warnings.push(`lookups.${field}: "${l.label}" may be personal data`);
      else errors.push(`lookups.${field}: "${l.label}" looks like personal data, which cannot be a label`);
    }
  }

  // A label is shown whatever the connection allows, so it cannot be what a tool hides for the same rows.
  for (const [field, l] of Object.entries(m.lookups ?? {})) {
    const hidden = Object.values(m.tools).flatMap((t) =>
      t.operation === l.operation ? (t.personalData ?? []) : [],
    );
    if (hidden.some((p) => l.label === p || l.label.startsWith(`${p}.`)))
      errors.push(`lookups.${field}: "${l.label}" is personal data, which cannot be a label`);
  }

  for (const [name, t] of Object.entries(m.tools)) {
    const fail = (what: string) => errors.push(`tools.${name}: ${what}`);
    if (servedName(m.id, name).length > 64) fail('the served name is longer than 64 characters');
    used.add(t.operation);
    const marked = t.personalData ?? [];
    const unmarked = checkFields(
      t.fields,
      marked,
      (f) => (Object.hasOwn(m.lookups ?? {}, f) ? [labelName(f)] : []),
      fail,
      (what) => warnings.push(`tools.${name}: ${what}`),
    );
    const op = Object.hasOwn(m.operations, t.operation) ? m.operations[t.operation] : undefined;
    if (t.write?.before !== undefined) used.add(t.write.before);
    if (op === undefined) {
      fail(`there is no operation "${t.operation}"`);
      continue;
    }
    if (t.write === undefined) {
      if (isWrite(op)) fail('its operation changes the store, so the tool needs a write part');
      if (t.fields.length === 0) fail('needs fields: the only ones that are ever shown');
    } else if (!isWrite(op)) fail('has a write part, so its operation must be a POST or PUT');
    else {
      const written = op as RestOperation;
      checkWrite(m, t, written, t.write, fail);
      warnings.push(`tools.${name}: CHANGES the store: ${written.rest}`);
      if (t.write.before === undefined)
        warnings.push(`tools.${name}: shows no present state before the change`);
    }
    checkAsked(
      t.fields,
      marked,
      askedBy(op),
      // What a write sends is always shown to the person who approves it: nothing is searched by.
      t.write === undefined,
      unmarked,
      fail,
      (what) => warnings.push(`tools.${name}: ${what}`),
    );
    for (const name of SERVER_ARGUMENTS)
      if (reserves(op, name)) fail(`the argument "${name}" belongs to the server: give it another name`);
    const scope = t.storeScope;
    if (scope === 'global') warnings.push(`tools.${name}: shown to people limited to some stores`);
    if (typeof scope === 'object') {
      if ('filter' in scope) {
        const search = 'rest' in op ? (op.search ?? {}) : {};
        const conditions = Object.hasOwn(search, scope.filter) ? search[scope.filter] : undefined;
        if (!conditions?.includes('in')) fail(`storeScope.filter needs "${scope.filter}" searchable with in`);
      } else if ('check' in scope) {
        if (isList(op)) fail('storeScope.check is for a single record');
        if (!t.fields.includes(scope.check)) fail('storeScope.check must be one of the fields');
      } else {
        const p = op.params?.[scope.param];
        if (p === undefined || !('use' in p) || p.use !== 'store_view')
          fail('storeScope.param must be a parameter with use: store_view');
      }
    }
  }
  for (const name of Object.keys(m.operations))
    if (!used.has(name)) errors.push(`operations.${name}: nothing uses it`);

  const texts: Array<[string, string]> = [['title', m.title]];
  for (const [name, t] of Object.entries(m.tools)) {
    texts.push([`tools.${name}.title`, t.title], [`tools.${name}.description`, t.description]);
    for (const [i, c] of (t.write?.confirm ?? []).entries())
      texts.push([`tools.${name}.write.confirm.${i}.title`, c.title]);
  }
  for (const [name, op] of Object.entries(m.operations))
    for (const [path, f] of Object.entries(('rest' in op ? op.body : undefined) ?? {})) {
      if ('value' in f) {
        if (typeof f.value === 'string') texts.push([`operations.${name}.body.${path}.value`, f.value]);
      } else if (f.description !== undefined)
        texts.push([`operations.${name}.body.${path}.description`, f.description]);
    }
  for (const [name, op] of Object.entries(m.operations))
    for (const [p, v] of Object.entries(op.params ?? {}))
      if (!('use' in v) && v.description !== undefined)
        texts.push([`operations.${name}.params.${p}`, v.description]);
  for (const [name, op] of Object.entries(m.operations))
    if ('graphql' in op) texts.push([`operations.${name}.graphql`, op.graphql.replaceAll('\t', ' ')]);
  errors.push(...textProblems(texts));
  if (!/unofficial/i.test(m.title)) warnings.push('title: say that the extension is unofficial (ADR-0002)');
  return { errors, warnings };
}

/** How a tool that writes must fit together (ADR-0014, "Writes"). */
function checkWrite(
  m: Manifest,
  t: ManifestTool,
  op: RestOperation,
  write: ManifestWrite,
  fail: (what: string) => void,
): void {
  if (t.storeScope !== 'hidden') fail('a tool that writes needs storeScope: hidden; write.scope says where');
  if (operationProblems(op).length > 0) return;
  const args = argumentPlan(op);
  if (args.has('approval_id')) fail('the argument "approval_id" belongs to the server: give it another name');
  for (const c of write.confirm ?? []) {
    if (c.when === undefined) continue;
    const a = args.get(c.when);
    // A flag that may be left out would leave the store to decide, without a box.
    if (a === undefined || a.type !== 'boolean' || !a.required || !('body' in Object(a.target)))
      fail(`write.confirm.when: "${c.when}" must be a boolean argument of the body that is not optional`);
  }
  const compare = Object.entries(write.compare ?? {});
  if (write.before === undefined) {
    if (!op.rest.startsWith('POST '))
      fail('a PUT changes what is there, so it needs write.before to show it');
    if (t.fields.length > 0) fail('fields are what write.before reads, and there is none');
    if (compare.length > 0) fail('write.compare needs write.before');
    return;
  }
  const before = Object.hasOwn(m.operations, write.before) ? m.operations[write.before] : undefined;
  if (before === undefined || isWrite(before)) {
    fail(
      before === undefined
        ? `write.before: there is no operation "${write.before}"`
        : 'write.before: it must be an operation that reads',
    );
    return;
  }
  if (isList(before)) fail('write.before: it must read one record, not a list');
  if (Object.values(before.params ?? {}).some((p) => 'use' in p))
    fail('write.before: its parameters are arguments of the tool; write.scope already names the store view');
  if (t.fields.length === 0) fail('needs fields: what write.before shows');
  if (operationProblems(before).length === 0)
    for (const [name, a] of argumentPlan(before)) {
      const own = args.get(name);
      const fits =
        own !== undefined &&
        own.type === a.type &&
        (own.required || !a.required) &&
        (a.enum === undefined || own.enum?.every((v) => a.enum?.includes(v)) === true);
      if (!fits)
        fail(`write.before: its argument "${name}" must be an argument of the tool, of the same type`);
    }
  // Else the state shown could be of another record than the one that is changed.
  if (operationProblems(before).length === 0 && 'rest' in before) {
    // In its address: a parameter beside it could be one that the store ignores.
    const readBy = Object.entries(before.params ?? {}).flatMap(([param, p]) =>
      before.rest.includes(`{${param}}`) && !('use' in p) ? [p.argument ?? param] : [],
    );
    for (const [name, a] of args)
      if (typeof a.target === 'object' && 'param' in a.target && !readBy.includes(name))
        fail(`write.before: it must read by "${name}" too, in its path: that says what is changed`);
  }
  for (const [path, field] of compare) {
    if (!Object.hasOwn(op.body ?? {}, path)) fail(`write.compare: "${path}" is not a key of the body`);
    if (!t.fields.includes(field)) fail(`write.compare: "${field}" must be one of the fields`);
  }
}

type Issue = z.core.$ZodIssue;

/** "Invalid input" says nothing: of the forms a value can have, the messages of the one it is closest to. */
function closest(issue: Issue): Issue[] {
  if (issue.code !== 'invalid_union' || issue.errors.length === 0) return [issue];
  const distance = (issues: readonly Issue[]) =>
    issues.length + (issues.some((i) => i.code === 'unrecognized_keys') ? 100 : 0);
  const [first, second] = [...issue.errors].sort((a, b) => distance(a) - distance(b));
  if (first === undefined || (second !== undefined && distance(first) === distance(second))) return [issue];
  return first.flatMap((i) => closest({ ...i, path: [...issue.path, ...i.path] }));
}

/** What zod found, as places and messages that are safe for a terminal. */
export const issueMessages = (issues: readonly z.core.$ZodIssue[], root: string): string[] =>
  issues
    .flatMap(closest)
    .slice(0, 20)
    .map((i) => `${i.path.map(String).join('.').slice(0, 120) || root}: ${i.message.slice(0, 200)}`)
    .map(forTerminal);

/**
 * Zod leaves such a key out without a word, so a reviewer would read a key that is never sent. Elsewhere it has no effect
 * and is left alone, as before.
 */
function hasProtoBodyKey(input: unknown): boolean {
  const entries = (v: unknown): unknown[] => (v !== null && typeof v === 'object' ? Object.values(v) : []);
  const at = (v: unknown, key: string): unknown =>
    v !== null && typeof v === 'object' && Object.hasOwn(v, key)
      ? (v as Record<string, unknown>)[key]
      : undefined;
  const records = [
    ...entries(at(input, 'operations')).map((op) => at(op, 'body')),
    ...entries(at(input, 'tools')).map((t) => at(at(t, 'write'), 'compare')),
  ];
  return records.some((r) => r !== null && typeof r === 'object' && Object.hasOwn(r, '__proto__'));
}

/** Never throws. The messages name places in the manifest; names of unknown keys are made safe for a terminal. */
export function parseManifest(input: unknown): ManifestCheck {
  if (hasProtoBodyKey(input))
    return { errors: ['manifest: a key of a body cannot be called __proto__'], warnings: [] };
  const parsed = manifestSchema.safeParse(input);
  if (!parsed.success) return { errors: issueMessages(parsed.error.issues, 'manifest'), warnings: [] };
  const { errors, warnings } = check(parsed.data);
  return errors.length > 0 ? { errors, warnings } : { manifest: parsed.data, errors, warnings };
}

/** The JSON Schema for editors. It covers the shape; `parseManifest` also checks how the parts fit together. */
export function manifestJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(manifestSchema, { target: 'draft-2020-12', io: 'input' }) as Record<string, unknown>;
}
