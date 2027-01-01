// SPDX-License-Identifier: Apache-2.0
// One AccessRow (read in one round trip) becomes the connection a request uses (ADR-0016). Effective is what the
// workspace and the grant both allow. Anything inconsistent is refused here, never guessed at.
import {
  BUILT_IN_PACKS,
  CONNECTION_NAME_RE,
  type Connection,
  type Credential,
  fitsPlatform,
  normaliseAdminUrl,
  normaliseStoreUrl,
  type Platform,
  platformOf,
  STORE_VIEW_RE,
  type StoreLimit,
  type WriteSwitches,
} from '@storeadmin-bridge/core';
import type { AccessRow, StoreLimitRecord } from '@storeadmin-bridge/storage';
import type { Keyring } from './keyring.ts';
import { openCredential, openPersonal } from './secrets.ts';
import { isLive } from './tokens.ts';

export interface ResolvedAccess {
  readonly connection: Connection;
  readonly userId: string;
  readonly tokenId: string;
  readonly workspaceId: string;
}

export type ResolveErrorCode = 'token-not-live' | 'user-disabled' | 'inconsistent' | 'invalid-connection';

/** A row that cannot become a connection. Messages name our own fields and never carry a secret or a stored text. */
export class ResolveError extends Error {
  readonly code: ResolveErrorCode;
  constructor(code: ResolveErrorCode, message: string) {
    super(message);
    this.name = 'ResolveError';
    this.code = code;
  }
}

const invalid = (what: string): never => {
  throw new ResolveError('invalid-connection', `The workspace does not describe a connection: ${what}.`);
};

/** A limit that cannot be read as written must never become no limit. */
function storeLimit(record: StoreLimitRecord): StoreLimit {
  const codes = (list: unknown): readonly string[] => {
    if (!Array.isArray(list) || !list.every((c) => typeof c === 'string' && STORE_VIEW_RE.test(c)))
      return invalid('the store limit');
    return Object.freeze([...(list as string[])]);
  };
  const websites = codes(record.websites);
  const storeViews = codes(record.storeViews);
  if (websites.length + storeViews.length === 0) return invalid('the store limit');
  return Object.freeze({ websites, storeViews });
}

/** What limits, sign-ins and caches of the credential of this access are kept by. */
export function credentialKey({ credential, personal, user, workspace }: AccessRow): string {
  const used = credential ?? personal;
  return used === undefined ? `none:${workspace.id}:${user.id}` : `${used.id}:${used.revision}`;
}

/** What the deployment allows of changes (ADR-0023). Absent: none. */
export interface DeploymentWrites {
  /** Also to stores on the Cloud Service, where no change was ever checked. */
  readonly experimental: boolean;
}

/** What this connection may change, only when the deployment, the workspace, the grant and the token all allow it. */
function writeSwitches(
  row: AccessRow,
  platform: Platform,
  deployment: DeploymentWrites | undefined,
): WriteSwitches | undefined {
  const { workspace, grant, token, extensions } = row;
  if (deployment === undefined || workspace.writes !== true || grant.writes !== true || token.writes !== true)
    return undefined;
  const saas = platform === 'saas';
  if (saas && !(deployment.experimental && workspace.writesExperimental === true)) return undefined;
  return Object.freeze({
    ...(saas ? { experimental: true } : {}),
    extensions: Object.freeze(
      extensions
        .filter((e) => e.writes === true && grant.extensions.includes(e.extensionId))
        .map((e) => e.extensionId),
    ),
  });
}

export async function resolveAccess(
  row: AccessRow,
  keyring: Keyring,
  now: number,
  deployment?: DeploymentWrites,
): Promise<ResolvedAccess> {
  const { token, user, workspace, grant, store, credential, personal } = row;
  if (token.kind !== 'device' || !isLive(token, now))
    throw new ResolveError('token-not-live', 'The token is not live.');
  if (user.disabledAt !== undefined) throw new ResolveError('user-disabled', 'The user is disabled.');
  if (
    token.userId !== user.id ||
    token.workspaceId !== workspace.id ||
    grant.userId !== user.id ||
    grant.workspaceId !== workspace.id ||
    workspace.storeId !== store.id ||
    (workspace.mode === 'shared'
      ? credential === undefined ||
        personal !== undefined ||
        workspace.credentialId !== credential.id ||
        credential.storeId !== store.id
      : credential !== undefined || workspace.credentialId !== undefined) ||
    (personal !== undefined &&
      (personal.userId !== user.id ||
        personal.workspaceId !== workspace.id ||
        personal.storeId !== store.id)) ||
    row.extensions.some((e) => e.workspaceId !== workspace.id)
  )
    throw new ResolveError('inconsistent', 'The records of this access do not belong together.');
  if (!CONNECTION_NAME_RE.test(workspace.slug)) return invalid('the workspace name');
  const url = normaliseStoreUrl(store.url);
  if ('problem' in url) return invalid('the store address');
  if (workspace.storeView !== undefined && !STORE_VIEW_RE.test(workspace.storeView))
    return invalid('the store view');
  const limit = grant.storeLimit === undefined ? undefined : storeLimit(grant.storeLimit);
  // The token of a personal workspace acts as its person, so only one they made themselves is good.
  if (workspace.mode === 'personal' && token.issuedBy !== user.id)
    throw new ResolveError('inconsistent', 'The token of a personal workspace was made by somebody else.');
  let signIn: Credential | undefined;
  try {
    if (credential !== undefined) signIn = await openCredential(keyring, credential, store.url);
    else if (personal !== undefined) signIn = await openPersonal(keyring, personal, store.url);
  } catch {
    return invalid('the stored secret cannot be opened');
  }
  const platform = platformOf(url.url);
  if (signIn !== undefined && !fitsPlatform(signIn.kind, platform))
    return invalid('the kind of sign-in does not fit the store');
  const writes = writeSwitches(row, platform, deployment);
  const admin =
    workspace.storeAdminUrl === undefined ? undefined : normaliseAdminUrl(workspace.storeAdminUrl);
  const connection: Connection = Object.freeze({
    name: workspace.slug,
    // Changes with every new secret, so that nothing remembered of the old one is used.
    key: credentialKey(row),
    url: url.url,
    platform,
    ...(signIn === undefined ? {} : { credential: signIn }),
    ...(workspace.mode === 'personal' ? { personal: true } : {}),
    ...(workspace.storeView === undefined ? {} : { storeView: workspace.storeView }),
    // A row that holds something else than an address gives no links, and stops nobody from working.
    ...(admin !== undefined && 'url' in admin ? { storeAdminUrl: admin.url } : {}),
    packs: Object.freeze(
      BUILT_IN_PACKS.map((p) => p.id).filter((p) => workspace.packs.includes(p) && grant.packs.includes(p)),
    ),
    extensions: Object.freeze(
      row.extensions.map((e) => e.extensionId).filter((id) => grant.extensions.includes(id)),
    ),
    customerData:
      workspace.customerData === true && grant.customerData === true && token.customerData === true,
    ...(limit === undefined ? {} : { storeLimit: limit }),
    ...(writes === undefined ? {} : { writes }),
  });
  return { connection, userId: user.id, tokenId: token.id, workspaceId: workspace.id };
}
