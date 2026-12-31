// SPDX-License-Identifier: Apache-2.0
// The master key of a deployment: the file it is saved in, whether it opens what is stored, and changing it. A key is
// in a file before it is anywhere else, and no step deletes or overwrites the only copy of one.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { generateMasterKey, loadKeyring, parseMasterKey } from '../../packages/auth/src/keyring.ts';
import { openCredential, openImsApp, openPersonal } from '../../packages/auth/src/secrets.ts';
import type { CredentialRecord, PersonalAuthKind } from '../../packages/storage/src/types.ts';
import { SetupError } from './config.ts';

export interface SavedKeys {
  readonly current: string;
  readonly version: number;
  /** While a change of the key is not finished. */
  readonly previous?: string;
}

export function readKeys(path: string): SavedKeys | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  const value = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1]?.trim();
  const current = value('SAB_MASTER_KEY') ?? '';
  const previous = value('SAB_MASTER_KEY_PREVIOUS');
  try {
    if (previous !== undefined) parseMasterKey(previous);
    const { version } = parseMasterKey(current);
    // It may have been copied here by hand.
    chmodSync(path, 0o600);
    return { current, version, ...(previous === undefined ? {} : { previous }) };
  } catch {
    throw new SetupError(
      `${path} exists but holds no SAB_MASTER_KEY=v<N>:... line. Move it away (keep it if it matters) and run setup again.`,
    );
  }
}

const text = (keys: Pick<SavedKeys, 'current' | 'previous'>): string =>
  `SAB_MASTER_KEY=${keys.current}\n${keys.previous === undefined ? '' : `SAB_MASTER_KEY_PREVIOUS=${keys.previous}\n`}`;

/** A new file, for its owner only. Never over another one. */
export function writeNewKeys(path: string, keys: Pick<SavedKeys, 'current' | 'previous'>): void {
  writeFileSync(path, text(keys), { mode: 0o600, flag: 'wx' });
}

/** The old file stays whole until the new one is there. */
function replaceKeys(path: string, keys: Pick<SavedKeys, 'current' | 'previous'>): void {
  const next = `${path}.new`;
  writeFileSync(next, text(keys), { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, path);
}

/** One stored credential of each key version, with the address it is bound to. */
export const SEALED_SQL =
  'SELECT c.id, c.store_id, c.auth_kind, c.username, c.sealed, c.kv, s.url FROM credentials c JOIN stores s ON s.id = c.store_id GROUP BY c.kv';
/** The same of the store logins of people. Apart, because a database of an older release does not have the table. */
export const SEALED_PERSONAL_SQL =
  'SELECT c.id, c.workspace_id, c.user_id, c.store_id, c.auth_kind, c.username, c.sealed, c.kv, s.url FROM personal_credentials c JOIN stores s ON s.id = c.store_id GROUP BY c.kv';
export interface SealedRow {
  readonly id: string;
  readonly store_id: string;
  /** Both only for the login of a person. */
  readonly workspace_id?: string;
  readonly user_id?: string;
  readonly auth_kind: CredentialRecord['authKind'] | PersonalAuthKind;
  readonly username: string | null;
  readonly sealed: string;
  readonly kv: number;
  readonly url: string;
}

/** Whether these keys open what is stored. The version alone does not say it: two keys can both be "v1". */
export async function opens(
  keys: Pick<SavedKeys, 'current' | 'previous'>,
  rows: readonly SealedRow[],
): Promise<boolean> {
  try {
    const keyring = await loadKeyring(keys);
    for (const r of rows) {
      const { workspace_id: workspaceId, user_id: userId } = r;
      const record = {
        id: r.id,
        storeId: r.store_id,
        sealed: JSON.parse(r.sealed),
        ...(r.username === null ? {} : { username: r.username }),
      };
      if (workspaceId !== undefined && userId !== undefined)
        await openPersonal(
          keyring,
          { ...record, workspaceId, userId, authKind: r.auth_kind as PersonalAuthKind },
          r.url,
        );
      else {
        const authKind = r.auth_kind as CredentialRecord['authKind'];
        // An Adobe app opens in its own way: it signs in no connection.
        const open = authKind === 'ims-app' ? openImsApp : openCredential;
        await open(keyring, { ...record, authKind }, r.url);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export interface KeyChange {
  readonly path: string;
  readonly out: (line: string) => void;
  /** Names of the secrets of the Worker. */
  readonly secrets: () => Promise<readonly string[]>;
  readonly sealed: () => Promise<readonly SealedRow[]>;
  /** Stores both keys in one step. */
  readonly upload: (keys: { readonly current: string; readonly previous: string }) => Promise<void>;
  readonly removePrevious: () => Promise<void>;
}

const wrongFile = (path: string) =>
  new SetupError(
    `The key in ${path} does not open the stored credentials. Give the file that holds the present key with --key-file. Nothing was changed.`,
  );

/** Gives the Worker a new key beside the old one. Can stop anywhere and be run again. */
export async function rotateKey(c: KeyChange): Promise<void> {
  let keys = readKeys(c.path);
  if (keys === undefined)
    throw new SetupError(
      `${c.path} is missing. Put the present key there as SAB_MASTER_KEY=v<N>:... (it is in your password manager), or name its file with --key-file.`,
    );
  const secrets = await c.secrets();
  if (!secrets.includes('SAB_MASTER_KEY'))
    throw new SetupError('The Worker has no master key: run `pnpm cf:setup` first.');
  if (!(await opens(keys, await c.sealed()))) throw wrongFile(c.path);
  if (keys.previous === undefined) {
    if (secrets.includes('SAB_MASTER_KEY_PREVIOUS'))
      throw new SetupError(
        'A change of the key is not finished, and its keys are not in this file. Finish it with the file that holds both.',
      );
    const old = `${c.path}.v${keys.version}`;
    if (!existsSync(old)) writeNewKeys(old, { current: keys.current });
    else if (readKeys(old)?.current !== keys.current)
      throw new SetupError(`${old} holds another key. Move it away (keep it) and run this again.`);
    const current = generateMasterKey(keys.version + 1);
    keys = { current, version: keys.version + 1, previous: keys.current };
    replaceKeys(c.path, keys);
    c.out(`The new master key is in ${c.path}, the old one also in ${old}.`);
    c.out('COPY THE NEW KEY INTO A PASSWORD MANAGER NOW, and keep the old one there for old backups.');
  } else c.out(`Going on with the change to version ${keys.version}.`);
  await c.upload({ current: keys.current, previous: keys.previous as string });
  c.out('The Worker has both keys and re-seals a few credentials every ten minutes.');
  c.out(
    `When \`storeadmin-bridge admin key status\` says "complete" for version ${keys.version}: pnpm cf:setup --finish-rotation`,
  );
}

/** Takes the old key from the Worker, once nothing needs it. */
export async function finishRotation(c: KeyChange): Promise<void> {
  const keys = readKeys(c.path);
  if (keys === undefined) throw new SetupError(`${c.path} is missing: name the key file with --key-file.`);
  const sealed = await c.sealed();
  if (sealed.some((r) => r.kv !== keys.version))
    throw new SetupError(
      `Some credentials are not sealed with version ${keys.version} yet. Wait for the next runs (every ten minutes) and try again.`,
    );
  if (!(await opens({ current: keys.current }, sealed))) throw wrongFile(c.path);
  if ((await c.secrets()).includes('SAB_MASTER_KEY_PREVIOUS')) await c.removePrevious();
  if (keys.previous !== undefined) replaceKeys(c.path, { current: keys.current });
  c.out(`Done: the Worker holds version ${keys.version} only. Files with old keys were not deleted.`);
}
