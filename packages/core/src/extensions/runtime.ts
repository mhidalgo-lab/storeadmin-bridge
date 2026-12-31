// SPDX-License-Identifier: Apache-2.0
// From an accepted manifest to tools (ADR-0014). The tools are ordinary ones: the same registry checks, client, limits
// and envelope as built-in tools. A manifest only chooses among what is written here.

import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import { connectionKey } from '../commerce/connection.ts';
import type { Filter } from '../commerce/request.ts';
import { noSuchRecord } from '../commerce/run.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { DEFAULT_OUTPUT_CAPS } from '../output/format.ts';
import { type Block, shapeResult } from '../output/result.ts';
import { htmlToText, MAX_HTML_INPUT_CHARS } from '../output/text.ts';
import type { ExtensionInfo, Pack } from '../registry.ts';
import { defineStoreTool, type StoreCall } from '../store-tool.ts';
import { together } from '../together.ts';
import type { ToolDefinition, ToolOutput } from '../tool.ts';
import { facts } from '../tools/catalog.ts';
import { attempt, oneOf, PAGE, pageResult, storeViewId } from '../tools/shared.ts';
import {
  argumentPlan,
  isIdentity,
  isList,
  labelName,
  type Manifest,
  type ManifestTool,
  type Operation,
  type PlannedArgument,
  platformsOf,
  servedName,
  shownName,
} from './manifest.ts';
import type { Extension } from './text.ts';

/** Rows of a list the store does not page, and of one that is only known to be a list once it arrives. */
const MAX_ROWS = 100;
/** Values shown of a list inside one field. */
const MAX_VALUES = 100;
/** Characters of one text in a list of rows, and of all the texts of one record. */
const ROW_TEXT = 1_000;
const RECORD_TEXT = 60_000;
/** A text longer than a table cell gets a block of its own. */
const LONG_TEXT = DEFAULT_OUTPUT_CAPS.maxValueChars;

const HTML_RE = /<\/[a-z][a-z0-9]*>|<br\s*\/?>/i;

export function extensionInfo({ manifest: m, digest }: Extension): ExtensionInfo {
  return Object.freeze({
    id: m.id,
    version: m.version,
    title: m.title,
    digest,
    modules: Object.freeze([...(m.requires?.modules ?? [])]),
    platforms: Object.freeze([...platformsOf(m)]),
  });
}

/** The tools of an extension as a pack, for `ToolRegistry.registerPack`. */
export function extensionPack(extension: Extension): Pack {
  const { manifest } = extension;
  return {
    id: manifest.id,
    title: `Extension ${manifest.id}`,
    byDefault: false,
    extension: extensionInfo(extension),
    tools: Object.entries(manifest.tools).map(([name, tool]) => toolOf(extension, name, tool)),
  };
}

function schemaOf(a: PlannedArgument, personal: boolean): z.ZodType {
  const text = z.string().min(1).max(200);
  const base: z.ZodType =
    a.enum !== undefined
      ? z.enum(a.enum as [string, ...string[]])
      : a.type === 'integer'
        ? z.number().int().min(0)
        : a.type === 'string[]'
          ? z.array(text).min(1).max(100)
          : text;
  const time =
    typeof a.target === 'object' &&
    'condition' in a.target &&
    (a.target.condition === 'gteq' || a.target.condition === 'lteq') &&
    /(?:_at|_date|_time|^date)$/.test(a.target.field);
  const about = [
    a.description,
    time ? '2026-01-31 or 2026-01-31T10:00:00Z, in UTC, included' : undefined,
    personal ? 'Only where the connection allows customer data' : undefined,
  ].filter((x) => x !== undefined);
  const described = about.length === 0 ? base : base.describe(about.join('. '));
  return a.required ? described : described.optional();
}

/** The values at a dotted path. A dot also goes through a list, as in the fields that are asked for. */
function valueAt(value: unknown, keys: readonly string[]): unknown {
  const [key, ...rest] = keys;
  if (key === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => valueAt(v, keys)).filter((v) => v !== undefined);
  if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
  return valueAt((value as Row)[key], rest);
}

/** What could not be shown as it came, for the notes of one answer. */
class Shown {
  readonly #nested = new Set<string>();
  readonly #cut = new Set<string>();
  #left: number;
  readonly #perText: number;

  constructor(perText: number, total: number = Number.POSITIVE_INFINITY) {
    this.#perText = perText;
    this.#left = total;
  }

