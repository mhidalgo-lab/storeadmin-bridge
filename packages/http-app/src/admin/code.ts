// SPDX-License-Identifier: Apache-2.0
// What a person reads of a code extension: its declaration, never its code (ADR-0024), in the shape of a manifest, so
// that the same pages show both.
import {
  type CodeDeclaration,
  type CodeExtension,
  codeExtensionPack,
  forTerminal,
  readCodeDeclaration,
  servedDescription,
  servedName,
} from '@storeadmin-bridge/core';
import type { ExtensionVersionRecord, WorkspaceExtensionRecord } from '@storeadmin-bridge/storage';
import { deployedCode } from '../code.ts';
import type { AppDeps } from '../deps.ts';
import { LEFT_OUT, type LeftOut } from '../registries.ts';
import {
  customerFieldsOf,
  type Described,
  diffDescribed,
  type ExtensionDiff,
  operationViews,
  requestOf,
  type ToolView,
} from './diff.ts';

export const CODE_WARNING =
  'This is code, added by whoever deploys this server. It is not contained: it runs with all the rights of the server and can reach every secret and the data of every workspace. What follows is what it declares, which says nothing about what it does.';

export type Paused = Extract<LeftOut, 'declaration-changed' | 'not-deployed'>;

export const unknownDeployment = (deps: Pick<AppDeps, 'codeExtensions' | 'deploymentUnknown'>): boolean =>
  deps.deploymentUnknown === true && (deps.codeExtensions?.length ?? 0) === 0;

/** What a workspace has on, with what the deployment says about it. Manifests are as they are stored. */
export function pinnedState(
  deps: Pick<AppDeps, 'codeExtensions' | 'deploymentUnknown'>,
  on: WorkspaceExtensionRecord,
  record: Pick<ExtensionVersionRecord, 'kind'> | undefined,
): WorkspaceExtensionRecord & {
  readonly code?: true;
  readonly paused?: Paused;
  readonly pausedReason?: string;
  readonly deployed?: { readonly version: string; readonly digest: string };
} {
  if (record?.kind !== 'code') return on;
  const found = deployedCode(deps, on.extensionId);
  // The same declaration under a new number: the number of the deployment.
  if (found?.digest === on.digest) return { ...on, code: true, version: found.declaration.version };
  // Beside the database with no module loaded, nothing is known of the server.
  if (found === undefined && unknownDeployment(deps)) return { ...on, code: true };
  const paused: Paused = found === undefined ? 'not-deployed' : 'declaration-changed';
  return {
    ...on,
    code: true,
    paused,
    pausedReason: LEFT_OUT[paused],
    ...(found === undefined
      ? {}
      : { deployed: { version: found.declaration.version, digest: found.digest } }),
  };
}

/** The declaration of a recorded version. Absent: this server cannot read it any more. */
export async function declarationOf(
  deps: Pick<AppDeps, 'codeExtensions'>,
  record: ExtensionVersionRecord,
): Promise<CodeDeclaration | undefined> {
  const found = deployedCode(deps, record.extensionId);
  if (found?.digest === record.digest) return found.declaration;
  return readCodeDeclaration(record.manifest, record.digest);
}

/** The tools of a declaration that is not deployed, for their names and sizes only: nothing can be called. */
export function codePackOf(declaration: CodeDeclaration, digest: string) {
  const none = () => undefined;
  const extension: CodeExtension = {
    declaration,
    digest,
    text: '',
    functions: new Map(Object.keys(declaration.tools).map((name) => [name, none] as const)),
  };
  return codeExtensionPack(extension);
}

type Tool = CodeDeclaration['tools'][string];

function argumentText(a: Tool['input'][string]): string {
  const bounds = Object.entries(a)
    .filter(([k]) => !['type', 'description', 'optional', 'values'].includes(k))
    .map(([k, v]) => `, ${k} ${String(v)}`);
  return `${a.type}${bounds.join('')}${a.description === undefined ? '' : `. ${a.description}`}`;
}

function writeView(d: CodeDeclaration, t: Tool): ToolView['write'] {
  const w = t.write;
  const op = w === undefined ? undefined : d.operations[w.operation];
  if (w === undefined || op === undefined || !('rest' in op)) return undefined;
  return {
    request: op.rest,
    appliesTo: w.scope === 'all' ? 'the whole store' : 'the store view of the argument store_view',
    body: Object.entries(op.body ?? {}).map(([path, f]) => ({
      path,
      source:
        'value' in f
          ? `always ${JSON.stringify(f.value)}`
          : `chosen by the code, ${'enum' in f ? `one of ${f.enum.join(', ')}` : f.type}${f.optional ? ', or not sent' : ''}`,
    })),
    says: Object.values(w.shows ?? {}),
    boxes: (w.confirm ?? []).map((c) => (c.when === undefined ? c.title : `${c.title} (when ${c.when})`)),
    irreversible: w.irreversible === true,
  };
}

