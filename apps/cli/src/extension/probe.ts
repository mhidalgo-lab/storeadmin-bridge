// SPDX-License-Identifier: Apache-2.0
// Whether a store can run the tools of an extension, and whether the credential may: asks each endpoint that needs no
// argument for one row, and looks the others up in the store's own list. Shows no data of the store.
import {
  type CodeExtension,
  type Connection,
  ErrorCode,
  type Extension,
  hasModule,
  hasOperation,
  isSabError,
  isWrite,
  type ManifestOperation,
  type Operation,
  runOperation,
  servedName,
  toolArguments,
} from '@storeadmin-bridge/core';
import { z } from 'zod';
import { explain, type Say } from '../doctor.ts';
import type { Host } from '../stdio.ts';

/** What is asked about an extension, whether it is a manifest or code. */
export interface Probed {
  readonly id: string;
  readonly modules: readonly string[];
  readonly operations: Readonly<Record<string, ManifestOperation>>;
  /** The tools that need an operation, by the name a client sees, and a field to ask for. */
  readonly usersOf: (operation: string) => string[];
  readonly fieldOf: (operation: string) => string[];
}

function fromManifest({ manifest: m }: Extension): Probed {
  return {
    id: m.id,
    modules: m.requires?.modules ?? [],
    operations: m.operations,
    usersOf: (operation) =>
      Object.entries(m.tools)
        .filter(
          ([, t]) =>
            t.operation === operation ||
            t.write?.before === operation ||
            (t.write === undefined && t.fields.some((f) => m.lookups?.[f]?.operation === operation)),
        )
        .map(([name]) => servedName(m.id, name)),
    fieldOf: (operation) => {
      const tool = Object.values(m.tools).find(
        (t) => (t.write === undefined ? t.operation : t.write.before) === operation,
      );
      const lookup = Object.values(m.lookups ?? {}).find((l) => l.operation === operation);
      return tool !== undefined ? tool.fields.slice(0, 1) : lookup !== undefined ? [lookup.key] : [];
    },
  };
}

function fromCode({ declaration: d }: CodeExtension): Probed {
  return {
    id: d.id,
    modules: d.requires?.modules ?? [],
    operations: d.operations,
    usersOf: (operation) =>
      Object.entries(d.tools)
        .filter(([, t]) => Object.hasOwn(t.reads, operation) || t.write?.operation === operation)
        .map(([name]) => servedName(d.id, name)),
    fieldOf: (operation) =>
      Object.values(d.tools)
        .flatMap((t) => t.reads[operation]?.fields ?? [])
        .slice(0, 1),
  };
}

export async function probeExtension(
  host: Host,
  connection: Connection,
  extension: Extension | CodeExtension,
  say: Say,
): Promise<void> {
  const m = 'manifest' in extension ? fromManifest(extension) : fromCode(extension);
  const profile = host.profiles.get(connection.name);
  const { modules } = m;
  const absent = modules.length > 0 && modules.every((x) => hasModule(profile, x) === false);
  if (absent) return say('problem', `${m.id}: the store does not have the module ${modules.join(' or ')}.`);
  const session = host.contextFor().stores.session(connection.name);
  for (const [name, source] of Object.entries(m.operations)) {
    const op: Operation = { ...source, id: `${m.id}.${name}` };
    const what = `${m.id}: ${'rest' in op ? op.rest : `GraphQL query ${name}`}`;
    const without = `Affects ${m.usersOf(name).join(', ')}.`;
    // A write is never tried: only the list of endpoints of the store says whether it is there.
    if ('rest' in source && isWrite(source)) {
      const listed = hasOperation(profile, { id: op.id, write: source.rest, body: z.never() });
      if (!listed) say('problem', `${what}: the store does not have this endpoint. ${without}`);
      else if (profile?.writes === undefined)
        say('note', `${what}: not checked, the store does not list its endpoints. A write is never tried.`);
      else say('ok', `${what}: listed by the store. A write is never tried.`);
      continue;
    }
    if (!hasOperation(profile, op)) {
      say(
        'problem',
        `${what}: the credential has no permission, or the module has another version. ${without}`,
      );
      continue;
    }
    if ([...toolArguments(op).values()].some((a) => a.required)) {
      say(
        profile?.reads === undefined || !('rest' in op) ? 'note' : 'ok',
        `${what}: ${profile?.reads === undefined || !('rest' in op) ? 'not tried, because it needs an argument' : 'listed by the store'}`,
      );
      continue;
    }
    try {
      await runOperation(host.contextFor(), session, op, { fields: m.fieldOf(name), limit: 1 });
      say('ok', what);
    } catch (error) {
      if (!isSabError(error)) throw error;
      if (error.code === ErrorCode.UpstreamForbidden) say('problem', `${what}: no permission. ${without}`);
      else say('problem', `${what}: ${explain(error)} ${without}`);
    }
  }
}
