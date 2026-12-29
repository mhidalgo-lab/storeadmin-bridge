// SPDX-License-Identifier: Apache-2.0
// Drafts a manifest from the REST schema of a store (ADR-0014). The schema does not say which fields can be searched,
// what an answer without a type holds or what a tool is for: each of those is left as `TODO`, in a place where the
// parser refuses it, so a draft never loads before a person finished it. All of the schema is untrusted: only names
// with the form the manifest takes are written, and its descriptions are never read.
import { SECRET_FIELD_RE } from '../registry.ts';
import {
  DENIED_PATH_RE,
  isIdentity,
  looksPersonal,
  operationProblems,
  type RestOperation,
} from './manifest.ts';

const MAX_TOOLS = 20;
const MAX_FIELDS = 60;
const MAX_PARAMS = 20;
const WIDTH = 100;

/** A module name; only these are shown or written. */
const MODULE_RE = /^(?=.{3,60}$)[A-Za-z0-9]+_[A-Za-z0-9]+$/;
const PATH_RE = /^\/V[1-9]\/[A-Za-z0-9_-]+(?:\/(?:[A-Za-z0-9_-]+|\{[A-Za-z]\w{0,39}\}))*$/;
const PARAM_RE = /^[A-Za-z]\w{0,39}$/;
const FIELD_PART_RE = /^(?!.*__proto__)[A-Za-z_]\w{0,39}$/;
const SCALARS: readonly unknown[] = ['string', 'integer', 'number', 'boolean'];

type Obj = Readonly<Record<string, unknown>>;
const obj = (v: unknown): Obj => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const own = (o: unknown, key: string): unknown => (Object.hasOwn(obj(o), key) ? obj(o)[key] : undefined);

/** `Vendor_Module` as the tags of the schema start: core ones drop the vendor. */
const tagStart = (module: string): string =>
  module
    .replace(/^Magento_/, '')
    .replace('_', '')
    .toLowerCase();

/** The readable paths of each module that is not part of the platform, by the tag of each operation. */
function pathsByModule(schema: unknown, modules: readonly string[]): Map<string, Array<[string, Obj]>> {
  const starts = modules
    .filter((m) => MODULE_RE.test(m))
    .map((m) => [tagStart(m), m] as const)
    // The longest wins: Magefan_BlogGraphQl over Magefan_Blog.
    .sort(([a], [b]) => b.length - a.length);
  const out = new Map<string, Array<[string, Obj]>>();
  for (const [path, methods] of Object.entries(obj(own(schema, 'paths')))) {
    const get = own(methods, 'get');
    if (get === undefined) continue;
    const tags = own(get, 'tags');
    const tag = String(Array.isArray(tags) ? tags[0] : '').toLowerCase();
    const module = starts.find(([start]) => tag.startsWith(start))?.[1];
    if (module === undefined || module.startsWith('Magento_')) continue;
    const list = out.get(module) ?? [];
    list.push([path, obj(get)]);
    out.set(module, list);
  }
  return out;
}

export interface ModuleEndpoints {
  readonly module: string;
  readonly endpoints: number;
}

/** The modules a manifest could be drafted for. */
export function readableModules(schema: unknown, modules: readonly string[]): ModuleEndpoints[] {
  return [...pathsByModule(schema, modules)]
    .map(([module, paths]) => ({ module, endpoints: paths.length }))
    .sort((a, b) => a.module.localeCompare(b.module));
}

const snake = (s: string): string =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '')
    .join('_');

/** Cut between words. */
const cut = (s: string, max: number, at: string): string =>
  s.length <= max
    ? s
    : s
        .slice(0, max + 1)
        .replace(new RegExp(`${at}[^${at}]*$`), '')
        .slice(0, max);

/** A plain YAML scalar, quoted when YAML would read it as something else. */
const yaml = (s: string): string => (/^(?:true|false|null)$/i.test(s) ? `"${s}"` : s);

/** `key: [a, b]`, over several lines when long. */
function list(indent: string, key: string, items: readonly string[]): string[] {
  const words = items.map(yaml);
  const one = `${indent}${key}: [${words.join(', ')}]`;
  if (one.length <= WIDTH) return [one];
  const lines: string[] = [];
  let line = `${indent}${key}: [`;
  for (const [i, w] of words.entries()) {
    const word = `${w}${i === words.length - 1 ? ']' : ','}`;
    if (line.length + word.length + 1 > WIDTH) {
      lines.push(line.trimEnd());
      line = `${indent}  `;
    }
    line += `${word} `;
  }
  return [...lines, line.trimEnd()];
}

interface Answer {
  readonly kind: 'search' | 'list' | 'record';
  /** Only where the list is not where the server looks by itself. */
  readonly rows?: 'items';
  readonly total?: 'total_count';
  readonly fields: readonly string[];
}

