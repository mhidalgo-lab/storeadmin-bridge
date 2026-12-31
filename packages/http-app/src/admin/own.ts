// SPDX-License-Identifier: Apache-2.0
// What everybody may do about themselves, in the panel only: their workspaces, devices, browsers and store logins. The
// person is always the one who is signed in; no route takes another one.
import { cimdHost, type PersonalSecrets, sealPersonal } from '@storeadmin-bridge/auth';
import {
  type Connection,
  type Credential,
  normaliseStoreUrl,
  platformOf,
  SabError,
  Secret,
  tokenExpiry,
} from '@storeadmin-bridge/core';
import {
  type CredentialValidation,
  newId,
  type PersonalCredentialRecord,
  type StoreRecord,
  type WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import type { z } from 'zod';
import { storeProblems } from '../boot.ts';
import { retryAfterSeconds } from '../http.ts';
import { adobeSignIn, beginAdobe, finishAdobe, isAdobe } from './adobe-id.ts';
import { ApiError, invalid, notFound } from './errors.ts';
import { listBody, pageRequest, type Req, type Route, tokenView } from './frame.ts';
import { tryCredential } from './probe.ts';
import { AdobeCode, OwnTokenCreate, PageQuery, PersonalLogin } from './schemas.ts';
import { createToken } from './tokens.ts';

/** A store locks an account after a few wrong passwords, and this server must not help to guess them. */
export const LOGIN_TRIES = 5;
export const LOGIN_TRIES_WINDOW_MS = 15 * 60_000;
/** Making and revoking tokens in a loop would fill the database. */
export const TOKENS_PER_HOUR = 30;

const mine = (q: Req) => q.actor.user.id;

/** A workspace this person has a grant on; any other answers as one that does not exist. */
async function granted(q: Req, id: string): Promise<WorkspaceRecord> {
  const { grants, workspaces } = q.deps.storage;
  const grant = (await grants.list({ workspaceId: id, userId: mine(q), limit: 1 })).items[0];
  const workspace = grant === undefined ? undefined : await workspaces.get(id);
  if (workspace === undefined) throw notFound('workspace');
  q.note({ workspaceId: workspace.id });
  return workspace;
}

async function personal(q: Req): Promise<WorkspaceRecord> {
  const workspace = await granted(q, q.id('workspace'));
  if (workspace.mode !== 'personal')
    throw invalid('workspace', 'everybody uses the same login here, so there is none of your own');
  return workspace;
}

/**
 * The workspaces of these ids, from one list and then one read for each that was not in it, at most `reads` times: a
 * page names its rows without a request for each of them.
 */
async function workspacesById(
  q: Req,
  ids: readonly string[],
  reads: number,
): Promise<ReadonlyMap<string, WorkspaceRecord>> {
  if (ids.length === 0) return new Map();
  const { workspaces } = q.deps.storage;
  const found = new Map((await workspaces.list({ limit: 100 })).items.map((w) => [w.id, w]));
  const missing = [...new Set(ids)].filter((id) => !found.has(id)).slice(0, reads);
  for (const w of await Promise.all(missing.map((id) => workspaces.get(id))))
    if (w !== undefined) found.set(w.id, w);
  return found;
}

/** Who the apps of these devices are, by the id of their record. */
async function appsById(q: Req, ids: readonly string[]): Promise<ReadonlyMap<string, object>> {
  if (ids.length === 0) return new Map();
  const found = await q.deps.storage.oauth.clients.byIds([...new Set(ids)]);
  return new Map(
    found.map((c) => {
      const host = c.kind === 'cimd' ? cimdHost(c.clientId) : undefined;
      return [
        c.id,
        {
          kind: c.kind,
          ...(c.name === undefined ? {} : { name: c.name }),
          ...(host === undefined ? {} : { verifiedHost: host }),
        },
      ];
    }),
  );
}

const loginView = (c: PersonalCredentialRecord): object => ({
  id: c.id,
  authKind: c.authKind,
  ...(c.username === undefined ? {} : { username: c.username }),
  hint: c.hint,
  ...(c.validation === undefined ? {} : { validation: c.validation }),
  ...(c.expiresAt === undefined ? {} : { expiresAt: c.expiresAt }),
  updatedAt: c.updatedAt,
});

async function within(q: Req, key: string, max: number, windowMs: number, message: string): Promise<void> {
  const hit = await q.deps.storage.limits.hit(key, max, windowMs, q.now);
  if (hit.allowed) return;
  const wait = retryAfterSeconds(hit.resetAt, q.now);
  throw new ApiError(429, 'SAB_RATE_LIMITED', message, {
    hint: `Wait ${Math.ceil(wait / 60)} min and try again.`,
    retryAfterSeconds: wait,
  });
}

const refused = (code: string, message: string, hint: string): ApiError =>
  new ApiError(422, code, message, { hint });

/** Trades user name, password and code for a token. They are sent once, and nothing of them is kept. */
async function signIn(
  q: Req,
  store: StoreRecord,
  given: Extract<z.output<typeof PersonalLogin>, { authKind: 'login' }>,
): Promise<Secret> {
  const url = normaliseStoreUrl(store.url);
  const [problem] = await storeProblems(q.deps, store.url);
  if (problem !== undefined || 'problem' in url)
    throw invalid('workspace', problem ?? 'the store address is not valid');
  // Databases compare names without case or accents, so every spelling of one shares its tries.
  const plain = given.username.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const name = new TextEncoder().encode(plain);
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', name))];
  const user = digest.map((b) => b.toString(16).padStart(2, '0')).join('');
  await within(
    q,
    `pl:n:${store.id}:${user}`,
    LOGIN_TRIES,
    LOGIN_TRIES_WINDOW_MS,
    'This user name was tried too often.',
  );
  const connection: Connection = {
    name: 'personal-login',
    url: url.url,
    platform: platformOf(url.url),
    customerData: false,
  };
  const result = await q.services.access
    .signIn(connection, {
      username: given.username,
      password: new Secret(given.password),
      ...(given.code === undefined ? {} : { code: given.code }),
    })
    .catch((e: unknown): never => {
      // The store is down, blocked or not a store: for the person to read, not a fault of this server.
      if (e instanceof SabError) throw refused(e.code, e.message, e.hint ?? 'Try again later.');
      throw e;
    });
  switch (result.kind) {
    case 'token':
      return result.token;
    case 'code-needed':
      throw result.providers.includes('google')
        ? refused(
            'SAB_SIGN_IN_REQUIRED',
            'The store asks for a one-time code.',
            'Enter the password again together with the code of Google Authenticator.',
          )
        : refused(
            'SAB_NOT_SUPPORTED',
            'This user has another second factor than Google Authenticator, the only one supported.',
            'Set up Google Authenticator in the store admin, or use an integration.',
          );
    case 'refused':
      throw refused(
        'SAB_UPSTREAM_AUTH',
        given.code === undefined
          ? 'The store refused the user name or password.'
          : 'The store refused the user name, the password or the code.',
        'Check them before the next try: a few wrong ones lock the account in the store.',
      );
    case 'not-ready':
      throw refused(
        'SAB_UPSTREAM_AUTH',
        'The store did not let this user sign in.',
        'If the store uses two-factor sign-in, open its admin once and set it up.',
      );
  }
}

/** The values as what is sealed, after the store has accepted them. */
async function accepted(
  q: Req,
  store: StoreRecord,
  given: z.output<typeof PersonalLogin>,
): Promise<Accepted> {
  if (given.authKind === 'login') {
    const token = (await signIn(q, store, given)).reveal();
    const seconds = tokenExpiry(token);
    return {
      secrets: { kind: 'login', token },
      username: given.username,
      validation: { checkedAt: q.deps.clock.now(), status: 'ok' },
      ...(seconds === undefined ? {} : { expiresAt: Math.floor(seconds * 1000) }),
    };
  }
  const { authKind: kind, ...values } = given;
  const credential = {
    kind,
    ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, new Secret(v)])),
  } as Credential;
  const secrets = { kind, ...values } as PersonalSecrets;
  return { secrets, validation: await tryCredential(q, store, credential) };
}

