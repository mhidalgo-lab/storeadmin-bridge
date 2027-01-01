// SPDX-License-Identifier: Apache-2.0
// What a function returns is checked and copied before anything is shown: its shape, and its size.
import type { Result, Value } from './sdk.ts';
import { isPlainObject } from './snapshot.ts';

const MAX_TABLES = 5;
const MAX_ROWS = 500;
const MAX_COLUMNS = 50;
const MAX_VALUES = 100;
const MAX_NOTES = 20;
const MAX_LINE = 2_000;
const MAX_VALUE = 10_000;
/** Characters of all texts of one answer. What comes after is cut. */
const MAX_TOTAL = 200_000;

/** Names keys and columns. Anything else could be text of the store where no envelope is. */
const NAME_RE = /^(?!__proto__$)[A-Za-z_]\w{0,59}$/;
const TABLE_RE = /^[a-z][a-z0-9_]{0,29}$/;
/** Keys that the server uses beside the tables. */
const TAKEN: ReadonlySet<string> = new Set(['record', 'summary', 'messages', 'notes', 'truncated']);

/** The message holds places and our words only, never a key or a value of the result. */
export class WrongShape extends Error {}

export interface Table {
  readonly name: string;
  readonly rows: ReadonlyArray<Record<string, Value>>;
  readonly columns: readonly string[];
}

export interface CheckedResult {
  readonly summary?: string;
  readonly notes: readonly string[];
  readonly record?: Record<string, Value>;
  readonly tables: readonly Table[];
  /** Something was cut to keep the answer small. */
  readonly cut: boolean;
}

export function checkResult(given: Result | unknown): CheckedResult {
  let left = MAX_TOTAL;
  let cut = false;
  const wrong = (where: string, why: string): never => {
    throw new WrongShape(`${where} ${why}`);
  };
  const object = (v: unknown, where: string): Record<string, unknown> =>
    isPlainObject(v) ? v : wrong(where, 'must be an object');
  const list = (v: unknown, where: string, max: number): unknown[] => {
    if (!Array.isArray(v)) return wrong(where, 'must be a list');
    const length = v.length;
    if (length > max) cut = true;
    return Array.from({ length: Math.min(length, max) }, (_x, i) => v[i] as unknown);
  };
  const text = (v: unknown, where: string, max: number): string => {
    if (typeof v !== 'string') return wrong(where, 'must be a text');
    const most = Math.min(max, left);
    left -= Math.min(v.length, most);
    if (v.length <= most) return v;
    cut = true;
    return `${v.slice(0, most)}…`;
  };
  const one = (v: unknown, where: string): string | number | boolean | null => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string') return text(v, where, MAX_VALUE);
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
    return wrong(where, 'has a value that is not a text, a number, a boolean, null or a list of them');
  };
  const values = (v: unknown, where: string): Record<string, Value> => {
    const from = object(v, where);
    const keys = Object.keys(from);
    if (keys.length > MAX_COLUMNS) wrong(where, `has more than ${MAX_COLUMNS} keys`);
    return Object.fromEntries(
      keys.map((key, i) => {
        if (!NAME_RE.test(key)) wrong(where, `has a key (number ${i + 1}) that is not a name, such as "sku"`);
        const x = from[key];
        return [key, Array.isArray(x) ? list(x, where, MAX_VALUES).map((y) => one(y, where)) : one(x, where)];
      }),
    );
  };

  const result = object(given, 'the result');
  const { summary, notes, record, tables, ...rest } = result;
  if (Object.keys(rest).length > 0) wrong('the result', 'may only have summary, notes, record and tables');

  const names = new Set<string>();
  const made = (tables === undefined ? [] : list(tables, 'tables', MAX_TABLES)).map((t, i): Table => {
    const where = `tables.${i}`;
    const { name, rows, columns, ...more } = object(t, where);
    if (Object.keys(more).length > 0) wrong(where, 'may only have name, rows and columns');
    if (typeof name !== 'string' || !TABLE_RE.test(name) || TAKEN.has(name) || names.has(name))
      return wrong(where, 'needs a name of its own in lowercase, such as "products"');
    names.add(name);
    const read = list(rows, `${where}.rows`, MAX_ROWS).map((r, n) => values(r, `${where}.rows.${n}`));
    const declared =
      columns === undefined
        ? undefined
        : list(columns, `${where}.columns`, MAX_COLUMNS).map((c) =>
            typeof c === 'string' && NAME_RE.test(c) ? c : wrong(`${where}.columns`, 'must be names of keys'),
          );
    const found = declared ?? [...new Set(read.flatMap((r) => Object.keys(r)))].slice(0, MAX_COLUMNS);
    return { name, rows: read, columns: found };
  });
  return {
    ...(summary === undefined ? {} : { summary: text(summary, 'summary', MAX_LINE) }),
    notes: (notes === undefined ? [] : list(notes, 'notes', MAX_NOTES)).map((n, i) =>
      text(n, `notes.${i}`, MAX_LINE),
    ),
    ...(record === undefined ? {} : { record: values(record, 'record') }),
    tables: made,
    cut,
  };
}
