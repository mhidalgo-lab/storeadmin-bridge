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
  type ToolRegistry,
  TtlCache,
} from '@storeadmin-bridge/core';
import type { ExtensionVersionRecord, WorkspaceExtensionRecord } from '@storeadmin-bridge/storage';
import type { AppDeps } from './deps.ts';
import { createLineThrottle, suppressedField } from './line-throttle.ts';

const MAX_PARSED = 200;
const MAX_REGISTRIES = 100;

type Pinned = Pick<WorkspaceExtensionRecord, 'extensionId' | 'digest'>;

export interface Registries {
  /** One that cannot be read is left out, and said in the log: the rest of the workspace keeps working. */
  for(extensions: readonly Pinned[]): Promise<ToolRegistry>;
}

export function createRegistries(
  deps: Pick<AppDeps, 'storage' | 'logger' | 'clock' | 'codeExtensions'>,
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
  ): Promise<Extension | undefined> => {
    let extension = known.get(e.digest);
    if (extension === undefined) {
      const record = records.get(e.digest);
      if (record === undefined) return unusable(e.extensionId, 'its version is not installed');
      if (record.kind === 'code')
        return unusable(e.extensionId, 'this deployment has not the declaration that the workspace accepted');
      const read = (await parseExtension(record.manifest)).extension;
      if (read === undefined) return unusable(e.extensionId, 'its manifest is not accepted any more');
      // The stored text must be the reviewed one.
      if (read.digest !== e.digest) return unusable(e.extensionId, 'its manifest does not match the digest');
      parsed.set(e.digest, read);
      extension = read;
    }
    return extension.manifest.id === e.extensionId
      ? extension
      : unusable(e.extensionId, 'its manifest is of another extension');
  };

  return {
    async for(extensions) {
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
      const loaded = (await Promise.all(manifests.map((e) => load(e, known, records)))).filter(
        (e) => e !== undefined,
      );
      const packs: Array<{ readonly digest: string; readonly id: string; readonly pack: () => Pack }> = [
        ...loaded.map((e) => ({ digest: e.digest, id: e.manifest.id, pack: () => extensionPack(e) })),
        ...deployed.map((e) => ({ digest: e.digest, id: e.id, pack: () => e.pack })),
      ];
      packs.sort((a, b) => (a.digest < b.digest ? -1 : 1));
      const key = packs.map((e) => e.digest).join();
      const kept = composed.get(key);
      if (kept !== undefined) return kept;
      const registry = builtInRegistry();
      let complete = true;
      for (const { id, pack } of packs)
        try {
          registry.registerPack(pack());
        } catch {
          complete = false;
          unusable(id, 'its tools cannot be registered');
        }
      if (complete) composed.set(key, registry);
      return registry;
    },
  };
}