interface Accepted {
  readonly secrets: PersonalSecrets;
  readonly validation: CredentialValidation;
  readonly username?: string;
  readonly expiresAt?: number;
}

const byForm = async (q: Req): Promise<(store: StoreRecord) => Promise<Accepted>> => {
  const given = await q.body(PersonalLogin);
  return (store) => {
    if (isAdobe(store)) throw invalid('authKind', 'this store takes an Adobe ID: sign in at Adobe');
    return accepted(q, store, given);
  };
};

const byAdobe = async (q: Req): Promise<(store: StoreRecord) => Promise<Accepted>> => {
  const given = await q.body(AdobeCode);
  return (store) => finishAdobe(q, store, given);
};

async function storeOf(q: Req, workspace: WorkspaceRecord): Promise<StoreRecord> {
  const store = await q.deps.storage.stores.get(workspace.storeId);
  if (store === undefined) throw notFound('store');
  return store;
}

async function setLogin(
  q: Req,
  read: (q: Req) => Promise<(store: StoreRecord) => Promise<Accepted>>,
): Promise<object> {
  const workspace = await personal(q);
  const accept = await read(q);
  const { storage, keyring, random } = q.deps;
  await within(
    q,
    `pl:u:${mine(q)}`,
    LOGIN_TRIES,
    LOGIN_TRIES_WINDOW_MS,
    'You tried to sign in to a store too often.',
  );
  const store = await storeOf(q, workspace);
  const current = await storage.personalCredentials.get(workspace.id, mine(q));
  const { secrets, ...about } = await accept(store);
  // The store may have taken a minute.
  await q.confirm();
  const id = current?.id ?? newId('pcr', (n) => random.bytes(n));
  q.note({ targetId: id });
  const owner = { id, workspaceId: workspace.id, userId: mine(q), storeId: store.id };
  const username = about.username === undefined ? {} : { username: about.username };
  const sealed = await sealPersonal(keyring, { ...owner, storeUrl: store.url, ...username }, secrets, random);
  const saved = await storage.personalCredentials.set(
    { ...owner, ...sealed, ...about },
    current === undefined ? null : { id: current.id, revision: current.revision },
    q.now,
    { audit: q.audit() },
  );
  return loginView(saved);
}

