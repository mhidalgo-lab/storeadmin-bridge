// SPDX-License-Identifier: Apache-2.0
// From typed values to a request: only what the operation declares can be sent (ADR-0004).
import { ErrorCode, SabError } from '../errors.ts';
import {
  DENIED_PATH_RE,
  type ManifestOperation,
  type ManifestParam,
  type Operation,
  type RestOperation,
} from '../extensions/manifest.ts';
import { fieldsParam } from './answer.ts';
import { percentEncode } from './oauth.ts';

/**
 * Two are ours only, not of the manifest format. `under`: a category path and everything below it. `blank`: the field has
 * no value, or the one given, which stands for none (such as `no_selection` for an image). For a field declared with `eq`.
 */
export type Condition = 'eq' | 'in' | 'gteq' | 'lteq' | 'like' | 'under' | 'blank';

export interface Filter {
  readonly field: string;
  readonly condition: Condition;
  readonly value: string | number | ReadonlyArray<string | number>;
  /** Or this one: a row must match one of the two. */
  readonly or?: Filter;
}

export interface OperationInput {
  /** Values of the operation's parameters, by the name in the operation. */
  readonly params?: Readonly<Record<string, string | number | undefined>>;
  /** All must match. */
  readonly filters?: readonly Filter[];
  /** Default: the first declared sort field, newest first. */
  readonly sort?: {
    readonly field: string;
    readonly direction?: 'ASC' | 'DESC';
    /** Declared too: orders rows with the same value, upwards, so that pages do not overlap. */
    readonly tieBy?: string;
  };
  /** The only fields asked for and returned. */
  readonly fields: readonly string[];
  readonly page?: number;
  readonly limit?: number;
  /** Code of a store view, when not the connection's own. */
  readonly storeView?: string;
  /** Id of a store view, for a parameter with `use: store_view`. 0: all of them. */
  readonly storeViewId?: number;
  /** Every row of a list the store does not page, not only the first page. */
  readonly all?: boolean;
}

const MAX_TEXT = 200;
/** A tool takes at most 100; a limit to many store views may need more (ADR-0017). */
const MAX_LIST = 500;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\p{Cs}]/u;

const invalid = (name: string, what: string) =>
  new SabError(ErrorCode.InputInvalid, `The value of ${name} is not valid: it ${what}.`);

/** The tool passed something its operation does not declare: our mistake, not the caller's. */
const undeclared = (op: Operation, what: string) => new Error(`${op.id}: ${what} is not declared`);

function text(name: string, v: string | number): string {
  const s = String(v);
  if (s === '' || s.length > MAX_TEXT || CONTROL_RE.test(s))
    throw invalid(name, `must be one line of 1 to ${MAX_TEXT} characters`);
  return s;
}

export interface Paging {
  readonly page: number;
  readonly limit: number;
}

export function paramValue(
  name: string,
  p: ManifestParam,
  input: Pick<OperationInput, 'params' | 'storeViewId'>,
  paging: Paging,
): string | number | undefined {
  if ('use' in p)
    return { store_view: input.storeViewId ?? 0, page: paging.page, limit: paging.limit }[p.use];
  // A parameter may be called `constructor`: only a value that was given counts.
  const v = Object.hasOwn(input.params ?? {}, name) ? input.params?.[name] : undefined;
  const label = p.argument ?? name;
  if (v === undefined) {
    if (p.optional) return undefined;
    throw invalid(label, 'is required');
  }
  if ('enum' in p) {
    if (!p.enum.includes(String(v))) throw invalid(label, `must be one of ${p.enum.join(', ')}`);
    return String(v);
  }
  if (p.type === 'string') return text(label, v);
  const n = typeof v === 'number' ? v : /^\d{1,15}$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw invalid(label, 'must be a whole number');
  return n;
}

