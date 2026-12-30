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
function refusal(error: SabError, kind: Credential['kind']): ApiError | undefined {
  const say = (code: string, message: string, hint: string) =>
    new CredentialRefused(422, code, message, { hint });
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
 * A refusal is a `CredentialRefused`. `key` names this secret for what the client remembers of a sign-in.
 */
export async function tryCredential(
  q: Req,
  store: StoreRecord,
  credential: Credential,
  key: string,
): Promise<CredentialValidation> {
  const { config, clock, random } = q.deps;
  // The policy, or what the host resolves to, may have changed since the address was saved.
  const [problem] = await storeProblems(q.deps, store.url);
  const url = normaliseStoreUrl(store.url);
  if (problem !== undefined || 'problem' in url)
    throw invalid('storeId', problem ?? 'the store address is not valid');
  const connection: Connection = {
    name: 'credential-check',
    key,
    url: url.url,
    platform: 'self-managed',
    credential,
    customerData: false,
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
    const session = q.services.access.storesFor(connection).session();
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
    const refused = refusal(error, credential.kind);
    if (refused !== undefined) throw refused;
    return found('unknown', error.code);
  }
}
