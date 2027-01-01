// SPDX-License-Identifier: Apache-2.0
// What an extension can do, and what another version of it changes. A person reads this before switching it on: the
// descriptions are text the model trusts, the paths are what it reaches and the fields are what it shows.
import {
  argumentPlan,
  type Extension,
  isWrite,
  labelName,
  type Manifest,
  type ManifestOperation,
  servedDescription,
  servedName,
  shownName,
} from '@storeadmin-bridge/core';

export const requestOf = (op: ManifestOperation): string =>
  'rest' in op ? op.rest : op.graphql.replace(/\s+/g, ' ');

export interface ToolView {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly operation: string;
  readonly request: string;
  readonly arguments: ReadonlyArray<{
    readonly name: string;
    readonly required: boolean;
    readonly sentAs?: string;
    readonly values?: readonly string[];
    readonly description?: string;
  }>;
  /** Shown, labels included. */
  readonly fields: readonly string[];
  /** Hidden unless the workspace and the grant allow customer data; may name what is only searched by. */
  readonly personalData: readonly string[];
  readonly storeScope: string;
  /** Present when the tool changes the store. */
  readonly write?: {
    readonly request: string;
    readonly appliesTo: string;
    /** Every key that can be sent, with where its value comes from. */
    readonly body: ReadonlyArray<{ readonly path: string; readonly source: string }>;
    /** What is read and shown before the change. Absent: nothing is. */
    readonly before?: { readonly request: string; readonly compare: readonly string[] };
    /** Of a code extension: what it may show of the present state, which nothing checks. */
    readonly says?: readonly string[];
    readonly boxes: readonly string[];
    readonly irreversible: boolean;
  };
}

function writeView(m: Manifest, t: Manifest['tools'][string]): ToolView['write'] {
  const op = m.operations[t.operation];
  const w = t.write;
  if (w === undefined || op === undefined || !('rest' in op)) return undefined;
  const before = w.before === undefined ? undefined : m.operations[w.before];
  return {
    request: op.rest,
    appliesTo: w.scope === 'all' ? 'the whole store' : 'the store view of the argument store_view',
    body: Object.entries(op.body ?? {}).map(([path, f]) => ({
      path,
      source:
        'value' in f
          ? `always ${JSON.stringify(f.value)}`
          : `argument ${f.argument ?? shownName(path)}${f.optional ? ', when given' : ''}`,
    })),
    ...(before === undefined
      ? {}
      : {
          before: {
            request: requestOf(before),
            compare: Object.entries(w.compare ?? {}).map(([path, field]) => `${path} against ${field}`),
          },
        }),
    boxes: (w.confirm ?? []).map((c) => (c.when === undefined ? c.title : `${c.title} (when ${c.when})`)),
    irreversible: w.irreversible === true,
  };
}

/** Whether a field is one of those marked as personal, or inside one. */
const marked = (personal: readonly string[], field: string) =>
  personal.some((p) => field === p || field.startsWith(`${p}.`));

export function toolViews(m: Manifest): ToolView[] {
  return Object.entries(m.tools).map(([name, t]) => {
    const op = m.operations[t.operation] as ManifestOperation;
    const scope =
      typeof t.storeScope === 'string' ? t.storeScope : Object.entries(t.storeScope)[0]?.join(' ');
    const write = writeView(m, t);
    return {
      ...(write === undefined ? {} : { write }),
      name: servedName(m.id, name),
      title: t.title,
      description: servedDescription(m, t.description),
      operation: t.operation,
      request: requestOf(op),
      arguments: [...argumentPlan(op)].map(([arg, a]) => ({
        name: arg,
        required: a.required,
        ...(typeof a.target === 'object' && 'param' in a.target ? { sentAs: a.target.param } : {}),
        ...(a.enum === undefined ? {} : { values: a.enum }),
        ...(a.description === undefined ? {} : { description: a.description }),
      })),
      // A write shows no labels.
      fields: [
        ...t.fields,
        ...(t.write === undefined
          ? t.fields.filter((f) => Object.hasOwn(m.lookups ?? {}, f)).map(labelName)
          : []),
      ],
      personalData: t.personalData ?? [],
      storeScope: scope ?? '',
    };
  });
}

