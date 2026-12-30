// SPDX-License-Identifier: Apache-2.0
// What is remembered of a workspace between requests: what its store looked like (ADR-0013) and the labels of its
// extensions. Kept by credential revision, address and store view, so a change starts afresh.
import { type Connection, connectionKey, createBudget, Profiles, TtlCache } from '@storeadmin-bridge/core';
import type { AccessRow } from '@storeadmin-bridge/storage';
import type { AppDeps } from './deps.ts';
import type { StoreAccess } from './stores.ts';

/** A look at a store may read its list of endpoints, which is much larger than the answer of a tool. */
export const LOOK = { maxResponseBytes: 16 * 1024 * 1024, requestTimeoutMs: 30_000, callBudget: 15 };

/** Everybody may ask for a look, and it is not counted as a call to the store. */
const ASKED_MS = 600_000;
const MAX_WORKSPACES = 500;
const LABELS = { max: 200, ttlMs: 600_000 };

export interface WorkspaceState {
  readonly profiles: Profiles;
  readonly labels: TtlCache<ReadonlyMap<string, string>>;
}

export interface Workspaces {
  /** The connection of the person who asks is only a source of the address and the credential. */
  for(row: AccessRow, connection: Connection): Promise<WorkspaceState>;
}

export function createWorkspaces(deps: AppDeps, access: StoreAccess): Workspaces {
  const { storage, clock, random, config } = deps;
  const kept = new TtlCache<{ state: WorkspaceState; ready: Promise<void> }>({
    max: MAX_WORKSPACES,
    ttlMs: Number.POSITIVE_INFINITY,
    clock,
  });
  return {
    async for(row, connection) {
      const { workspace, credential } = row;
      const key = JSON.stringify([
        workspace.id,
        credential.id,
        credential.revision,
        connection.url,
        connection.storeView ?? '',
      ]);
      let entry = kept.get(key);
      if (entry === undefined) {
        // Nothing of one person stays in what everybody of the workspace shares.
        const { packs: _p, extensions: _e, storeLimit: _l, ...rest } = connection;
        const stores = access.storesFor({ ...rest, customerData: false });
        const { gate } = access.callExtras;
        const profiles = new Profiles({
          ...(gate === undefined ? {} : { gate }),
          askedMs: ASKED_MS,
          sessions: () => [stores.session()],
          contextFor: () => ({
            clock,
            random,
            budget: createBudget(LOOK.callBudget),
            limits: { ...config.limits, ...LOOK },
            ...(deps.stopping === undefined ? {} : { signal: deps.stopping }),
          }),
          cache: {
            async read() {
              const text = await storage.profiles.get(workspace.id, credential.id, credential.revision);
              return text === undefined ? undefined : JSON.parse(text);
            },
            async write(_connection, profile) {
              await storage.profiles.put(
                {
                  workspaceId: workspace.id,
                  credentialId: credential.id,
                  revision: credential.revision,
                  profile: JSON.stringify(profile),
                },
                clock.now(),
              );
            },
          },
        });
        entry = {
          state: { profiles, labels: new TtlCache({ ...LABELS, clock }) },
          ready: profiles.load(),
        };
        kept.set(key, entry);
      }
      await entry.ready;
      // Looks in the background when nothing is known or what is known is old.
      entry.state.profiles.touch(connectionKey(connection));
      return entry.state;
    },
  };
}
