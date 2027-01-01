// SPDX-License-Identifier: Apache-2.0
// What the read tools have in common: arguments, pages, and turning values of the store into words.
import { z } from 'zod';
import type { AdminLink } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import type { Filter, OperationInput } from '../commerce/request.ts';
import type { OperationResult } from '../commerce/run.ts';
import { OutsideLimitError, storeViews } from '../commerce/store-limit.ts';
import { ErrorCode, isSabError, SabError } from '../errors.ts';
import type { Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { bindingHash, decodeCursor, encodeCursor } from '../paging.ts';
import type { StoreCall } from '../store-tool.ts';
import type { ToolOutput } from '../tool.ts';

export const SKU: z.ZodString = z.string().min(1).max(64).describe('Exact SKU');
export const DATE: z.ZodOptional<z.ZodString> = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))?$/,
    'must be 2026-01-31 or 2026-01-31T10:00:00Z',
  )
  .optional();
export const PAGE: { limit: z.ZodOptional<z.ZodNumber>; cursor: z.ZodOptional<z.ZodString> } = {
  limit: z.number().int().min(1).max(100).optional().describe('Rows per page. Default 20'),
  cursor: z
    .string()
    .max(1024)
    .optional()
    .describe('nextCursor of the previous page, with the same arguments'),
};

export type Args = Readonly<Record<string, unknown>>;

/** Filters from the arguments that were given: `[argument, field, condition]`. */
export function filtersFrom(
  args: Args,
  map: ReadonlyArray<readonly [string, string, Filter['condition']]>,
): Filter[] {
  return map.flatMap(([arg, field, condition]) => {
    const value = args[arg];
    return value === undefined ? [] : [{ field, condition, value: value as Filter['value'] }];
  });
}

export interface PageSpec {
  readonly tool: string;
  /** Plural, our word: "orders". */
  readonly noun: string;
  readonly op: Operation;
  readonly args: Args;
  readonly input: Pick<OperationInput, 'fields' | 'filters' | 'sort'>;
  readonly columns: readonly string[];
  readonly row: (row: Row) => Row;
  /** Asked of every row the store returns, also of those that are not shown. One that fails ends the call. */
  readonly inside?: { readonly row: (row: Row) => boolean; readonly error: () => SabError };
  /**
   * For records that say themselves which websites they belong to, where the store cannot search by it (ADR-0021): rows
   * outside the limit are left out, so a page may hold fewer rows than asked for.
   */
  readonly keep?: (row: Row) => boolean;
  /** The answer is known to be empty: the store is not asked. */
  readonly nothing?: boolean;
  /** Label of the block. Default: the noun. */
  readonly source?: string;
  /** A function is asked once every row has been read. */
  readonly notes?: readonly string[] | (() => readonly string[]);
}

/** One page of a search as a result, with the cursor of the next one. */
export async function pageResult(call: StoreCall, spec: PageSpec): Promise<ToolOutput> {
  const { cursor, limit, ...question } = spec.args as { cursor?: string; limit?: number };
  const binding = bindingHash([spec.tool, call.connection.name, question]);
  const from = cursor === undefined ? { page: 1, size: limit ?? 20 } : decodeCursor(cursor, binding);
  if (from.page !== undefined && typeof from.page !== 'number')
    throw new SabError(ErrorCode.CursorInvalid, 'The cursor is not valid for this call.');
  const page = from.page ?? 1;
  const skip = 'skip' in from ? (from.skip ?? 0) : 0;
  const got: ListResult = spec.nothing
    ? { kind: 'list', rows: [], page, limit: from.size, hasMore: false }
    : rowsIn(await call.run(spec.op, { ...spec.input, page, limit: from.size }));
  const inside = spec.inside;
  if (inside !== undefined && !got.rows.every(inside.row)) throw inside.error();
  const kept = spec.keep === undefined ? got.rows : got.rows.filter(spec.keep);
  const rows = kept.slice(skip).map(spec.row);
  // A total cannot be checked like a row: it would count other stores where the store ignores a filter.
  const total = call.visible === undefined ? got.total : undefined;
  const next = got.hasMore ? { nextCursor: encodeCursor(page + 1, from.size, binding) } : {};
  return shapeResult(call.ctx, {
    summary: (shown) =>
      rows.length === 0
        ? got.hasMore
          ? `No ${spec.noun} on this page, ${call.where}. There are more pages: pass nextCursor back as cursor.`
          : `No ${spec.noun} found ${call.where}.`
        : `${shown(rows)}${total === undefined ? '' : ` of ${total}`} ${spec.noun} shown, ${call.where}.`,
    notes: (typeof spec.notes === 'function' ? spec.notes() : spec.notes) ?? [],
    blocks: [{ source: spec.source ?? spec.noun, rows, columns: spec.columns }],
    structured: { items: rows, ...(total === undefined ? {} : { total }), ...next },
    resume: { rows, at: (shown) => ({ nextCursor: encodeCursor(page, from.size, binding, skip + shown) }) },
  });
}