  /** Only plain values and lists of them: what is inside an object was not declared, so nobody has reviewed it. */
  value(field: string, v: unknown): unknown {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string') return this.#text(field, v);
    if (typeof v !== 'object') return v;
    if (!Array.isArray(v)) {
      this.#nested.add(field);
      return null;
    }
    const flat = v.flat(3);
    const plain = flat.filter((x) => x === null || typeof x !== 'object');
    if (plain.length < flat.length) this.#nested.add(field);
    if (plain.length > MAX_VALUES) this.#cut.add(field);
    return plain.slice(0, MAX_VALUES).map((x) => (typeof x === 'string' ? this.#text(field, x) : x));
  }

  #text(field: string, raw: string): string {
    const html = HTML_RE.test(raw);
    const text = html ? htmlToText(raw) : raw;
    if (html && raw.length > MAX_HTML_INPUT_CHARS) this.#cut.add(field);
    const max = Math.max(LONG_TEXT, Math.min(this.#perText, this.#left));
    this.#left -= Math.min(text.length, max);
    if (text.length <= max) return text;
    this.#cut.add(field);
    return `${text.slice(0, max)}…`;
  }

  notes(): string[] {
    const names = (s: ReadonlySet<string>) => [...s].map(shownName).join(', ');
    return [
      ...(this.#cut.size === 0 ? [] : [`Shortened: ${names(this.#cut)}.`]),
      ...(this.#nested.size === 0
        ? []
        : [
            `Not shown: ${names(this.#nested)} hold(s) nested data that the extension does not declare field by field.`,
          ]),
    ];
  }
}

interface Labels {
  readonly of: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly notes: readonly string[];
}

/** The labels of these fields. A list that cannot be read costs the labels, not the answer. */
async function readLabels(
  call: StoreCall,
  { manifest, digest }: Extension,
  fields: readonly string[],
  view: number | undefined,
): Promise<Labels> {
  // With a limit a list that takes a store view is never read for all of them: it could name other stores' records.
  const paramView = view ?? call.visible?.readIn.id;
  const of = new Map<string, ReadonlyMap<string, string>>();
  const notes: string[] = [];
  await together(
    fields.map(async (field) => {
      const l = manifest.lookups?.[field];
      if (l === undefined) return;
      const key = JSON.stringify([
        connectionKey(call.connection),
        call.visible?.readIn.code ?? call.storeView ?? '',
        paramView ?? '',
        digest,
        field,
      ]);
      const kept = call.ctx.labels?.get(key);
      if (kept !== undefined) {
        of.set(field, kept);
        return;
      }
      const got = await attempt(
        call.run(operationOf(manifest, l.operation), {
          fields: [l.key, l.label],
          limit: MAX_ROWS,
          ...(paramView === undefined ? {} : { storeViewId: paramView }),
        }),
      );
      if ('failed' in got || got.value.kind !== 'list') {
        notes.push(
          `The labels of ${shownName(field)} could not be read${'failed' in got ? ` (${got.failed})` : ''}.`,
        );
        return;
      }
      const labels = new Map<string, string>();
      for (const row of got.value.rows) {
        const [id, label] = [valueAt(row, l.key.split('.')), valueAt(row, l.label.split('.'))];
        if (isPlain(id) && isPlain(label)) labels.set(String(id), String(label).slice(0, 200));
      }
      call.ctx.labels?.set(key, labels);
      of.set(field, labels);
    }),
  );
  return { of, notes: notes.sort() };
}

const isPlain = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

const operationOf = (m: Manifest, name: string): Operation => {
  const op = m.operations[name];
  if (op === undefined) throw new Error(`${m.id}: no operation ${name}`);
  return { ...op, id: `${m.id}.${name}`, platforms: platformsOf(m) };
};

const takesView = (op: Operation): boolean =>
  Object.values(op.params ?? {}).some((p) => 'use' in p && p.use === 'store_view');

/** Whether a value names one of these store views. Some modules keep a list. 0, all of them, does not count. */
const inViews = (value: unknown, views: readonly number[]): boolean =>
  (Array.isArray(value) ? value : [value]).some((v) => isPlain(v) && oneOf(views, v));

/**
 * For a person with a limit: a path through a list names the store view of each entry, and every entry is shown, so every
 * one must be theirs. A list at the end is one record that is in several store views.
 */
function wholly(value: unknown, keys: readonly string[], views: readonly number[]): boolean {
  const [key, ...rest] = keys;
  if (key === undefined) return inViews(value, views);
  if (Array.isArray(value)) return value.length > 0 && value.every((v) => wholly(v, keys, views));
  if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return false;
  return wholly((value as Row)[key], rest, views);
}

/** A description names its neighbours as the manifest does; the model only knows the names they are served under. */
export const servedDescription = (m: Manifest, text: string): string =>
  text.replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, (word) =>
    Object.hasOwn(m.tools, word) ? servedName(m.id, word) : word,
  );

function toolOf(extension: Extension, name: string, tool: ManifestTool): ToolDefinition {
  const { manifest } = extension;
  const served = servedName(manifest.id, name);
  const op = operationOf(manifest, tool.operation);
  const plan = argumentPlan(op);
  const { storeScope: scope } = tool;
  const viewField =
    typeof scope !== 'object'
      ? undefined
      : 'filter' in scope
        ? scope.filter
        : 'check' in scope
          ? scope.check
          : undefined;
  // Then the call needs the id of the store view, and without one it covers all of them.
  const byId = viewField !== undefined || takesView(op);
  const marked = tool.personalData ?? [];
  const isPersonal = (field: string) => marked.some((p) => field === p || field.startsWith(`${p}.`));
  // What may not be shown may not be asked about either: a search by it would answer yes or no.
  const personalArguments = new Set(
    [...plan].flatMap(([arg, { target }]) => {
      if (target === 'paging') return [];
      const about = 'field' in target ? target.field : target.param;
      // A search often names `customer.name` as `customer_name`.
      const alias = marked.some((p) => shownName(p) === shownName(about));
      return alias || isPersonal(about) || isIdentity(about) || isIdentity(arg) ? [arg] : [];
    }),
  );
  const lookups = tool.fields.filter((f) => Object.hasOwn(manifest.lookups ?? {}, f));
  const needsViewId =
    byId || lookups.some((f) => takesView(operationOf(manifest, manifest.lookups?.[f]?.operation ?? '')));
  const input: Record<string, z.ZodType> = {};
  for (const [arg, a] of plan)
    input[arg] =
      a.target === 'paging' ? PAGE[arg as keyof typeof PAGE] : schemaOf(a, personalArguments.has(arg));

  return defineStoreTool({
    name: served,
    title: tool.title,
    description: servedDescription(manifest, tool.description),
    pack: manifest.id,
    storeScope: typeof scope !== 'object' ? scope : 'check' in scope ? 'check' : 'filter',
    views: byId ? 'filter' : 'read',
    // A parameter that takes a store view takes one, never 0 for all of them.
    limitView: !byId || takesView(op) ? 'one' : 'any',
    cost: 1 + lookups.length + (needsViewId ? 1 : 0),
    needs: [op],
    input: input as z.ZodRawShape,
    async handler(given, call): Promise<ToolOutput> {
      const args = given as Readonly<Record<string, unknown>>;
      const personal = call.connection.customerData;
      const refused = [...personalArguments].find((a) => args[a] !== undefined);
      if (!personal && refused !== undefined)
        throw new SabError(
          ErrorCode.InputInvalid,
          `This connection does not allow customer data, so "${refused}" cannot be used.`,
          { hint: 'Use another argument, such as an id, a status or a date.' },
        );
      const fields = tool.fields.filter((f) => personal || !isPersonal(f));
      if (fields.length === 0)
        throw new SabError(ErrorCode.NotSupported, 'This tool only shows customer data, which is off here.', {
          hint: 'The owner of the connection can allow it: see docs/reference/configuration.md.',
        });
      const view = needsViewId ? await storeViewId(call) : undefined;
      const { visible } = call;
      // The store views whose records may be shown; undefined: all.
      const allowed = view !== undefined ? [view] : visible?.viewIds;
      const paramView = view ?? visible?.readIn.id;
      const labels = await readLabels(
        call,
        extension,
        lookups.filter((f) => fields.includes(f)),
        view,
      );

      const params: Record<string, string | number> = {};
      const filters: Filter[] = [];
      for (const [arg, { target }] of plan) {
        const value = args[arg];
        if (value === undefined || target === 'paging') continue;
        if ('param' in target) params[target.param] = value as string | number;
        else filters.push({ ...target, value: value as Filter['value'] });
      }
      if (allowed !== undefined && typeof scope === 'object' && 'filter' in scope)
        filters.push({ field: scope.filter, condition: 'in', value: allowed });
      const request = {
        fields: [...new Set([...fields, ...(viewField === undefined ? [] : [viewField])])],
        params,
        ...(filters.length === 0 ? {} : { filters }),
        ...(paramView === undefined ? {} : { storeViewId: paramView }),
      };
      const hidden = tool.fields.length - fields.length;
      const notes = (shown: Shown): string[] => [
        ...labels.notes,
        ...(hidden === 0 ? [] : ['Customer data is hidden on this connection.']),
        ...shown.notes(),
      ];
      const columns = fields.flatMap((f) => [shownName(f), ...(lookups.includes(f) ? [labelName(f)] : [])]);
      const read = (row: Row, shown: Shown): Row => {
        const out: Row = {};
        for (const f of fields) {
          let raw = valueAt(row, f.split('.'));
          // Ids of other stores are left out of a list of them.
          if (f === viewField && visible !== undefined && Array.isArray(raw))
            raw = raw.flat(3).filter((x) => isPlain(x) && oneOf(visible.viewIds, x));
          const v = shown.value(f, raw);
          out[shownName(f)] = v;
          if (!lookups.includes(f)) continue;
          const of = labels.of.get(f);
          const label = (x: unknown) => of?.get(String(x)) ?? null;
          out[labelName(f)] = v === null ? null : Array.isArray(v) ? v.map(label) : label(v);
        }
        return out;
      };
      const here = (row: Row): boolean => {
        if (allowed === undefined || viewField === undefined) return true;
        const path = viewField.split('.');
        return visible === undefined ? inViews(valueAt(row, path), allowed) : wholly(row, path, allowed);
      };
      // A module that ignores the filter would show another store view as this one.
      const notKept = () =>
        visible === undefined
          ? new SabError(ErrorCode.UpstreamError, 'The store did not keep to the store view.', {
              hint: 'Its module does not filter by store view, so this tool cannot be used with store_view.',
            })
          : outsideLimit();

      if (isList(op)) {
        const shown = new Shown(ROW_TEXT);
        return pageResult(call, {
          tool: served,
          noun: 'rows',
          source: served,
          op,
          args,
          input: request,
          columns,
          inside: { row: here, error: notKept },
          row: (row) => read(row, shown),
          notes: () => notes(shown),
        });
      }

      const got = await call.run(op, { ...request, limit: MAX_ROWS });
      if (got.kind === 'list') {
        // Leaving out rows here would hide how many there are, or tell about those of another store view.
        if (typeof scope === 'object' && 'check' in scope)
          throw new SabError(
            ErrorCode.UpstreamError,
            'The store answered with a list instead of one record.',
            {
              hint: 'storeScope.check of this extension is only for a single record.',
            },
          );
        if (!got.rows.every(here)) throw notKept();
        const shown = new Shown(ROW_TEXT);
        const rows = got.rows.map((r) => read(r, shown));
        return shapeResult(call.ctx, {
          summary: (n) =>
            rows.length === 0 ? `No rows found ${call.where}.` : `${n(rows)} rows shown, ${call.where}.`,
          notes: [
            ...(got.hasMore
              ? [
                  `Only the first ${MAX_ROWS}${visible === undefined ? ` of ${got.total}` : ''} rows were read.`,
                ]
              : []),
            ...notes(shown),
          ],
          blocks: [{ source: served, rows, columns }],
          structured: { items: rows },
        });
      }
      if (!here(got.record)) throw noSuchRecord();
      const shown = new Shown(DEFAULT_OUTPUT_CAPS.maxBlockChars, RECORD_TEXT);
      const record = read(got.record, shown);
      const isLong = (v: unknown): v is string => typeof v === 'string' && v.length > LONG_TEXT;
      const short = Object.fromEntries(Object.entries(record).filter(([, v]) => !isLong(v)));
      const blocks: Block[] = [{ source: served, rows: facts(short), columns: ['field', 'value'] }];
      for (const [field, text] of Object.entries(record))
        if (isLong(text)) blocks.push({ source: `${served} ${field}`, text });
      return shapeResult(call.ctx, {
        summary: `One record shown, ${call.where}.`,
        notes: notes(shown),
        blocks,
        structured: { record },
      });
    },
  });
}
