// SPDX-License-Identifier: Apache-2.0
// What a manifest of a configuration file can do, said in the plan (ADR-0031): an owner who imports it installs it, so
// they read what installing shows, from the same code (`admin/extensions.ts`, `admin/diff.ts`).
import { type CodeExtension, type Extension, parseCodeExtension, servedName } from '@storeadmin-bridge/core';
import { CODE_WARNING, codeToolViews } from '../admin/code.ts';
import { describeWrite, diffExtensions, type ToolView, toolViews } from '../admin/diff.ts';
import { ApiError } from '../admin/errors.ts';
import { accepted } from '../admin/extensions.ts';
import { ConfigFileError } from './format.ts';

export interface Reviewed {
  readonly extension: Extension;
  readonly warnings: readonly string[];
}

/** The rule of installing, with the name of the extension in the refusal. `id` has passed the shape of an id. */
export async function installable(id: string, manifest: string): Promise<Reviewed> {
  try {
    return await accepted(manifest);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const errors = (error.options.fields?.['errors'] ?? []) as string[];
    throw new ConfigFileError(`Extension "${id}" is not accepted: ${errors.slice(0, 5).join('; ')}`);
  }
}

const list = (items: readonly string[]): string => items.join(', ');
const toolNames = (names: readonly string[]): string[] => [...new Set(names)];

const toolLines = (tools: readonly ToolView[]): string[] =>
  tools.flatMap((t) => [
    t.write === undefined
      ? `tool ${t.name}: ${t.request}; shows ${list(t.fields)}${
          t.personalData.length === 0 ? '' : `; customer data: ${list(t.personalData)}`
        }; store scope ${t.storeScope}`
      : `tool ${t.name}: CHANGES the store: ${describeWrite(t.write)}`,
    `  the model reads: ${t.description}`,
  ]);

/** Every tool with its request and fields, and every warning of the review. */
export function reviewLines({ extension, warnings }: Reviewed): string[] {
  const { manifest: m } = extension;
  const lookups = Object.entries(m.lookups ?? {}).map(([field, l]) => {
    const op = m.operations[l.operation];
    return `labels of ${field}: ${op === undefined ? l.operation : 'rest' in op ? op.rest : op.graphql}`;
  });
  return [...toolLines(toolViews(m)), ...lookups, ...warnings.map((w) => `warning: ${w}`)];
}

/**
 * The warnings that installing would give of a declaration: the same check, which wants functions and never runs one
 * here.
 */
async function declarationWarnings({ text }: CodeExtension): Promise<readonly string[]> {
  const data = JSON.parse(text) as { tools: Record<string, Record<string, unknown>> };
  const none = () => undefined;
  for (const tool of Object.values(data.tools)) tool[tool['write'] === undefined ? 'run' : 'plan'] = none;
  return (await parseCodeExtension(data)).warnings;
}

/** Of a deployed code extension: what it declares, and what of that needs a flag. */
export async function codeReview(
  extension: CodeExtension,
): Promise<{ readonly lines: string[]; readonly writes: string[]; readonly personal: string[] }> {
  const tools = codeToolViews(extension.declaration);
  const warnings = await declarationWarnings(extension);
  return {
    lines: [CODE_WARNING, ...toolLines(tools), ...warnings.map((w) => `warning: ${w}`)],
    writes: tools.filter((t) => t.write !== undefined).map((t) => t.name),
    personal: warnings.filter((w) => w.endsWith('may be personal data')),
  };
}

/** What another version changes, in the words of `workspace extension update`. */
export function changeLines(from: Reviewed, to: Reviewed): string[] {
  const d = diffExtensions(from.extension, to.extension);
  const line = (title: string, items: readonly string[]) =>
    items.length === 0 ? [] : [`${title}: ${list(items)}`];
  return [
    ...line('tools added', d.tools.added),
    ...line('tools removed', d.tools.removed),
    ...d.tools.changed.map((t) => `tool ${t.name} changed: ${list(t.what)}`),
    ...d.writes.map((w) => `${w.tool} CHANGES the store: ${w.what}`),
    ...line('newly read from the store', d.paths.added),
    ...line('no longer read', d.paths.removed),
    ...line('fields added', d.fields.added),
    ...line('fields removed', d.fields.removed),
    ...line('customer data newly shown where it is allowed', d.personalData.added),
    ...line('NOW SHOWN TO EVERYBODY, was customer data', d.personalData.unmarked),
    ...d.scope.map((s) => `store scope of ${s.tool}: ${s.from ?? 'new'} -> ${s.to}`),
    ...d.descriptions.map((t) => `the model reads, of ${t.tool}: ${t.text}`),
    ...to.warnings.filter((w) => !from.warnings.includes(w)).map((w) => `warning: ${w}`),
  ];
}

/** What of a new version needs a flag: tools that change the store, and personal data nobody marked. */
export function risks(
  from: Reviewed | undefined,
  to: Reviewed,
): { readonly writes: string[]; readonly personal: string[] } {
  const d = diffExtensions(from?.extension, to.extension);
  // A warning that was there counts again when the tool now asks something else: the same field names from another
  // path are other data.
  const asks = (what: string) => d.tools.changed.filter((c) => c.what.includes(what)).map((c) => c.name);
  const moved = new Set([...asks('request'), ...asks('what it changes')]);
  const labels = asks('labels').length > 0;
  const again = (w: string): boolean => {
    const tool = /^tools\.([^:]+):/.exec(w)?.[1];
    return tool === undefined ? labels : moved.has(servedName(to.extension.manifest.id, tool));
  };
  const before = from?.warnings ?? [];
  return {
    writes: toolNames(d.writes.map((w) => w.tool)),
    personal: [
      // The wording of `checkFields` and `checkAsked` (core, manifest.ts); a test holds it.
      ...to.warnings.filter((w) => w.endsWith('may be personal data') && (!before.includes(w) || again(w))),
      ...d.personalData.unmarked.map((f) => `${f} was customer data and is now shown to everybody`),
    ],
  };
}
