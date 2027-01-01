// SPDX-License-Identifier: Apache-2.0
// A credential is tried against its store before it is saved (ADR-0016), with the same client the tools use:
// `GET /V1/modules`, which every permission allows. A password is tried once: repeating a refused one locks the account.
import {
  type Connection,
  type Credential,
  createBudget,
  ErrorCode,
  isSabError,
  normaliseStoreUrl,
  platformOf,
  readCapped,
  type SabError,
} from '@storeadmin-bridge/core';
import type { CredentialValidation, StoreRecord } from '@storeadmin-bridge/storage';
import { storeProblems } from '../boot.ts';
import { LOOK } from '../workspaces.ts';
import { ApiError, invalid } from './errors.ts';
import type { Req } from './frame.ts';

const INTEGRATION_HINT =
  'Nothing was stored. A user whose store asks for a one-time code cannot be used: make an integration in the store admin and use its four values.';

/** The store did not take the credential. */
export class CredentialRefused extends ApiError {}

/** Why the store refused, or undefined when the failure says nothing about the credential. */
function refusal(error: SabError, credential: Credential): ApiError | undefined {
  const { kind } = credential;
  const say = (code: string, message: string, hint: string) =>
    new CredentialRefused(422, code, message, { hint });
  if (kind === 'ims' && (error.code === ErrorCode.SignInRequired || error.code === ErrorCode.UpstreamAuth)) {
    // Without a secret it is the new token of a person, who knows nothing of the Adobe app.
    if (credential.clientSecret === undefined)
      return say(
        ErrorCode.UpstreamAuth,
        'The store did not accept your Adobe account.',
        'Nothing was stored. Check which Adobe account you signed in with, and ask an administrator of the store whether it has access to this store.',
      );
    return say(
      ErrorCode.UpstreamAuth,
      'Adobe or the store did not accept this credential.',
      'Nothing was stored. Check the client id, the secret and the organization id, and that the project has the Commerce API and a product profile of this tenant.',
    );
  }
  if (error.code === ErrorCode.SignInRequired)
    return say(error.code, 'This user signs in with a one-time code.', INTEGRATION_HINT);
  // A status without a meaning of its own, such as a password of the whole website in front of the store.
  if (error.code !== ErrorCode.UpstreamAuth || error.details?.['status'] !== undefined) return undefined;
  return say(
    error.code,
    'The store did not accept this credential.',
    kind === 'admin'
      ? `Check the user name and the password. ${INTEGRATION_HINT}`
      : kind === 'bearer'
        ? 'Nothing was stored. Stores refuse integration tokens as bearer tokens by default: use the four OAuth values.'
        : 'Nothing was stored. Check that the integration is active and that its four values are right.',
  );
}

/**
 * What a try found: `ok`, or `unknown` when the store could not be reached or did not answer as a store does.
 * A refusal is a `CredentialRefused`.
 */
export async function tryCredential(
  q: Req,
  store: StoreRecord,
  credential: Credential,
  /** Of a stored credential, as its connections are keyed: a refusal then drops what they were answered (ADR-0025). */
  key?: string,
): Promise<CredentialValidation> {
  const { config, clock, random } = q.deps;
  // The policy, or what the host resolves to, may have changed since the address was saved.
  const [problem] = await storeProblems(q.deps, store.url);
  const url = normaliseStoreUrl(store.url);
  if (problem !== undefined || 'problem' in url)
    throw invalid('storeId', problem ?? 'the store address is not valid');
  const connection: Connection = {
    name: 'credential-check',
    url: url.url,
    platform: platformOf(url.url),
    credential,
    customerData: false,
    ...(key === undefined ? {} : { key }),
  };
  const found = (status: 'ok' | 'unknown', errorCode?: string): CredentialValidation => ({
    checkedAt: clock.now(),
    status,
    ...(errorCode === undefined ? {} : { errorCode }),
  });
  const ctx = {
    budget: createBudget(LOOK.callBudget),
    clock,
    random,
    limits: config.limits,
  };
  try {
    const session = q.services.access.probe(connection).session();
    const res = await session.get({ path: '/V1/modules' }, ctx);
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return found('unknown', ErrorCode.UpstreamError);
    }
    const body = new TextDecoder().decode(await readCapped(res, config.limits.maxResponseBytes));
    return Array.isArray(JSON.parse(body)) ? found('ok') : found('unknown', ErrorCode.UpstreamError);
  } catch (error) {
    // Anything that is not ours: an answer that is not JSON.
    if (!isSabError(error)) return found('unknown', ErrorCode.UpstreamError);
    const refused = refusal(error, credential);
    if (refused !== undefined) throw refused;
    return found('unknown', error.code);
  }
}