/** What a `$ref` points to, or the definition itself. */
function resolve(schema: unknown, def: unknown): Obj {
  const ref = own(def, '$ref');
  if (typeof ref !== 'string') return obj(def);
  return obj(own(own(schema, 'definitions'), ref.slice(ref.lastIndexOf('/') + 1)));
}

const isPlain = (def: unknown): boolean =>
  SCALARS.includes(own(def, 'type')) ||
  (own(def, 'type') === 'array' && SCALARS.includes(own(own(def, 'items'), 'type')));

/** Plain fields of a row, and those one object down. Lists of objects and anything deeper are left to a person. */
function fieldsOf(schema: unknown, row: Obj): string[] {
  const out: string[] = [];
  const parts = (o: Obj) => Object.entries(obj(own(o, 'properties'))).filter(([k]) => FIELD_PART_RE.test(k));
  for (const [name, def] of parts(row)) {
    if (isPlain(def)) out.push(name);
    else if (own(def, '$ref') !== undefined)
      for (const [sub, d] of parts(resolve(schema, def))) if (isPlain(d)) out.push(`${name}.${sub}`);
  }
  return out;
}

function answerOf(schema: unknown, get: Obj, searchable: boolean): Answer {
  const def = resolve(schema, own(own(own(get, 'responses'), '200'), 'schema'));
  const properties = own(def, 'properties');
  const items = own(properties, 'items');
  const row = () => fieldsOf(schema, resolve(schema, own(items, 'items')));
  if (searchable) return { kind: 'search', fields: row() };
  if (own(def, 'type') === 'array')
    return { kind: 'list', fields: fieldsOf(schema, resolve(schema, own(def, 'items'))) };
  const counted = own(properties, 'total_count') !== undefined;
  if (own(own(items, 'items'), '$ref') !== undefined && (counted || own(properties, 'search_criteria')))
    return { kind: 'list', rows: 'items', ...(counted ? { total: 'total_count' } : {}), fields: row() };
  return { kind: 'record', fields: fieldsOf(schema, def) };
}

interface Param {
  readonly name: string;
  readonly type: 'string' | 'integer';
  readonly argument?: string;
  readonly query: boolean;
  readonly optional: boolean;
}

/** The parameters of a path, or undefined when one that is needed cannot be written. */
function paramsOf(path: string, get: Obj): { params: Param[]; skipped: number } | undefined {
  const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string);
  const listed = Array.isArray(get['parameters']) ? (get['parameters'] as unknown[]).map(obj) : [];
  const found: Array<Omit<Param, 'argument'>> = inPath.map((name) => {
    const type = listed.find((p) => p['name'] === name && p['in'] === 'path')?.['type'];
    return { name, type: type === 'integer' ? 'integer' : 'string', query: false, optional: false };
  });
  let skipped = 0;
  for (const p of listed) {
    const name = p['name'];
    if (p['in'] !== 'query' || typeof name !== 'string' || name.startsWith('searchCriteria')) continue;
    const optional = p['required'] !== true;
    const writable =
      PARAM_RE.test(name) &&
      !SECRET_FIELD_RE.test(name) &&
      !/^fields$/i.test(name) &&
      SCALARS.includes(p['type']) &&
      !found.some((f) => f.name === name) &&
      found.length < MAX_PARAMS;
    if (writable)
      found.push({ name, type: p['type'] === 'integer' ? 'integer' : 'string', query: true, optional });
    else if (optional) skipped++;
    else return undefined;
  }
  // Arguments are named in snake_case where that leaves them apart, and never like those of the server.
  const taken = new Set(['connection', 'store_view', 'limit', 'cursor']);
  const params = found.map((p): Param => {
    const short = snake(p.name).slice(0, 34).replace(/_$/, '');
    const wanted = taken.has(short) ? `${short}_value` : short;
    const argument = /^[a-z]/.test(wanted) && !taken.has(wanted) ? wanted : p.name;
    taken.add(argument);
    return argument === p.name ? p : { ...p, argument };
  });
  return { params, skipped };
}

interface Endpoint {
  readonly path: string;
  readonly params: readonly Param[];
  readonly skippedParams: number;
  readonly answer: Answer;
}

function operationOf(e: Endpoint): RestOperation {
  return {
    rest: `GET ${e.path}`,
    params: Object.fromEntries(
      e.params.map((p) => [
        p.name,
        {
          type: p.type,
          ...(p.query ? { in: 'query' as const, optional: p.optional } : {}),
          ...(p.argument === undefined ? {} : { argument: p.argument }),
        },
      ]),
    ),
    ...(e.answer.kind === 'search' ? { search: {} } : {}),
  };
}

