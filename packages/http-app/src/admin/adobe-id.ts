// SPDX-License-Identifier: Apache-2.0
// The store login of a person on Adobe Commerce as a Cloud Service: they sign in at Adobe, with the Adobe app that an
// owner added to the store (ADR-0022). In the panel only, and only for the person who is signed in.
import { openImsApp, type PersonalSecrets } from '@storeadmin-bridge/auth';
import { type Credential, platformOf, SabError } from '@storeadmin-bridge/core';
import type {
  CredentialRecord,
  CredentialValidation,
  StoreRecord,
  WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import { storeProblems } from '../boot.ts';
import { ApiError, invalid } from './errors.ts';
import type { Req } from './frame.ts';
import { tryCredential } from './probe.ts';

export const ADOBE_CALLBACK = '/account/adobe/callback';

/** Whether people of a personal workspace sign in at Adobe, and what is missing for it. */
export type AdobeSignIn = 'ready' | 'no-app' | 'no-https';

export const isAdobe = (store: StoreRecord): boolean => platformOf(store.url) === 'saas';
export const appKey = (app: CredentialRecord): string => `${app.id}:${app.revision}`;

/** The Adobe app of a store. There is at most one. */
export async function adobeApp(q: Req, storeId: string): Promise<CredentialRecord | undefined> {
  let after: string | undefined;
  do {
    const page = await q.deps.storage.credentials.list({
      storeId,
      limit: 100,
      ...(after === undefined ? {} : { after }),
    });
    const found = page.items.find((c) => c.authKind === 'ims-app');
    if (found !== undefined) return found;
    after = page.next;
  } while (after !== undefined);
  return undefined;
}

export async function adobeSignIn(q: Req, store: StoreRecord): Promise<AdobeSignIn> {
  if (!q.deps.config.publicUrl.startsWith('https:')) return 'no-https';
  return (await adobeApp(q, store.id)) === undefined ? 'no-app' : 'ready';
}

async function openApp(q: Req, store: StoreRecord) {
  if (!isAdobe(store)) throw invalid('workspace', 'its store does not take an Adobe ID');
  if (!q.deps.config.publicUrl.startsWith('https:'))
    throw new ApiError(422, 'SAB_NOT_SUPPORTED', 'Adobe only sends people back to an https address.', {
      hint: 'Tell the administrator: this server needs an https address in SAB_PUBLIC_URL.',
    });
  const record = await adobeApp(q, store.id);
  if (record === undefined)
    throw new ApiError(422, 'SAB_CONFIG_MISSING', 'This store has no Adobe app to sign in with.', {
      hint: 'Ask an owner of this server to add one under Credentials.',
    });
  try {
    return { record, app: await openImsApp(q.deps.keyring, record, store.url) };
  } catch {
    throw new ApiError(500, 'SAB_INTERNAL', 'The Adobe app of this store could not be opened.', {
      hint: 'Tell the administrator to enter its secret again.',
    });
  }
}

/** What the way to Adobe needs. The secret stays here. */
export async function beginAdobe(
  q: Req,
  workspace: WorkspaceRecord,
  store: StoreRecord,
): Promise<{ workspaceId: string; clientId: string; app: string }> {
  const { record, app } = await openApp(q, store);
  return { workspaceId: workspace.id, clientId: app.clientId, app: appKey(record) };
}

/** Trades the code for a token, once, and tries it on the store before anything is kept. */
export async function finishAdobe(
  q: Req,
  store: StoreRecord,
  given: { readonly code: string; readonly app: string },
): Promise<{ secrets: PersonalSecrets; validation: CredentialValidation; expiresAt: number }> {
  const [problem] = await storeProblems(q.deps, store.url);
  if (problem !== undefined) throw invalid('workspace', problem);
  const { record, app } = await openApp(q, store);
  const stillThere = (now: CredentialRecord | undefined): void => {
    if (now === undefined || appKey(now) !== given.app)
      throw new ApiError(409, 'SAB_CONFLICT', 'The Adobe app of this store changed meanwhile.', {
        hint: 'Sign in at Adobe again.',
      });
  };
  stillThere(record);
  const result = await q.services.access.exchangeAdobeCode(app, given.code).catch((e: unknown): never => {
    // Adobe is down: for the person to read, not a fault of this server.
    if (e instanceof SabError)
      throw new ApiError(422, e.code, e.message, { hint: e.hint ?? 'Try again later.' });
    throw e;
  });
  if (result.kind !== 'token' || result.until === undefined)
    throw new ApiError(422, 'SAB_UPSTREAM_AUTH', 'Adobe did not accept this sign-in.', {
      hint: 'Try once more. If it happens again, an owner of this server must check the Adobe app of the store.',
    });
  const { clientId, orgId } = app;
  const credential: Credential = { kind: 'ims', clientId, orgId, token: result.token, until: result.until };
  const validation = await tryCredential(q, store, credential);
  // Adobe and the store may have taken a while, and an owner may have taken the app away.
  stillThere(await adobeApp(q, store.id));
  return {
    validation,
    secrets: { kind: 'ims-login', clientId, orgId, token: result.token.reveal() },
    expiresAt: result.until * 1000,
  };
}
