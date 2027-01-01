// SPDX-License-Identifier: Apache-2.0
// The one place tool results are put together (ADR-0009). A result is:
//   1. a one-line summary written by us (never upstream text),
//   2. `Note:` lines written by us,
//   3. data blocks, each inside its own untrusted-data envelope,
// plus `structuredContent` (always alongside the text) and `_meta["storeadmin-bridge/result"]`.
// Tools never format output themselves; they call `shapeResult`.
import { type AdminLink, MAX_ADMIN_LINKS } from '../commerce/admin-links.ts';
import type { ToolContext } from '../context.ts';
import type { ToolOutput } from '../tool.ts';
import { envelope, neutralise, newEnvelopeId } from './envelope.ts';
import { formatRows, type OutputFormat, type Row, resolveCaps } from './format.ts';
import { cleanText } from './text.ts';

export const RESULT_META_KEY = 'storeadmin-bridge/result';

export interface RowsBlock {
  /** Our own label, e.g. "products" or "orders". */
  readonly source: string;
  readonly rows: readonly Row[];
  readonly columns: readonly string[];
  /** Overrides the call's format for this block. */
  readonly format?: OutputFormat;
}

export interface TextBlock {
  readonly source: string;
  /** Upstream text, shown inside the envelope. */
  readonly text: string;
}

export type Block = RowsBlock | TextBlock;

/** Text that counts rows it shows: `shown(rows)` says how many of a block's array the text holds after the caps. */
export type Counted = (shown: (rows: readonly Row[]) => number) => string;

export interface ResultSpec {
  /** One line, our words. */
  readonly summary: string | Counted;
  /** Our words. */
  readonly notes?: readonly (string | Counted)[];
  readonly blocks?: readonly Block[];
  readonly format?: OutputFormat;
  /** `structuredContent`: rows under `items`, plus any other fields. Always present when the tool has rows. */
  readonly structured?: Readonly<Record<string, unknown>>;
  /**
   * For a paged list: how to go on inside the page when not all of `rows` (the array of a block) fits. `at(shown)`
   * gives the `structured` fields to set, `nextCursor` among them, to continue after the last row shown.
   */
  readonly resume?: {
    readonly rows: readonly Row[];
    readonly at: (shown: number) => Readonly<Record<string, unknown>>;
  };
  /** Links to the records in the Admin (ADR-0026). Apart from the blocks, so no cap takes them away. */
  readonly links?: readonly AdminLink[];
  /** Extra fields for `_meta["storeadmin-bridge/result"]`. */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Cleans every string inside `structuredContent` (ADR-0009, amendment P6-20): the same cleaning the enveloped text gets
 * (control, bidi and zero-width characters out) plus look-alikes of the envelope marker neutralised. Keys, numbers,
 * booleans and null pass unchanged. One pass, linear in the size of the value.
 */
export function cleanStructured<T>(value: T): T {
  return clean(value) as T;
}

function clean(v: unknown): unknown {
  if (typeof v === 'string') return neutralise(cleanText(v));
  if (Array.isArray(v)) return v.map(clean);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = clean(x);
    return out;
  }
  return v;
}

const isRows = (b: Block): b is RowsBlock => 'rows' in b;

/**
 * `structured` with the same rows as the text: a list the text could not show whole is cut at the same row,
 * and `truncated` says of each such field how many rows it holds and how many there were.
 */
function capRows(
  spec: ResultSpec,
  structured: Readonly<Record<string, unknown>>,
  cut: ReadonlyMap<unknown, number>,
): Readonly<Record<string, unknown>> {
  if (cut.size === 0) return structured;
  const truncated: Record<string, { shown: number; total: number }> = {};
  const out: Record<string, unknown> = { ...structured };
  for (const [key, value] of Object.entries(structured)) {
    if (Array.isArray(value) && value.some((x) => cut.has((x as { rows?: unknown } | null)?.rows))) {
      // A list of tables, each with rows of its own (code extensions).
      out[key] = value.map((x: { rows: unknown[] }) => {
        const kept = cut.get(x.rows);
        if (kept === undefined) return x;
        return { ...x, rows: x.rows.slice(0, kept), truncated: { shown: kept, total: x.rows.length } };
      });
      continue;
    }
    const shown = cut.get(value);
    if (shown === undefined || !Array.isArray(value)) continue;
    out[key] = value.slice(0, shown);
    truncated[key] = { shown, total: value.length };
  }
  const resume = spec.resume;
  const shown = resume === undefined ? undefined : cut.get(resume.rows);
  // At least one row is passed, so that following the cursor always ends.
  if (resume !== undefined && shown !== undefined) Object.assign(out, resume.at(Math.max(1, shown)));
  return { ...out, truncated };
}