/** Every declared parameter with its value. Refuses one that is not declared. */
export function paramValues(
  op: Operation,
  input: OperationInput,
  paging: Paging,
): Map<string, string | number> {
  const declared = op.params ?? {};
  for (const k of Object.keys(input.params ?? {}))
    if (!Object.hasOwn(declared, k) || 'use' in (declared[k] as ManifestParam))
      throw undeclared(op, `parameter ${k}`);
  const out = new Map<string, string | number>();
  for (const [name, p] of Object.entries(declared)) {
    const v = paramValue(name, p, input, paging);
    if (v !== undefined) out.set(name, v);
  }
  return out;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Stores keep times in UTC as `2026-01-31 10:00:00`. A day alone as an upper limit includes the whole day. */
function bound(value: string, condition: 'gteq' | 'lteq'): string {
  if (DAY_RE.test(value)) return `${value} ${condition === 'gteq' ? '00:00:00' : '23:59:59'}`;
  const ms = TIME_RE.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? value : new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

const literal = (v: string): string => v.replace(/[\\%_]/g, '\\$&');

/** The filters of one group, of which one must match: `[value, condition]`. */
function alternatives(f: Filter): Array<[string, string]> {
  // Alone it may be empty, which `text` refuses elsewhere.
  if (f.condition === 'blank')
    return [
      ['1', 'null'],
      [f.value === '' ? '' : filterValue(f), 'eq'],
    ];
  const value = filterValue(f);
  return f.condition === 'under'
    ? [
        [value, 'eq'],
        [`${literal(value)}/%`, 'like'],
      ]
    : [[value, f.condition]];
}

function filterValue(f: Filter): string {
  if (f.condition === 'in') {
    const list = Array.isArray(f.value) ? f.value : [f.value as string | number];
    if (list.length === 0 || list.length > MAX_LIST)
      throw invalid(f.field, `must have 1 to ${MAX_LIST} values`);
    const values = list.map((v) => text(f.field, v));
    if (values.some((v) => v.includes(','))) throw invalid(f.field, 'may not contain a comma');
    return values.join(',');
  }
  if (typeof f.value === 'object') throw invalid(f.field, 'must be one value');
  const v = text(f.field, f.value);
  // `%` and `_` are wildcards there: what a person types is meant as it is.
  if (f.condition === 'like') return `%${literal(v)}%`;
  return f.condition === 'gteq' || f.condition === 'lteq' ? bound(v, f.condition) : v;
}

function searchQuery(
  op: RestOperation & Operation,
  input: OperationInput,
  paging: Paging,
): Array<[string, string]> {
  const declared = op.search ?? {};
  const out: Array<[string, string]> = [];
  (input.filters ?? []).forEach((filter, i) => {
    let n = 0;
    for (let f: Filter | undefined = filter; f !== undefined; f = f.or) {
      const needed =
        f.condition === 'under'
          ? (['eq', 'like'] as const)
          : f.condition === 'blank'
            ? (['eq'] as const)
            : [f.condition];
      if (!Object.hasOwn(declared, f.field) || !needed.every((c) => declared[f?.field ?? '']?.includes(c)))
        throw undeclared(op, `search ${f.field} ${f.condition}`);
      for (const [value, condition] of alternatives(f)) {
        const at = `searchCriteria[filterGroups][${i}][filters][${n++}]`;
        out.push([`${at}[field]`, f.field], [`${at}[value]`, value], [`${at}[conditionType]`, condition]);
      }
    }
  });
  const sort: OperationInput['sort'] =
    input.sort ?? (op.sort?.[0] === undefined ? undefined : { field: op.sort[0] });
  if (sort !== undefined) {
    if (!op.sort?.includes(sort.field)) throw undeclared(op, `sort ${sort.field}`);
    out.push(
      ['searchCriteria[sortOrders][0][field]', sort.field],
      ['searchCriteria[sortOrders][0][direction]', sort.direction ?? 'DESC'],
    );
    if (sort.tieBy !== undefined) {
      if (!op.sort?.includes(sort.tieBy)) throw undeclared(op, `sort ${sort.tieBy}`);
      out.push(
        ['searchCriteria[sortOrders][1][field]', sort.tieBy],
        ['searchCriteria[sortOrders][1][direction]', 'ASC'],
      );
    }
  }
  // Always sent: without a page size the store returns everything.
  out.push(
    ['searchCriteria[pageSize]', String(paging.limit)],
    ['searchCriteria[currentPage]', String(paging.page)],
  );
  return out;
}

/** Whether the answer has the usual shape, so the store itself can cut it to the wanted fields. */
const usual = (op: ManifestOperation): boolean =>
  op.answer === undefined ||
  (op.answer.format === 'json' &&
    op.answer.rows === undefined &&
    op.answer.total === undefined &&
    !op.answer.keyed &&
    op.answer.error === undefined);

export function restRequest(
  op: RestOperation & Operation,
  input: OperationInput,
  paging: Paging,
): { readonly path: string; readonly query: Array<[string, string]> } {
  const values = paramValues(op, input, paging);
  const path = op.rest.slice(4).replace(/\{(\w+)\}/g, (_m, name: string) => {
    const v = String(values.get(name));
    // An address takes these as "one level up", also when they are encoded: it would be another endpoint.
    if (v === '.' || v === '..') throw invalid(name, `may not be "${v}"`);
    return percentEncode(v);
  });
  if (DENIED_PATH_RE.test(path)) throw new Error(`${op.id}: this path is not allowed`);
  const query: Array<[string, string]> = [];
  for (const [name, v] of values) if (op.params?.[name]?.in === 'query') query.push([name, String(v)]);
  if (op.search !== undefined) query.push(...searchQuery(op, input, paging));
  else if ((input.filters?.length ?? 0) > 0 || input.sort !== undefined) throw undeclared(op, 'a search');
  if (usual(op)) {
    const fields = fieldsParam(input.fields);
    query.push(['fields', op.search === undefined ? fields : `items[${fields}],total_count`]);
  }
  return { path, query };
}
