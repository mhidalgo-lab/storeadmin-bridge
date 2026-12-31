// SPDX-License-Identifier: Apache-2.0
// What is remembered of a workspace between requests: what its store looked like (ADR-0013) and the labels of its
// extensions. Kept by credential revision, address and store view, so a change starts afresh.
import { credentialKey } from '@storeadmin-bridge/auth';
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
  for(row: AccessRow, connection: Connection, toolCall: boolean): Promise<WorkspaceState>;
}

export function createWorkspaces(deps: AppDeps, access: StoreAccess): Workspaces {
  const { storage, clock, random, config } = deps;
  const alone = deps.awaitsAcrossRequests === false;
  const look = {
    ...LOOK,
    ...(config.look?.maxResponseBytes === undefined
      ? {}
      : { maxResponseBytes: config.look.maxResponseBytes }),
  };
  const kept = new TtlCache<WorkspaceState>({
    max: MAX_WORKSPACES,
    ttlMs: Number.POSITIVE_INFINITY,
    clock,
  });
  return {
    async for(row, connection, toolCall) {
      const { workspace } = row;
      const credential = row.credential ?? row.personal;
      const key = JSON.stringify([
        workspace.id,
        credentialKey(row),
        connection.url,
        connection.storeView ?? '',
      ]);
      let state = kept.get(key);
      if (state === undefined) {
        // Nothing of one person stays in what everybody of the workspace shares.
        const { packs: _p, extensions: _e, storeLimit: _l, writes: _w, ...rest } = connection;
        const shared = { ...rest, customerData: false };
        const profiles = new Profiles({
          gate: () => access.callExtras().gate,
          ...(config.look?.endpoints === undefined ? {} : { endpoints: config.look.endpoints }),
          askedMs: ASKED_MS,
          // A new one each time: a session may hold a sign-in in progress.
          sessions: () => [access.storesFor(shared).session()],
          contextFor: () => ({
            clock,
            random,
            budget: createBudget(look.callBudget),
            limits: { ...config.limits, ...look },
            ...(deps.stopping === undefined ? {} : { signal: deps.stopping }),
          }),
          cache: {
            async read() {
              if (credential === undefined) return undefined;
              const text = await storage.profiles.get(workspace.id, credential.id, credential.revision);
              return text === undefined ? undefined : JSON.parse(text);
            },
            async write(_connection, profile) {
              if (credential === undefined) return;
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
        await profiles.load();
        // Another request may have been faster: everybody then uses the same one. Only a finished one is kept.
        state = kept.get(key) ?? { profiles, labels: new TtlCache({ ...LABELS, clock }) };
        kept.set(key, state);
      }
      const begins = !toolCall || config.look?.besideCalls !== false;
      if (alone || !begins) state = { ...state, profiles: state.profiles.forRequest(begins) };
      // Looks in the background when nothing is known or what is known is old. Nobody can look without signing in.
      if (credential !== undefined) state.profiles.touch(connectionKey(connection));
      return state;
    },
  };
}