export function shapeResult(ctx: ToolContext, spec: ResultSpec): ToolOutput<Record<string, unknown>> {
  const id = newEnvelopeId(ctx.random);
  const caps = resolveCaps({ maxRows: ctx.limits.maxOutputRows });
  const notes = [...(spec.notes ?? [])];
  const parts: string[] = [];
  let truncated = false;
  /** Rows shown of each block's array that did not fit. */
  const cut = new Map<unknown, number>();
  for (const block of spec.blocks ?? []) {
    if (isRows(block)) {
      if (block.rows.length === 0) continue;
      const f = formatRows(block.rows, block.columns, block.format ?? spec.format ?? 'auto', caps);
      if (f.rowsCut > 0) {
        truncated = true;
        cut.set(block.rows, f.rowsShown);
        const rest =
          spec.resume?.rows === block.rows
            ? 'The next page (nextCursor) starts at the first row not shown.'
            : 'To see the rest, narrow the search.';
        notes.push(`Truncated: ${f.rowsShown} of ${block.rows.length} ${block.source} rows shown. ${rest}`);
      }
      if (f.valuesCut > 0) notes.push(`${f.valuesCut} long value(s) in ${block.source} were shortened (…).`);
      parts.push(envelope(f.text, id, block.source));
    } else if (block.text.trim() !== '') {
      const text = cleanText(block.text);
      const max = caps.maxBlockChars;
      if (text.length > max) {
        truncated = true;
        notes.push(`Truncated: ${block.source} cut at ${max} characters.`);
      }
      parts.push(envelope(text.length > max ? `${text.slice(0, max)}…` : text, id, block.source));
    }
  }
  const use = ctx.cacheUse;
  const age =
    use?.oldestStoredAt === undefined
      ? undefined
      : Math.max(0, Math.round((ctx.clock.now() - use.oldestStoredAt) / 1000));
  if (age !== undefined)
    notes.push(
      `Part of this was not asked of the store now: it was read ${age} s ago and kept since, so a later change is not in it.`,
    );
  const say = (line: string | Counted): string =>
    typeof line === 'string' ? line : line((rows) => cut.get(rows) ?? rows.length);
  const said = notes.map(say);
  const capped = spec.structured === undefined ? undefined : capRows(spec, spec.structured, cut);
  // Clients that show the model only the text need it there too. It is ours, not text of the store.
  const cursor = capped?.['nextCursor'];
  if (typeof cursor === 'string') said.push(`There are more. For the next page pass cursor: ${cursor}`);
  const links = (spec.links ?? []).slice(0, MAX_ADMIN_LINKS);
  if ((spec.links?.length ?? 0) > links.length)
    said.push(`Links to the Admin are given for the first ${links.length} records.`);
  // Built by the server from its own setting and a number: our words, outside the envelope.
  const linked = links.map(
    (l) =>
      `In the Admin: ${l.record.replace('_', ' ')}${l.number === undefined ? '' : ` ${l.number}`} (record id ${l.record_id}) ${l.url}`,
  );
  const text = [say(spec.summary), ...said.map((n) => `Note: ${n}`), ...linked, ...parts].join('\n');
  const structured =
    spec.structured === undefined
      ? undefined
      : {
          ...cleanStructured(capped),
          ...(links.length ? { adminLinks: links } : {}),
          ...(said.length ? { notes: said } : {}),
        };
  return {
    text,
    ...(structured === undefined ? {} : { structured }),
    meta: {
      [RESULT_META_KEY]: {
        requestId: ctx.requestId,
        upstreamRequests: ctx.budget.used,
        truncated,
        ...(use === undefined || age === undefined ? {} : { cache: { hits: use.hits, ageSeconds: age } }),
        // String values in `structuredContent` come from the store: cleaned, not enveloped (ADR-0009).
        ...(structured === undefined ? {} : { structuredUntrusted: true }),
        ...(spec.meta ?? {}),
      },
    },
  };
}