/** `tool.field` of what is shown only where customer data is allowed. */
export const customerFieldsOf = (tools: readonly ToolView[]): string[] =>
  tools.flatMap((t) => t.fields.filter((f) => marked(t.personalData, f)).map((f) => `${t.name}.${f}`));

export const customerFields = (m: Manifest): string[] => customerFieldsOf(toolViews(m));

export const operationViews = (operations: Readonly<Record<string, ManifestOperation>>): object[] =>
  Object.entries(operations).map(([name, op]) => ({
    name,
    request: requestOf(op),
    writes: isWrite(op),
    ...('rest' in op && op.body !== undefined ? { body: op.body } : {}),
    ...(op.params === undefined ? {} : { params: op.params }),
    ...(op.answer === undefined ? {} : { answer: op.answer }),
    ...('rest' in op && op.search !== undefined ? { search: op.search } : {}),
    ...('rest' in op && op.sort !== undefined ? { sort: op.sort } : {}),
  }));

/** Everything of an extension, as `extension check` prints it. */
export function inspection(extension: Extension): object {
  const { manifest: m } = extension;
  return {
    requires: m.requires?.modules ?? [],
    operations: operationViews(m.operations),
    lookups: Object.entries(m.lookups ?? {}).map(([field, l]) => ({ field, ...l })),
    tools: toolViews(m),
  };
}

export interface ExtensionDiff {
  /** What of the extension as a whole is different. */
  readonly extension?: readonly string[];
  /** Of a code extension: what is different in full, as it was accepted and as it is deployed. */
  readonly values?: ReadonlyArray<{
    readonly of: string;
    readonly what: string;
    readonly before?: string;
    readonly after?: string;
  }>;
  /** Changes to the store that are new, or are not made as before. */
  readonly writes: ReadonlyArray<{ readonly tool: string; readonly new: boolean; readonly what: string }>;
  readonly tools: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: ReadonlyArray<{ readonly name: string; readonly what: readonly string[] }>;
  };
  /** Store paths and queries that become reachable, or stop being so. */
  readonly paths: { readonly added: readonly string[]; readonly removed: readonly string[] };
  /** `tool.field`. */
  readonly fields: { readonly added: readonly string[]; readonly removed: readonly string[] };
  readonly personalData: {
    /** Customer data that is newly shown where it is allowed. */
    readonly added: readonly string[];
    /** Fields that were hidden as customer data and are now shown to everybody. */
    readonly unmarked: readonly string[];
  };
  readonly scope: ReadonlyArray<{ readonly tool: string; readonly from?: string; readonly to: string }>;
  /** The new text the model reads, of tools that are added or worded differently. */
  readonly descriptions: ReadonlyArray<{ readonly tool: string; readonly text: string }>;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const without = (a: readonly string[], b: readonly string[]): string[] => a.filter((x) => !b.includes(x));

/** One line with all a person approves of a write, so that any difference shows. */
export const describeWrite = (w: NonNullable<ToolView['write']>): string =>
  [
    `${w.request}, in ${w.appliesTo}`,
    `sends ${w.body.map((b) => `${b.path} (${b.source})`).join(', ')}`,
    w.says !== undefined
      ? `its code says what is there now${w.says.length === 0 ? '' : `, and may show: ${w.says.join(', ')}`}`
      : w.before === undefined
        ? 'shows no present state'
        : `shows ${w.before.request} first`,
    ...w.boxes.map((b) => `box: ${b}`),
    ...(w.irreversible ? ['cannot be taken back'] : []),
  ].join('; ');

/** One side of a comparison, of a manifest or of a code extension. */
export interface Described {
  readonly tools: readonly ToolView[];
  readonly paths: readonly string[];
  /** What is compared of a tool, each under the name a person reads. The same names on both sides. */
  parts(tool: ToolView): ReadonlyArray<readonly [string, unknown]>;
}