const VERB = { search: 'search', list: 'list', record: 'get' } as const;

/** `search_acme_claims`, `get_acme_claims_by_id`: from the path, as it is all there is to go by. */
function nameOf({ path, answer }: Endpoint, max: number, taken: ReadonlySet<string>): string {
  const segments = path.split('/').slice(2);
  const words = segments
    .filter((s) => !s.startsWith('{') && !(answer.kind !== 'record' && /^(?:search|list)$/i.test(s)))
    .map(snake);
  const by = segments.filter((s) => s.startsWith('{')).map((s) => snake(s));
  const base = [VERB[answer.kind], ...words].filter((w) => w !== '').join('_');
  let name = cut(base, max, '_');
  if (taken.has(name) && by.length > 0) name = cut(`${base}_by_${by.join('_')}`, max, '_');
  for (let i = 2; taken.has(name); i++) name = `${cut(base, max - 3, '_')}_${i}`;
  return name;
}

/** The fields to show: the first of them, and the store view whatever its place. */
function shown(fields: readonly string[]): { fields: string[]; more: number } {
  const names = new Set<string>();
  const usable = fields.filter((f) => {
    const name = f.replaceAll('.', '_');
    if (SECRET_FIELD_RE.test(f) || names.has(name)) return false;
    names.add(name);
    return true;
  });
  const first = usable.slice(0, MAX_FIELDS);
  if (usable.includes('store_id') && !first.includes('store_id')) first[MAX_FIELDS - 1] = 'store_id';
  return { fields: first, more: fields.length - first.length };
}

type Named = Endpoint & { readonly name: string };

function operationLines(e: Named): string[] {
  const lines = [`  ${e.name}:`, `    rest: GET ${e.path}`];
  if (e.skippedParams > 0)
    lines.push(`    # ${e.skippedParams} optional parameter(s) left out: the format cannot send them.`);
  if (e.params.length > 0) {
    if (e.params.some((p) => /^store_?(?:id)?$/i.test(p.name)))
      lines.push(
        '    # A store view is better as { use: store_view }, with storeScope: { param: <its name> }.',
      );
    lines.push('    params:');
    for (const p of e.params) {
      const parts = [
        `type: ${p.type}`,
        ...(p.query ? ['in: query', ...(p.optional ? ['optional: true'] : [])] : []),
        ...(p.argument === undefined ? [] : [`argument: ${yaml(p.argument)}`]),
      ];
      lines.push(`      ${yaml(p.name)}: { ${parts.join(', ')} }`);
    }
  }
  const { kind, rows, total, fields } = e.answer;
  if (kind === 'search') {
    lines.push(
      '    # TODO: the schema does not say which fields can be searched, and how: eq, in, gteq, lteq, like.',
      `    # Such as { status: [eq, in], created_at: [gteq, lteq] }, or {} for none.${
        fields.includes('store_id') ? ' The storeScope below needs store_id: [in].' : ''
      }`,
      '    search: TODO',
    );
    if (fields.includes('created_at'))
      lines.push('    # sort: [created_at]   # TODO: if the endpoint sorts by it; the first is the default');
  }
  if (rows !== undefined)
    lines.push(`    answer: { rows: ${rows}${total === undefined ? '' : `, total: ${total}`} }`);
  return lines;
}

function toolLines(e: Named): string[] {
  const { kind } = e.answer;
  const { fields, more } = shown(e.answer.fields);
  const words = e.name.replaceAll('_', ' ');
  const title = cut(words.charAt(0).toUpperCase() + words.slice(1), 40, ' ');
  const lines = [
    `  ${e.name}:`,
    `    title: ${title}`,
    '    # TODO: 30 to 600 characters: what it is for, which neighbouring tool it is not, whether it is paged.',
    '    description: TODO',
    `    operation: ${e.name}`,
  ];
  if (fields.length === 0)
    lines.push(
      '    # TODO: the schema does not say what the answer holds. Take the names from a sample answer; a bare',
      '    # text or number is the field value, and JSON inside a text needs answer: { format: json-string }.',
      '    fields: TODO',
    );
  else {
    if (more > 0) lines.push(`    # ${more} more field(s) left out: too many, or they look like secrets.`);
    lines.push(...list('    ', 'fields', fields));
    const personal = fields.filter((f) => looksPersonal(f));
    if (personal.length > 0) lines.push(...list('    ', 'personalData', personal));
  }
  const scope = !fields.includes('store_id')
    ? 'hidden'
    : kind === 'search'
      ? '{ filter: store_id }'
      : kind === 'record'
        ? '{ check: store_id }'
        : 'hidden';
  return [...lines, `    storeScope: ${scope}`];
}

