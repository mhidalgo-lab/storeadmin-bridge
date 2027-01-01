// SPDX-License-Identifier: Apache-2.0
// The registry of one request: the built-in packs and the pinned versions of its extensions. What is kept between
// requests are definitions only, never request data.
import {
  builtInRegistry,
  codeExtensionPack,
  type Extension,
  extensionPack,
  type Pack,
  parseExtension,
  readCodeDeclaration,
  type ToolRegistry,
  TtlCache,
} from '@storeadmin-bridge/core';
import type { ExtensionVersionRecord, WorkspaceExtensionRecord } from '@storeadmin-bridge/storage';
import { codePackOf, deployedCode } from './code.ts';
import type { AppDeps } from './deps.ts';
import { createLineThrottle, suppressedField } from './line-throttle.ts';

const MAX_PARSED = 200;
const MAX_REGISTRIES = 100;

type Pinned = Pick<WorkspaceExtensionRecord, 'extensionId' | 'digest'>;

/** Why an extension that is on has no tools. */
export type LeftOut = 'declaration-changed' | 'not-deployed' | 'names-taken' | 'unreadable';

export const LEFT_OUT: Readonly<Record<LeftOut, string>> = {
  'declaration-changed':
    'Paused: the deployment declares something else than this workspace accepted. It has no tools until an admin reads the difference and accepts it.',
  'not-deployed': 'Not deployed: this server does not have this code extension, so it has no tools here.',
  'names-taken':
    'Left out: another extension of this workspace has tools with the same names. Switch one of the two off.',
  unreadable: 'Left out: this server cannot load the version that is on here.',
};

export interface Composed {
  readonly registry: ToolRegistry;
  /** By extension id: those that are on and have no tools, with the reason. */
  readonly leftOut: ReadonlyMap<string, LeftOut>;
}

export interface Registries {
  /** One that cannot be read is left out, and said in the log: the rest of the workspace keeps working. */
  for(extensions: readonly Pinned[]): Promise<ToolRegistry>;
  /** The same, and which of them were left out. */
  compose(extensions: readonly Pinned[]): Promise<Composed>;
}

/** A code extension as it was recorded: names and sizes only. */
interface Recorded {
  readonly digest: string;
  readonly id: string;
  readonly pack: Pack;
}

export function createRegistries(
  deps: Pick<AppDeps, 'storage' | 'logger' | 'clock' | 'codeExtensions' | 'deploymentUnknown'>,
): Registries {
  const { storage, logger, clock } = deps;
  const forever = Number.POSITIVE_INFINITY;
  const parsed = new TtlCache<Extension>({ max: MAX_PARSED, ttlMs: forever, clock });
  const composed = new TtlCache<ToolRegistry>({ max: MAX_REGISTRIES, ttlMs: forever, clock });
  const throttle = createLineThrottle(clock);

  // Those of the deployment, by digest. A workspace that accepted another one gets none: it is paused there.
  const code = new Map(
    (deps.codeExtensions ?? []).map((e) => [e.digest, { id: e.declaration.id, pack: codeExtensionPack(e) }]),
  );

  const unusable = (id: string, why: string): undefined => {
    const held = throttle(`${id}:${why}`);
    if (held !== undefined)
      logger.error('extension left out', { extension: id, reason: why, ...suppressedField(held) });
    return undefined;
  };

  const load = async (
    e: Pinned,
    known: ReadonlyMap<string, Extension>,
    records: ReadonlyMap<string, ExtensionVersionRecord>,
  ): Promise<Extension | LeftOut | Recorded> => {
    const out = (left: LeftOut, why: string): LeftOut => {
      unusable(e.extensionId, why);
      return left;
    };
    let extension = known.get(e.digest);
    if (extension === undefined) {
      const record = records.get(e.digest);
      if (record === undefined) return out('unreadable', 'its version is not installed');
      if (record.kind === 'code') {
        // Beside the database no module may be loaded: what is on still counts against the limit of the tool list.
        if (deps.deploymentUnknown === true) {
          const declared = await readCodeDeclaration(record.manifest, record.digest);
          if (declared !== undefined)
            return { digest: e.digest, id: e.extensionId, pack: codePackOf(declared, e.digest) };
        }
        return out(
          deployedCode(deps, e.extensionId) === undefined ? 'not-deployed' : 'declaration-changed',
          'this deployment has not the declaration that the workspace accepted',
        );
      }
      const read = (await parseExtension(record.manifest)).extension;
      if (read === undefined) return out('unreadable', 'its manifest is not accepted any more');
      // The stored text must be the reviewed one.
      if (read.digest !== e.digest) return out('unreadable', 'its manifest does not match the digest');
      parsed.set(e.digest, read);
      extension = read;
    }
    return extension.manifest.id === e.extensionId
      ? extension
      : out('unreadable', 'its manifest is of another extension');
  };

  const compose = async (extensions: readonly Pinned[]): Promise<Composed> => {
    const leftOut = new Map<string, LeftOut>();
    const deployed = extensions.flatMap((e) => {
      const found = code.get(e.digest);
      return found?.id === e.extensionId ? [{ digest: e.digest, ...found }] : [];
    });
    const manifests = extensions.filter((e) => !code.has(e.digest));
    // Held here: the cache may drop one while the others are read.
    const known = new Map<string, Extension>();
    for (const { digest } of manifests) {
      const kept = parsed.get(digest);
      if (kept !== undefined) known.set(digest, kept);
    }
    const missing = manifests.map((e) => e.digest).filter((digest) => !known.has(digest));
    const records = new Map(
      missing.length === 0
        ? []
        : (await storage.extensions.byDigests(missing)).map((r) => [r.digest, r] as const),
    );
    const loaded: Extension[] = [];
    const recorded: Recorded[] = [];
    for (const [i, result] of (await Promise.all(manifests.map((e) => load(e, known, records)))).entries())
      if (typeof result === 'string') leftOut.set(manifests[i]?.extensionId ?? '', result);
      else if ('pack' in result) recorded.push(result);
      else loaded.push(result);
    type Entry = { readonly digest: string; readonly id: string; readonly pack: () => Pack };
    const byId = (a: Entry, b: Entry) => (a.id < b.id ? -1 : 1);
    // Code first, so that a manifest installed later cannot push out what was accepted. Never the order of digests.
    const packs: Entry[] = [
      ...[...deployed, ...recorded]
        .map((e) => ({ digest: e.digest, id: e.id, pack: () => e.pack }))
        .sort(byId),
      ...loaded
        .map((e) => ({ digest: e.digest, id: e.manifest.id, pack: () => extensionPack(e) }))
        .sort(byId),
    ];
    const key = packs.map((e) => e.digest).join();
    const kept = composed.get(key);
    if (kept !== undefined) return { registry: kept, leftOut };
    const registry = builtInRegistry();
    let complete = true;
    for (const { id, pack } of packs)
      try {
        registry.registerPack(pack());
      } catch {
        complete = false;
        leftOut.set(id, 'names-taken');
        unusable(id, 'its tools cannot be registered');
      }
    if (complete) composed.set(key, registry);
    return { registry, leftOut };
  };

  return { compose, for: async (extensions) => (await compose(extensions)).registry };
}
