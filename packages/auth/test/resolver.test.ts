// SPDX-License-Identifier: Apache-2.0
import type {
  AccessRow,
  CredentialRecord,
  GrantRecord,
  PersonalCredentialRecord,
  WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  type CredentialSecrets,
  generateMasterKey,
  loadKeyring,
  openCredential,
  openPersonal,
  ResolveError,
  resolveAccess,
  seal,
  sealCredential,
  sealPersonal,
} from '../src/index.ts';

const NOW = 1_800_000_000_000;
const keyring = await loadKeyring({ current: generateMasterKey(1) });
const ID = 'crd_AAAAAAAAAAAAAAAAAAAAAAAAAA';
const STORE = { storeId: 'sto_1', storeUrl: 'https://store.example.com' };
const SECRETS: CredentialSecrets = {
  kind: 'oauth',
  consumerKey: 'consumer-key-of-the-test',
  consumerSecret: 'consumer-secret-of-the-test',
  accessToken: 'access-token-of-the-test-0003',
  accessTokenSecret: 'token-secret-of-the-test',
};

async function credential(over: Partial<CredentialRecord> = {}): Promise<CredentialRecord> {
  const id = over.id ?? ID;
  return {
    id,
    storeId: 'sto_1',
    name: 'main',
    createdAt: 1,
    revision: 3,
    ...(await sealCredential(keyring, { id, ...STORE }, SECRETS)),
    ...over,
  };
}

const workspace = (over: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({
  id: 'wsp_1',
  slug: 'harbor-lane',
  name: 'Harbor Lane',
  storeId: 'sto_1',
  mode: 'shared',
  credentialId: ID,
  packs: ['catalog', 'orders', 'stock'],
  customerData: true,
  createdAt: 1,
  ...over,
});

const grant = (over: Partial<GrantRecord> = {}): GrantRecord => ({
  id: 'grt_1',
  workspaceId: 'wsp_1',
  userId: 'usr_1',
  packs: ['orders', 'catalog', 'diagnostics'],
  extensions: ['shipping-notes'],
  customerData: true,
  createdAt: 1,
  ...over,
});

interface Over {
  token?: Partial<AccessRow['token']>;
  user?: Partial<AccessRow['user']>;
  workspace?: Partial<WorkspaceRecord>;
  grant?: Partial<GrantRecord>;
  store?: Partial<AccessRow['store']>;
  credential?: Partial<CredentialRecord>;
  extensions?: AccessRow['extensions'];
}

const pinned = (extensionId: string, workspaceId = 'wsp_1') => ({
  workspaceId,
  extensionId,
  digest: `sha256:${'a'.repeat(64)}`,
  version: '1.0.0',
  updatedAt: 1,
});

async function row(o: Over = {}): Promise<AccessRow> {
  return {
    token: {
      id: 'tok_1',
      kind: 'device',
      userId: 'usr_1',
      workspaceId: 'wsp_1',
      name: 'laptop',
      hash: 'h',
      customerData: true,
      createdAt: 1,
      ...o.token,
    },
    user: {
      id: 'usr_1',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'member',
      createdAt: 1,
      ...o.user,
    },
    workspace: workspace(o.workspace),
    grant: grant(o.grant),
    store: { id: 'sto_1', name: 'harbor', url: 'https://store.example.com', createdAt: 1, ...o.store },
    credential: await credential(o.credential),
    extensions: o.extensions ?? [pinned('shipping-notes')],
  };
}

const failure = async (p: Promise<unknown>): Promise<ResolveError> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ResolveError);
  return e as ResolveError;
};