type ListResult = Extract<OperationResult, { kind: 'list' }>;

export function rowsIn(r: OperationResult): ListResult {
  if (r.kind !== 'list') throw new Error('a list was expected');
  return r;
}

export function recordIn(r: OperationResult): Row {
  if (r.kind !== 'record') throw new Error('a record was expected');
  return r.record;
}

/** Codes that only say something about one part of an answer: the rest of it is still worth giving. */
const PARTIAL: ReadonlySet<string> = new Set([
  ErrorCode.NotSupported,
  ErrorCode.NotFound,
  ErrorCode.UpstreamForbidden,
  ErrorCode.UpstreamRejected,
  ErrorCode.UpstreamError,
  ErrorCode.UpstreamTimeout,
  ErrorCode.UpstreamUnavailable,
]);

/** The value, or the code of the reason why this part is not known. */
export async function attempt<T>(work: Promise<T>): Promise<{ value: T } | { failed: string }> {
  try {
    return { value: await work };
  } catch (error) {
    if (isSabError(error) && !(error instanceof OutsideLimitError) && PARTIAL.has(error.code))
      return { failed: error.code };
    throw error;
  }
}

export const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : 0;
};
/** Stores say yes as true, 1 and "1". */
export const yes = (v: unknown): boolean => v === true || num(v) === 1;
export const list = (v: unknown): Row[] =>
  Array.isArray(v) ? v.filter((x): x is Row => x !== null && typeof x === 'object') : [];

const STATUS: Readonly<Record<number, string>> = { 1: 'enabled', 2: 'disabled' };
const VISIBILITY: Readonly<Record<number, string>> = {
  1: 'not visible individually',
  2: 'catalog',
  3: 'search',
  4: 'catalog and search',
};
export const statusName = (v: unknown): string => STATUS[num(v)] ?? 'unknown';
export const visibilityName = (v: unknown): string => VISIBILITY[num(v)] ?? 'unknown';

export { storeViews };

/** Whether a value is one of these ids. Stores write numbers as text too. */
export const oneOf = (ids: readonly number[], value: unknown): boolean =>
  (typeof value === 'number' || typeof value === 'string') && ids.some((id) => String(id) === String(value));

/** The id of the store view the call names. */
export async function storeViewId(call: StoreCall): Promise<number | undefined> {
  // Known already, and checked: no request.
  if (call.visible !== undefined) return call.visible.view?.id;
  if (call.storeView === undefined) return undefined;
  const { rows } = rowsIn(await call.run(storeViews, { fields: ['id', 'code'], limit: 100 }));
  const found = rows.find((r) => r['code'] === call.storeView);
  if (found === undefined)
    throw new SabError(ErrorCode.InputInvalid, 'There is no store view with this code.', {
      hint: 'list_stores shows the codes.',
    });
  const id = found['id'];
  // Without it a search would cover all store views.
  if (!/^\d+$/.test(String(id)))
    throw new SabError(ErrorCode.UpstreamError, 'The store does not say which id this store view has.');
  return num(id);
}

export type Verdict = 'pass' | 'attention' | 'fail' | 'unknown';
export interface Check extends Record<string, unknown> {
  readonly check: string;
  readonly result: Verdict;
  /** Our words, with numbers of the store at most. */
  readonly detail: string;
}

export function diagnosis(
  call: StoreCall,
  what: string,
  checks: readonly Check[],
  notes: readonly string[],
  extra: Row,
  links: readonly AdminLink[] = [],
): ToolOutput {
  const count = (v: Verdict) => checks.filter((c) => c.result === v).length;
  const counts = (['fail', 'attention', 'unknown', 'pass'] as const)
    .map((v) => `${count(v)} ${v}`)
    .join(', ');
  return shapeResult(call.ctx, {
    summary: `Diagnosis of ${what} ${call.where}: ${counts}.`,
    notes,
    blocks: [{ source: 'checks', rows: checks, columns: ['check', 'result', 'detail'] }],
    structured: { ...extra, checks },
    links,
  });
}