/** `condition_id` gets its labels from a list of `..._condition` that has a label. A suggestion, as a comment. */
function lookupLines(endpoints: readonly Named[]): string[] {
  const lists = endpoints.filter((e) => e.answer.kind !== 'record' && e.params.every((p) => p.optional));
  const found = new Map<string, string>();
  for (const field of endpoints.flatMap((e) => shown(e.answer.fields).fields)) {
    const stem = /^(\w+?)_id$/.exec(field)?.[1];
    if (stem === undefined || found.has(field)) continue;
    for (const e of lists) {
      if (!new RegExp(`_${stem}(?:e?s)?$`).test(e.name)) continue;
      const has = e.answer.fields;
      const key = ['entity_id', 'id', field].find((k) => has.includes(k));
      const label = ['label', 'name', 'title'].find((l) => has.includes(l) && !isIdentity(l));
      if (key === undefined || label === undefined) continue;
      found.set(field, `#   ${field}: { operation: ${e.name}, key: ${key}, label: ${label} }`);
      break;
    }
  }
  if (found.size === 0) return [];
  return ['', '# Labels for ids, if these lists are the right ones:', '# lookups:', ...found.values()];
}

export interface ManifestDraft {
  /** The text of `extension.yaml`. */
  readonly text: string;
  readonly tools: number;
}

/**
 * The draft for one module, or undefined when it has nothing that can be written. `modules` are all the modules of the
 * store: a path belongs to the one that matches it best.
 */
export function draftManifest(
  schema: unknown,
  modules: readonly string[],
  module: string,
): ManifestDraft | undefined {
  const found = pathsByModule(schema, modules).get(module);
  if (found === undefined) return undefined;
  const id = cut(
    snake(module)
      .replaceAll('_', '-')
      .replace(/^(?=\d)/, 'm-'),
    30,
    '-',
  );

  const endpoints: Endpoint[] = [];
  const refused: string[] = [];
  const unwritable: string[] = [];
  let odd = 0;
  for (const [path, get] of found) {
    if (path.length > 190 || !PATH_RE.test(path)) {
      odd++;
      continue;
    }
    if (DENIED_PATH_RE.test(path)) {
      refused.push(path);
      continue;
    }
    const listed = Array.isArray(get['parameters']) ? (get['parameters'] as unknown[]) : [];
    const searchable = listed.some((p) => String(own(p, 'name')).startsWith('searchCriteria'));
    const read = paramsOf(path, get);
    const e = read && {
      path,
      params: read.params,
      skippedParams: read.skipped,
      answer: answerOf(schema, get, searchable),
    };
    if (e === undefined || operationProblems(operationOf(e)).length > 0) unwritable.push(path);
    else endpoints.push(e);
  }
  if (endpoints.length === 0) return undefined;

  // When they do not all fit: searches and lists before single records, and short paths first.
  const rank = (e: Endpoint) => ['search', 'list', 'record'].indexOf(e.answer.kind);
  const depth = (e: Endpoint) => e.path.split('/').length;
  const kept = new Set(
    [...endpoints].sort((a, b) => rank(a) - rank(b) || depth(a) - depth(b)).slice(0, MAX_TOOLS),
  );
  const taken = new Set<string>();
  const named: Named[] = [];
  for (const e of endpoints.filter((x) => kept.has(x))) {
    const name = nameOf(e, Math.min(40, 63 - id.length), taken);
    taken.add(name);
    named.push({ ...e, name });
  }

  const leftOut = (why: string, paths: readonly string[]) =>
    paths.length === 0 ? [] : ['', `# Left out, ${why}:`, ...paths.map((p) => `#   ${p}`)];
  const lines = [
    `# Draft for ${module}, from the REST schema of a store. It does not load until every TODO is filled in:`,
    '#   storeadmin-bridge extension check <this file> [connection]',
    '# Check what is guessed too: names, titles, personalData (mark free text as well) and storeScope.',
    ...leftOut(
      `more than ${MAX_TOOLS} tools do not fit in one extension`,
      endpoints.filter((e) => !kept.has(e)).map((e) => e.path),
    ),
    ...leftOut('an extension may not use these paths', refused),
    ...leftOut('the format cannot send their parameters', unwritable),
    ...(odd === 0 ? [] : ['', `# Left out: ${odd} path(s) with a form that the format does not take.`]),
    '',
    'apiVersion: storeadmin-bridge/v1',
    `id: ${id}`,
    'version: 0.1.0',
    `title: Tools for ${module} (unofficial)`,
    '',
    'requires:',
    `  modules: [${module}]`,
    '',
    'operations:',
    ...named.flatMap(operationLines),
    ...lookupLines(named),
    '',
    'tools:',
    ...named.flatMap(toolLines),
  ];
  return { text: `${lines.join('\n')}\n`, tools: named.length };
}