describe('resolveAccess', () => {
  it('builds the connection from what workspace and grant both allow', async () => {
    const got = await resolveAccess(await row(), keyring, NOW);
    expect(got).toMatchObject({ userId: 'usr_1', tokenId: 'tok_1', workspaceId: 'wsp_1' });
    expect(got.connection).toMatchObject({
      name: 'harbor-lane',
      key: `${ID}:3`,
      url: 'https://store.example.com',
      platform: 'self-managed',
      packs: ['catalog', 'orders'],
      extensions: ['shipping-notes'],
      customerData: true,
    });
    expect(got.connection.storeLimit).toBeUndefined();
    expect(got.connection.storeView).toBeUndefined();
    const c = got.connection.credential;
    expect(c?.kind === 'oauth' && c.accessTokenSecret.reveal()).toBe('token-secret-of-the-test');
    expect(`${JSON.stringify(got)}${String(c?.kind === 'oauth' && c.accessToken)}`).not.toContain(
      'invented-',
    );
  });

  it('carries the store view and the store limit', async () => {
    const got = await resolveAccess(
      await row({
        workspace: { storeView: 'fr' },
        grant: { storeLimit: { websites: ['base'], storeViews: [] } },
      }),
      keyring,
      NOW,
    );
    expect(got.connection.storeView).toBe('fr');
    expect(got.connection.storeLimit).toEqual({ websites: ['base'], storeViews: [] });
  });

  it.each([{ workspace: { customerData: false } }, { grant: { customerData: false } }] as Over[])(
    'shows customer data only when both allow it: %j',
    async (over) => {
      expect((await resolveAccess(await row(over), keyring, NOW)).connection.customerData).toBe(false);
    },
  );

  it('gives no pack the two do not share, no unknown one and no ungranted extension', async () => {
    const got = await resolveAccess(
      await row({
        workspace: { packs: ['orders', 'invented'] },
        grant: { packs: ['invented', 'stock'], extensions: [] },
      }),
      keyring,
      NOW,
    );
    expect(got.connection.packs).toEqual([]);
    expect(got.connection.extensions).toEqual([]);
  });

  it.each([
    ['token-not-live', { token: { revokedAt: 1 } }],
    ['token-not-live', { token: { expiresAt: NOW } }],
    ['token-not-live', { token: { kind: 'admin' } }],
    ['user-disabled', { user: { disabledAt: 2 } }],
    ['inconsistent', { token: { workspaceId: 'wsp_2' } }],
    ['inconsistent', { token: { userId: 'usr_2' } }],
    ['inconsistent', { grant: { userId: 'usr_2' } }],
    ['inconsistent', { grant: { workspaceId: 'wsp_2' } }],
    ['inconsistent', { workspace: { storeId: 'sto_2' } }],
    ['inconsistent', { workspace: { credentialId: 'crd_other' } }],
    ['inconsistent', { credential: { storeId: 'sto_2' } }],
    ['inconsistent', { extensions: [pinned('shipping-notes', 'wsp_2')] }],
    ['invalid-connection', { store: { url: 'http://store.example.com' } }],
    ['invalid-connection', { workspace: { slug: 'Not A Slug' } }],
    ['invalid-connection', { workspace: { storeView: 'a b' } }],
    ['invalid-connection', { grant: { storeLimit: { websites: [], storeViews: [] } } }],
    ['invalid-connection', { grant: { storeLimit: { websites: ['no code'], storeViews: [] } } }],
  ] satisfies [string, Over][])('refuses with %s: %j', async (code, over) => {
    expect((await failure(resolveAccess(await row(over), keyring, NOW))).code).toBe(code);
  });

  it('refuses a secret whose store address was changed under it', async () => {
    const e = await failure(
      resolveAccess(await row({ store: { url: 'https://elsewhere.example.com' } }), keyring, NOW),
    );
    expect(e.code).toBe('invalid-connection');
  });

  it('refuses a secret that does not open, without saying anything of it', async () => {
    for (const over of [
      { id: 'crd_moved' },
      { username: 'writer' },
      { authKind: 'bearer' as const },
      { sealed: await seal(keyring, 'invented-not-json', ID) },
      { sealed: await seal(keyring, '{"kind":"oauth","consumerKey":"invented-x"}', ID) },
    ]) {
      const c = await credential();
      const e = await failure(
        resolveAccess(
          {
            ...(await row()),
            credential: { ...c, ...over },
            workspace: workspace({ credentialId: over.id ?? ID }),
          },
          keyring,
          NOW,
        ),
      );
      expect(e.code).toBe('invalid-connection');
      expect(e.message).not.toContain('invented');
    }
  });
});

