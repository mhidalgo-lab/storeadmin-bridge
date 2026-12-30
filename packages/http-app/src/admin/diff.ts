// SPDX-License-Identifier: Apache-2.0
// What an extension can do, and what another version of it changes. A person reads this before switching it on: the
// descriptions are text the model trusts, the paths are what it reaches and the fields are what it shows.
import {
  argumentPlan,
  type Extension,
  labelName,
  type Manifest,
  type ManifestOperation,
  servedDescription,
  servedName,
} from '@storeadmin-bridge/core';

const request = (op: ManifestOperation): string => ('rest' in op ? op.rest : op.graphql.replace(/\s+/g, ' '));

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
}

/** Whether a field is one of those marked as personal, or inside one. */
const marked = (personal: readonly string[], field: string) =>
  personal.some((p) => field === p || field.startsWith(`${p}.`));

export function toolViews(m: Manifest): ToolView[] {
  return Object.entries(m.tools).map(([name, t]) => {
    const op = m.operations[t.operation] as ManifestOperation;
    const scope =
      typeof t.storeScope === 'string' ? t.storeScope : Object.entries(t.storeScope)[0]?.join(' ');
    return {
      name: servedName(m.id, name),
      title: t.title,
      description: servedDescription(m, t.description),
      operation: t.operation,
      request: request(op),
      arguments: [...argumentPlan(op)].map(([arg, a]) => ({
        name: arg,
        required: a.required,
        ...(typeof a.target === 'object' && 'param' in a.target ? { sentAs: a.target.param } : {}),
        ...(a.enum === undefined ? {} : { values: a.enum }),
        ...(a.description === undefined ? {} : { description: a.description }),
      })),
      fields: [...t.fields, ...t.fields.filter((f) => Object.hasOwn(m.lookups ?? {}, f)).map(labelName)],
      personalData: t.personalData ?? [],
      storeScope: scope ?? '',
    };
  });
}

/** `tool.field` of what is shown only where customer data is allowed. */
export const customerFields = (m: Manifest): string[] =>
  toolViews(m).flatMap((t) => t.fields.filter((f) => marked(t.personalData, f)).map((f) => `${t.name}.${f}`));

/** Everything of an extension, as `extension check` prints it. */
export function inspection(extension: Extension): object {
  const { manifest: m } = extension;
  return {
    requires: m.requires?.modules ?? [],
    operations: Object.entries(m.operations).map(([name, op]) => ({
      name,
      request: request(op),
      ...(op.params === undefined ? {} : { params: op.params }),
      ...(op.answer === undefined ? {} : { answer: op.answer }),
      ...('rest' in op && op.search !== undefined ? { search: op.search } : {}),
      ...('rest' in op && op.sort !== undefined ? { sort: op.sort } : {}),
    })),
    lookups: Object.entries(m.lookups ?? {}).map(([field, l]) => ({ field, ...l })),
    tools: toolViews(m),
  };
}

export interface ExtensionDiff {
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

/** From what is on (nothing, when it is off) to another version. */
export function diffExtensions(from: Extension | undefined, to: Extension): ExtensionDiff {
  const before = from === undefined ? [] : toolViews(from.manifest);
  const after = toolViews(to.manifest);
  const old = new Map(before.map((t) => [t.name, t]));
  const names = after.map((t) => t.name);
  const paths = (e: Extension | undefined) =>
    [...new Set(Object.values(e?.manifest.operations ?? {}).map(request))].sort();
  const fields = (tools: readonly ToolView[]) => tools.flatMap((t) => t.fields.map((f) => `${t.name}.${f}`));
  const hidden = (tools: readonly ToolView[], personal: boolean) =>
    tools.flatMap((t) =>
      t.fields.filter((f) => marked(t.personalData, f) === personal).map((f) => `${t.name}.${f}`),
    );
  const operation = (e: Extension, t: ToolView) => e.manifest.operations[t.operation];
  const lookups = (e: Extension, t: ToolView) =>
    Object.entries(e.manifest.lookups ?? {})
      .filter(([field]) => t.fields.includes(field))
      .map(([field, l]) => [field, l, e.manifest.operations[l.operation]]);

  const changed = after.flatMap((t) => {
    const o = old.get(t.name);
    if (o === undefined || from === undefined) return [];
    const what = (
      [
        ['title', o.title, t.title],
        ['description', o.description, t.description],
        ['arguments', o.arguments, t.arguments],
        ['fields', o.fields, t.fields],
        ['personal data', o.personalData, t.personalData],
        ['store scope', o.storeScope, t.storeScope],
        ['request', operation(from, o), operation(to, t)],
        ['labels', lookups(from, o), lookups(to, t)],
      ] as const
    ).flatMap(([name, a, b]) => (same(a, b) ? [] : [name]));
    return what.length === 0 ? [] : [{ name: t.name, what }];
  });
  const reworded = new Set(
    changed.filter((c) => c.what.includes('description') || c.what.includes('arguments')).map((c) => c.name),
  );

  return {
    tools: {
      added: names.filter((n) => !old.has(n)),
      removed: without([...old.keys()], names),
      changed,
    },
    paths: { added: without(paths(to), paths(from)), removed: without(paths(from), paths(to)) },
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