const operationsOf = (d: CodeDeclaration, t: Tool) =>
  [...Object.keys(t.reads), ...(t.write === undefined ? [] : [t.write.operation])].flatMap((name) => {
    const op = d.operations[name];
    return op === undefined ? [] : [[name, op] as const];
  });

export function codeToolViews(d: CodeDeclaration): ToolView[] {
  return Object.entries(d.tools).map(([name, t]) => {
    const operations = operationsOf(d, t);
    const write = writeView(d, t);
    const fields = (of: (read: Tool['reads'][string]) => readonly string[]) =>
      Object.entries(t.reads).flatMap(([op, read]) => of(read).map((f) => `${op}.${f}`));
    return {
      ...(write === undefined ? {} : { write }),
      name: servedName(d.id, name),
      title: t.title,
      description: servedDescription(d, t.description),
      operation: operations.map(([n]) => n).join(', '),
      request: operations.map(([, op]) => requestOf(op)).join('; '),
      arguments: Object.entries(t.input).map(([arg, a]) => ({
        name: arg,
        required: a.optional !== true,
        ...(a.type === 'enum' ? { values: a.values } : {}),
        description: argumentText(a),
      })),
      fields: fields((read) => read.fields),
      personalData: fields((read) => read.personalData ?? []),
      storeScope: t.storeScope,
    };
  });
}

export const codeInspection = (d: CodeDeclaration): object => ({
  requires: d.requires?.modules ?? [],
  operations: operationViews(d.operations),
  lookups: [],
  tools: codeToolViews(d),
});

export const codeCustomerFields = (d: CodeDeclaration): string[] => customerFieldsOf(codeToolViews(d));

function described(d: CodeDeclaration): Described {
  const byName = new Map(Object.entries(d.tools).map(([name, t]) => [servedName(d.id, name), t]));
  return {
    tools: codeToolViews(d),
    paths: [...new Set(Object.values(d.operations).map(requestOf))].sort(),
    parts(view) {
      const t = byName.get(view.name) as Tool;
      return [
        ['title', t.title],
        ['description', view.description],
        ['arguments', t.input],
        ['fields', view.fields],
        ['personal data', view.personalData],
        ['store scope', t.storeScope],
        ['request', operationsOf(d, t)],
        ['what it changes', t.write],
        ['most requests', t.maxRequests],
      ];
    },
  };
}

/** In full: a person accepts it, so nothing is cut, and what cannot be seen is written out. */
const text = (value: unknown): string =>
  forTerminal(typeof value === 'string' ? value : (JSON.stringify(value) ?? 'none'));

type Values = NonNullable<ExtensionDiff['values']>[number];

/**
 * What the names of a difference stand for: of a changed tool each part that differs, old and new, and of a new one
 * the requests it makes, with their parameters and bodies.
 */
function valuesOf(from: CodeDeclaration | undefined, to: CodeDeclaration, diff: ExtensionDiff): Values[] {
  const values: Values[] = [];
  for (const what of diff.extension ?? [])
    values.push({
      of: 'the extension',
      what,
      before: text(from?.[what as 'title']),
      after: text(to[what as 'title']),
    });
  const old = from === undefined ? undefined : described(from);
  const next = described(to);
  const was = new Map(old?.tools.map((t) => [t.name, new Map(old.parts(t))]));
  for (const tool of next.tools) {
    const before = was.get(tool.name);
    const changed = diff.tools.changed.find((c) => c.name === tool.name)?.what;
    for (const [what, value] of next.parts(tool)) {
      if (before === undefined) {
        if (value !== undefined && (what === 'request' || what === 'what it changes'))
          values.push({ of: tool.name, what, after: text(value) });
      } else if (changed?.includes(what) === true)
        values.push({ of: tool.name, what, before: text(before.get(what)), after: text(value) });
    }
  }
  return values;
}

/** From what was accepted (nothing, when it is off or cannot be read) to what is deployed. */
export function diffCode(from: CodeDeclaration | undefined, to: CodeDeclaration): ExtensionDiff {
  const diff = diffDescribed(from === undefined ? undefined : described(from), described(to));
  const head =
    from === undefined
      ? []
      : (['title', 'requires', 'platforms'] as const).filter(
          (k) => JSON.stringify(from[k]) !== JSON.stringify(to[k]),
        );
  const full = head.length === 0 ? diff : { ...diff, extension: head };
  return { ...full, values: valuesOf(from, to, full) };
}