function describedManifest({ manifest }: Extension): Described {
  const operation = (t: ToolView) => manifest.operations[t.operation];
  const before = (t: ToolView) => {
    const name = manifest.tools[t.name.slice(servedName(manifest.id, '').length)]?.write?.before;
    return name === undefined ? undefined : manifest.operations[name];
  };
  const lookups = (t: ToolView) =>
    Object.entries(manifest.lookups ?? {})
      .filter(([field]) => t.fields.includes(field))
      .map(([field, l]) => [field, l, manifest.operations[l.operation]]);
  return {
    tools: toolViews(manifest),
    paths: [...new Set(Object.values(manifest.operations).map(requestOf))].sort(),
    parts: (t) => [
      ['title', t.title],
      ['description', t.description],
      ['arguments', t.arguments],
      ['fields', t.fields],
      ['personal data', t.personalData],
      ['store scope', t.storeScope],
      ['request', operation(t)],
      ['what it changes', t.write],
      ['what it reads before the change', before(t)],
      ['labels', lookups(t)],
    ],
  };
}

/** What of the extension as a whole is different: no tool shows it. */
export const headChanges = <T extends Pick<Manifest, 'title' | 'requires' | 'platforms'>>(
  from: T | undefined,
  to: T,
): ReadonlyArray<'title' | 'requires' | 'platforms'> =>
  from === undefined
    ? []
    : (['title', 'requires', 'platforms'] as const).filter((k) => !same(from[k], to[k]));

/** From what is on (nothing, when it is off) to another version. */
export function diffExtensions(from: Extension | undefined, to: Extension): ExtensionDiff {
  const diff = diffDescribed(from === undefined ? undefined : describedManifest(from), describedManifest(to));
  const head = headChanges(from?.manifest, to.manifest);
  return head.length === 0 ? diff : { ...diff, extension: head };
}

export function diffDescribed(from: Described | undefined, to: Described): ExtensionDiff {
  const before = from?.tools ?? [];
  const after = to.tools;
  const old = new Map(before.map((t) => [t.name, t]));
  const names = after.map((t) => t.name);
  const fields = (tools: readonly ToolView[]) => tools.flatMap((t) => t.fields.map((f) => `${t.name}.${f}`));
  const hidden = (tools: readonly ToolView[], personal: boolean) =>
    tools.flatMap((t) =>
      t.fields.filter((f) => marked(t.personalData, f) === personal).map((f) => `${t.name}.${f}`),
    );

  const changed = after.flatMap((t) => {
    const o = old.get(t.name);
    if (o === undefined || from === undefined) return [];
    const was = new Map(from.parts(o));
    const what = to.parts(t).flatMap(([name, value]) => (same(was.get(name), value) ? [] : [name]));
    return what.length === 0 ? [] : [{ name: t.name, what }];
  });
  const reworded = new Set(
    changed.filter((c) => c.what.includes('description') || c.what.includes('arguments')).map((c) => c.name),
  );

  return {
    writes: after.flatMap((t) => {
      if (t.write === undefined) return [];
      const o = old.get(t.name)?.write;
      if (same(o, t.write)) return [];
      return [{ tool: t.name, new: o === undefined, what: describeWrite(t.write) }];
    }),
    tools: {
      added: names.filter((n) => !old.has(n)),
      removed: without([...old.keys()], names),
      changed,
    },
    paths: {
      added: without(to.paths, from?.paths ?? []),
      removed: without(from?.paths ?? [], to.paths),
    },
    fields: {
      added: without(fields(after), fields(before)),
      removed: without(fields(before), fields(after)),
    },
    personalData: {
      added: without(hidden(after, true), hidden(before, true)),
      unmarked: hidden(after, false).filter((f) => hidden(before, true).includes(f)),
    },
    scope: after.flatMap((t) => {
      const o = old.get(t.name);
      if (o?.storeScope === t.storeScope) return [];
      return [{ tool: t.name, ...(o === undefined ? {} : { from: o.storeScope }), to: t.storeScope }];
    }),
    descriptions: after
      .filter((t) => !old.has(t.name) || reworded.has(t.name))
      .map((t) => ({
        tool: t.name,
        text: [
          t.description,
          ...t.arguments.flatMap((a) => (a.description ? [`${a.name}: ${a.description}`] : [])),
        ].join(' '),
      })),
  };
}