describe('resolveAccess and changes', () => {
  const on: Over = {
    workspace: { writes: true },
    grant: { writes: true },
    token: { writes: true },
    extensions: [{ ...pinned('shipping-notes'), writes: true }, pinned('reviews')],
  };
  const writes = async (over: Over, deployment?: { experimental: boolean }) =>
    (await resolveAccess(await row(over), keyring, NOW, deployment)).connection.writes;
  const host = { experimental: false };

  it('allows them only when the deployment, workspace, grant and token all do', async () => {
    expect(await writes(on, host)).toEqual({ extensions: ['shipping-notes'] });
    expect(await writes(on)).toBeUndefined();
    for (const over of [
      { workspace: { writes: false } },
      { grant: { writes: false } },
      { token: { writes: false } },
      // Absent is off.
      { token: {} },
    ])
      expect(await writes({ ...on, ...over }, host)).toBeUndefined();
  });

  it('needs two more switches for a store on the Cloud Service', async () => {
    const saas: Over = {
      ...on,
      store: { url: 'https://na1-sandbox.api.commerce.adobe.com/T3nant1d' },
      workspace: { writes: true, writesExperimental: true },
    };
    const open = async (over: Over, deployment: { experimental: boolean }) => {
      const got = await row(over);
      const { credential: _, ...rest } = got;
      const ws = { ...rest.workspace, mode: 'personal' as const };
      const { credentialId: __, ...personal } = ws;
      return (await resolveAccess({ ...rest, workspace: personal }, keyring, NOW, deployment)).connection;
    };
    const allowed = { experimental: true };
    const own = { ...saas, token: { writes: true, issuedBy: 'usr_1' } };
    expect((await open(own, allowed)).writes).toEqual({ experimental: true, extensions: ['shipping-notes'] });
    expect((await open(own, host)).writes).toBeUndefined();
    expect((await open({ ...own, workspace: { writes: true } }, allowed)).writes).toBeUndefined();
  });
});

describe('sealed credentials', () => {
  it('open only for the record, store, address, kind and user they were sealed for', async () => {
    const binding = { id: ID, ...STORE, username: 'reader' };
    const sealed = await sealCredential(keyring, binding, {
      kind: 'admin',
      password: 'password-of-the-test',
    });
    const record = { id: ID, storeId: 'sto_1', username: 'reader', ...sealed };
    await expect(openCredential(keyring, record, STORE.storeUrl)).resolves.toMatchObject({ kind: 'admin' });
    for (const [changed, url] of [
      [{ ...record, id: 'crd_other' }, STORE.storeUrl],
      [{ ...record, storeId: 'sto_2' }, STORE.storeUrl],
      [record, 'https://elsewhere.example.com'],
      [{ ...record, authKind: 'bearer' as const }, STORE.storeUrl],
      [{ ...record, username: 'writer' }, STORE.storeUrl],
      // No value can run into the next one.
      [{ ...record, storeId: 'sto_1","x' }, STORE.storeUrl],
    ] as const)
      await expect(openCredential(keyring, changed, url), url).rejects.toThrow(/could not be opened/);
  });

  it('round trips each kind, with a hint that shows four characters of a token at most', async () => {
    const oauth = await sealCredential(keyring, { id: ID, ...STORE }, SECRETS);
    expect(oauth).toMatchObject({ authKind: 'oauth', hint: '…0003' });
    const bearer = await sealCredential(
      keyring,
      { id: ID, ...STORE },
      { kind: 'bearer', token: `${'x'.repeat(12)}9876` },
    );
    expect(bearer.hint).toBe('…9876');
    const admin = await sealCredential(
      keyring,
      { id: ID, ...STORE, username: 'reader' },
      { kind: 'admin', password: 'password-of-the-test' },
    );
    expect(admin.hint).toBe('…');
    const got = await openCredential(
      keyring,
      { id: ID, storeId: 'sto_1', username: 'reader', ...admin },
      STORE.storeUrl,
    );
    expect(got.kind === 'admin' && got.password?.reveal()).toBe('password-of-the-test');
    expect(got.kind === 'admin' && got.username).toBe('reader');
    // Without the user name it was sealed for, it does not open at all.
    await expect(
      openCredential(keyring, { id: ID, storeId: 'sto_1', ...admin }, STORE.storeUrl),
    ).rejects.toThrow(/could not be opened/);
  });

  it('refuses extra, missing and empty values when sealing', async () => {
    for (const bad of [
      { kind: 'bearer', token: '' },
      { kind: 'bearer', token: 'x', extra: 'y' },
      { kind: 'oauth', consumerKey: 'a' },
      { kind: 'other', token: 'x' },
    ])
      await expect(sealCredential(keyring, { id: ID, ...STORE }, bad as never)).rejects.toThrow(
        /does not hold/,
      );
  });
});

