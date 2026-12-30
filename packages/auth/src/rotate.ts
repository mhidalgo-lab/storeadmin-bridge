// SPDX-License-Identifier: Apache-2.0
// Master-key rotation (ADR-0016): re-wrap every data key under the current master key, in resumable batches. Interrupting
// (abort, crash, error) is safe: each row is updated on its own and rows already on the current key are not listed again.
// A row that cannot be re-wrapped (a key version that is not configured, a record that does not open) is reported and
// skipped: one bad row never stops the others. A row changed while the run was reading it is left alone.
import {
  type Page,
  type PageRequest,
  type SealedSecret,
  type Storage,
  StorageError,
} from '@storeadmin-bridge/storage';
import { KeyError, type KeyErrorCode, type Keyring } from './keyring.ts';
import { rewrap } from './seal.ts';
import { credentialAad, personalAad } from './secrets.ts';

export interface RotateOptions {
  /** Rows per page, 1-100; default 50. */
  batchSize?: number;
  onProgress?: (p: { done: number; remaining?: number }) => void;
  signal?: AbortSignal;
  /** At most this many credentials in this run; the result then says whether that was all, and where to go on. */
  maxRows?: number;
  /** Where an earlier run stopped: its `next`. */
  after?: string;
}

/**
 * A credential that could not be re-wrapped: its id and why. `message` and `hint` are the `KeyError`'s own text, which
 * names environment variables and versions and never any key material.
 */
export interface RotateFailure {
  readonly id: string;
  readonly code: KeyErrorCode;
  readonly message: string;
  readonly hint: string;
}

export interface RotateResult {
  readonly rewrapped: number;
  readonly failed: readonly RotateFailure[];
  /** Only with `maxRows`: every credential on an older key has been looked at. */
  readonly complete?: boolean;
  /** Only with `maxRows`, when not complete: give it as `after` to the next run. */
  readonly next?: string;
}

interface Row {
  readonly id: string;
  readonly storeId: string;
  readonly sealed: SealedSecret;
  aad(storeUrl: string): string;
}

/** The cursor of a run in the second table says so. */
const PERSONAL = 'personal:';

/** The shared credentials and then the logins of people, as one list. */
async function listOld(
  storage: Pick<Storage, 'credentials' | 'personalCredentials'>,
  kv: number,
  limit: number,
  after: string | undefined,
): Promise<Page<Row>> {
  const request = (cursor: string | undefined): PageRequest => ({
    limit,
    ...(cursor ? { after: cursor } : {}),
  });
  if (after?.startsWith(PERSONAL) !== true) {
    const page = await storage.credentials.listNotWrappedWith(kv, request(after));
    return {
      items: page.items.map((c) => ({ ...c, aad: (storeUrl) => credentialAad({ ...c, storeUrl }) })),
      next: page.next ?? PERSONAL,
    };
  }
  const page = await storage.personalCredentials.listNotWrappedWith(
    kv,
    request(after.slice(PERSONAL.length)),
  );
  return {
    items: page.items.map((c) => ({ ...c, aad: (storeUrl) => personalAad({ ...c, storeUrl }) })),
    ...(page.next === undefined ? {} : { next: PERSONAL + page.next }),
  };
}

export async function rotateCredentials(
  storage: Pick<Storage, 'credentials' | 'personalCredentials' | 'stores'>,
  keyring: Keyring,
  options: RotateOptions = {},
): Promise<RotateResult> {
  const limit = Math.min(100, Math.max(1, Math.trunc(options.batchSize ?? 50)));
  const failed: RotateFailure[] = [];
  let done = 0;
  let seen = 0;
  let after = options.after;
  const max = options.maxRows === undefined ? undefined : Math.max(1, Math.trunc(options.maxRows));
  for (;;) {
    if (options.signal?.aborted) break;
    // Whole pages only, so that the cursor of a page is where the next run goes on.
    const size = max === undefined ? limit : Math.min(limit, max - seen);
    const inPersonal = after?.startsWith(PERSONAL) === true;
    const page = await listOld(storage, keyring.current.version, size, after);
    for (const credential of page.items) {
      if (options.signal?.aborted) return { rewrapped: done, failed };
      // A record whose store is gone was tampered with: it then does not open, and is reported.
      const store = await storage.stores.get(credential.storeId);
      try {
        const sealed = await rewrap(keyring, credential.sealed, credential.aad(store?.url ?? ''));
        // Only while the row still holds what was wrapped again: a secret replaced meanwhile is newer and stays.
        const applied = await (inPersonal ? storage.personalCredentials : storage.credentials).rewrap(
          credential.id,
          sealed,
          credential.sealed,
        );
        if (!applied) continue; // changed meanwhile: not counted; listed again by the next run if still on an old key
      } catch (error) {
        if (error instanceof KeyError) {
          failed.push({ id: credential.id, code: error.code, message: error.message, hint: error.hint });
          continue;
        }
        if (error instanceof StorageError && error.code === 'not-found') continue; // deleted meanwhile
        throw error;
      }
      done++;
      options.onProgress?.({ done });
    }
    seen += page.items.length;
    after = page.next;
    if (after === undefined || (max !== undefined && seen >= max)) break;
  }
  if (max === undefined) return { rewrapped: done, failed };
  return {
    rewrapped: done,
    failed,
    complete: after === undefined,
    ...(after === undefined ? {} : { next: after }),
  };
}