export function ownRoutes(route: Route): void {
  const own = { own: true } as const;

  // By grant, because that is what a person has.
  route('GET', '/own/workspaces', own, async (q) => {
    const { storage } = q.deps;
    const page = await storage.grants.list({ ...pageRequest(q.query(PageQuery)), userId: mine(q) });
    const byId = await workspacesById(
      q,
      page.items.map((g) => g.workspaceId),
      page.items.length,
    );
    const logins = [...byId.values()].some((w) => w.mode === 'personal')
      ? (await storage.personalCredentials.list({ userId: mine(q), limit: 100 })).items
      : [];
    const items = page.items.flatMap((grant) => {
      const workspace = byId.get(grant.workspaceId);
      if (workspace === undefined) return [];
      const login = logins.find((l) => l.workspaceId === workspace.id);
      return [
        {
          id: workspace.id,
          slug: workspace.slug,
          name: workspace.name,
          mode: workspace.mode,
          packs: workspace.packs.filter((p) => grant.packs.includes(p)),
          extensions: grant.extensions,
          customerData: workspace.customerData && grant.customerData,
          writes: q.deps.config.writes !== undefined && workspace.writes === true && grant.writes === true,
          ...(grant.storeLimit === undefined ? {} : { storeLimit: grant.storeLimit }),
          ...(login === undefined ? {} : { login: loginView(login) }),
        },
      ];
    });
    return { body: { items, ...(page.next === undefined ? {} : { next: page.next }) } };
  });

  // For the pages of one workspace. An unknown slug and a workspace without a grant answer alike.
  route('GET', '/own/workspaces/:slug', own, async (q) => {
    const { storage } = q.deps;
    const bySlug = await storage.workspaces.bySlug(q.param('slug'));
    if (bySlug === undefined) throw notFound('workspace');
    const { id, slug, name, mode, storeId } = await granted(q, bySlug.id);
    if (mode !== 'personal') return { body: { id, slug, name, mode } };
    const login = await storage.personalCredentials.get(id, mine(q));
    const store = await storage.stores.get(storeId);
    return {
      body: {
        id,
        slug,
        name,
        mode,
        ...(store === undefined ? {} : { storeName: store.name }),
        ...(store !== undefined && isAdobe(store) ? { adobe: await adobeSignIn(q, store) } : {}),
        ...(login === undefined ? {} : { login: loginView(login) }),
      },
    };
  });

  route('GET', '/own/tokens', own, async (q) => {
    const page = await q.deps.storage.tokens.list({
      ...pageRequest(q.query(PageQuery)),
      userId: mine(q),
      kind: 'device',
    });
    const byId = await workspacesById(
      q,
      page.items.flatMap((t) => t.workspaceId ?? []),
      8,
    );
    const apps = await appsById(
      q,
      page.items.flatMap((t) => t.oauthClientId ?? []),
    );
    return {
      body: listBody(page, (t) => {
        const workspaceName = byId.get(t.workspaceId ?? '')?.name;
        const app = apps.get(t.oauthClientId ?? '');
        return {
          ...tokenView(t),
          ...(workspaceName === undefined ? {} : { workspaceName }),
          ...(app === undefined ? {} : { app }),
        };
      }),
    };
  });

  route('POST', '/own/tokens', { ...own, action: 'token.create' }, async (q) => {
    const body = await q.body(OwnTokenCreate);
    await granted(q, body.workspaceId);
    await within(q, `ot:${mine(q)}`, TOKENS_PER_HOUR, 60 * 60_000, 'You made too many tokens this hour.');
    return { status: 201, body: await createToken(q, { ...body, kind: 'device', userId: mine(q) }) };
  });

  route('POST', '/own/tokens/:id/revoke', { ...own, action: 'token.revoke' }, async (q) => {
    const id = q.id('token');
    const token = await q.deps.storage.tokens.get(id);
    if (token?.userId !== mine(q)) throw notFound('token');
    q.note({
      targetId: id,
      ...(token.workspaceId === undefined ? {} : { workspaceId: token.workspaceId }),
    });
    await q.deps.storage.tokens.revoke(id, q.now, { audit: q.audit() });
    return {};
  });

  route('GET', '/own/sessions', own, async (q) => {
    const page = await q.deps.storage.sessions.listForUser(mine(q), pageRequest(q.query(PageQuery)));
    return {
      body: listBody(page, ({ id, provider, createdAt, lastSeenAt, expiresAt }) => ({
        id,
        provider,
        createdAt,
        lastSeenAt,
        expiresAt,
        current: id === q.actor.session?.id,
      })),
    };
  });

  route('POST', '/own/sessions/:id/end', { ...own, action: 'session.end' }, async (q) => {
    const id = q.id('session');
    q.note({ targetId: id });
    if (!(await q.deps.storage.sessions.delete(id, mine(q), { audit: q.audit() }))) throw notFound('session');
    return { body: { current: id === q.actor.session?.id } };
  });

  route(
    'PUT',
    '/own/workspaces/:id/login',
    { ...own, action: 'personal-credential.set', recent: true },
    async (q) => ({ body: await setLogin(q, byForm) }),
  );

  // Nothing changes yet, but it leads to a new login, so it asks for the same recent sign-in.
  route('GET', '/own/workspaces/:id/adobe', { ...own, recent: true }, async (q) => {
    const workspace = await personal(q);
    return { body: await beginAdobe(q, workspace, await storeOf(q, workspace)) };
  });

  // Not `recent`: only a start that was, leads here, and the way through Adobe can take minutes.
  route('PUT', '/own/workspaces/:id/adobe', { ...own, action: 'personal-credential.set' }, async (q) => ({
    body: await setLogin(q, byAdobe),
  }));

  route(
    'DELETE',
    '/own/workspaces/:id/login',
    { ...own, action: 'personal-credential.delete' },
    async (q) => {
      const workspace = await personal(q);
      const found = await q.deps.storage.personalCredentials.get(workspace.id, mine(q));
      if (found !== undefined) q.note({ targetId: found.id });
      if (
        found === undefined ||
        !(await q.deps.storage.personalCredentials.delete(found.id, { audit: q.audit() }))
      )
        throw notFound('store login');
      return {};
    },
  );
}