describe('sealed store logins of people', () => {
  const OWNER = {
    id: 'pcr_00000000000000000000000001',
    workspaceId: 'wsp_1',
    userId: 'usr_1',
    storeId: 'sto_1',
    username: 'jane',
  };
  const URL_ = 'https://store.example.com';
  const TOKEN = 'invented-login-token-0042';
  const make = async (): Promise<PersonalCredentialRecord> => ({
    ...OWNER,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...(await sealPersonal(keyring, { ...OWNER, storeUrl: URL_ }, { kind: 'login', token: TOKEN })),
  });
  const ofPerson = async (
    over: Partial<PersonalCredentialRecord> = {},
    token: Partial<AccessRow['token']> = {},
  ) => {
    const { credential: _none, ...rest } = await row({
      workspace: { mode: 'personal' },
      token: { issuedBy: 'usr_1', ...token },
    });
    const { credentialId: _id, ...personalWorkspace } = rest.workspace;
    return { ...rest, workspace: personalWorkspace, personal: { ...(await make()), ...over } };
  };

  it('open only for the record, person, workspace, store, address, kind and user name', async () => {
    const r = await make();
    const opened = await openPersonal(keyring, r, URL_);
    expect(opened).toMatchObject({ kind: 'admin', username: 'jane' });
    for (const over of [
      { id: 'pcr_00000000000000000000000002' },
      { userId: 'usr_2' },
      { workspaceId: 'wsp_2' },
      { storeId: 'sto_2' },
      { username: 'john' },
      { authKind: 'bearer' as const },
    ])
      await expect(openPersonal(keyring, { ...r, ...over }, URL_)).rejects.toThrow();
    await expect(openPersonal(keyring, r, 'https://other.example.com')).rejects.toThrow();
  });

  it('are not credentials of the server, and the other way round', async () => {
    const r = await make();
    await expect(openCredential(keyring, { ...r, authKind: 'bearer' }, URL_)).rejects.toThrow();
  });

  it('sign in as the person of the token, and never with the login of another one', async () => {
    const got = await resolveAccess(await ofPerson(), keyring, NOW);
    expect(got.connection).toMatchObject({ personal: true, credential: { kind: 'admin', username: 'jane' } });
    await failure(resolveAccess(await ofPerson({ userId: 'usr_2' }), keyring, NOW));
    await failure(resolveAccess(await ofPerson({ workspaceId: 'wsp_2' }), keyring, NOW));
    await failure(resolveAccess(await ofPerson({}, { issuedBy: 'usr_9' }), keyring, NOW));
    const { personal: _p, ...without } = await ofPerson();
    const none = await resolveAccess(without, keyring, NOW);
    expect(none.connection.credential).toBeUndefined();
    expect(none.connection.personal).toBe(true);
  });
});

// The device of an approved app (ADR-0020): a device token row that names its client, made by the person.
describe('resolveAccess for the device of an app', () => {
  const device = { oauthClientId: 'ocl_1', issuedBy: 'usr_1', name: 'Example app' };

  it('resolves as any device, with no customer data when the box was not ticked', async () => {
    const got = await resolveAccess(await row({ token: { ...device, customerData: false } }), keyring, NOW);
    expect(got.tokenId).toBe('tok_1');
    expect(got.connection.customerData).toBe(false);
    expect(got.connection.packs).toEqual(['catalog', 'orders']);
  });

  it('acts as its person in a personal workspace', async () => {
    const { credential: _shared, ...rest } = await row({
      token: device,
      workspace: { mode: 'personal' },
    });
    const { credentialId: _id, ...personalWorkspace } = rest.workspace;
    const got = await resolveAccess({ ...rest, workspace: personalWorkspace }, keyring, NOW);
    expect(got.connection).toMatchObject({ personal: true, key: 'none:wsp_1:usr_1', customerData: true });
    expect(got.connection.credential).toBeUndefined();
  });
});
