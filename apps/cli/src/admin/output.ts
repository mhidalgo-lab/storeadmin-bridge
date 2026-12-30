// SPDX-License-Identifier: Apache-2.0
// Output for people: aligned tables and blocks of name and value. `--json` prints the API's JSON instead. Everything
// printed goes through `forTerminal` on its way out; here each value is kept on one line, so it cannot forge one.
export type Row = Record<string, unknown>;

const DATE_KEYS = /(?:At|^at)$/;

export const oneLine = (text: string): string => text.replace(/[\r\n\t\u2028\u2029]+/g, ' ');

export function cell(key: string, value: unknown): string {
  if (value === undefined || value === null) return '-';
  if (typeof value === 'number' && DATE_KEYS.test(key) && value > 1e11 && value < 8e15)
    return new Date(value).toISOString();
  if (Array.isArray(value)) return value.length === 0 ? '-' : oneLine(value.join(', '));
  if (typeof value === 'object') {
    const v = value as Row;
    if ('status' in v)
      return oneLine(`${String(v['status'])}${v['errorCode'] ? ` (${String(v['errorCode'])})` : ''}`);
    return oneLine(
      Object.entries(v)
        .map(([k, x]) => `${k}: ${cell(k, x)}`)
        .join('; '),
    );
  }
  return oneLine(String(value));
}

export function table(columns: readonly string[], rows: readonly Row[]): string {
  if (rows.length === 0) return '(none)';
  const cells = rows.map((r) => columns.map((c) => cell(c, r[c])));
  const widths = columns.map((c, i) => Math.max(c.length, ...cells.map((r) => (r[i] as string).length)));
  const line = (parts: readonly string[]) =>
    parts
      .map((p, i) => p.padEnd(widths[i] as number))
      .join('  ')
      .trimEnd();
  return [line(columns.map((c) => c.toUpperCase())), ...cells.map(line)].join('\n');
}

export function block(row: Row): string {
  const keys = Object.keys(row);
  const width = Math.max(...keys.map((k) => k.length));
  return keys.map((k) => `${k.padEnd(width)}  ${cell(k, row[k])}`).join('\n');
}
