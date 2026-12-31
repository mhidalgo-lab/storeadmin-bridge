// SPDX-License-Identifier: Apache-2.0
// The Adobe kinds (ADR-0022): what is sealed, what opens it, and the platform each fits. Every value is invented.
import { MAX_IMS_TOKEN_CHARS } from '@storeadmin-bridge/core';
import type {
  AccessRow,
  CredentialRecord,
  PersonalCredentialRecord,
  SealedSecret,
  Storage,
} from '@storeadmin-bridge/storage';
import { describe, expect, it } from 'vitest';
import {
  type CredentialSecrets,
  credentialAad,
  generateMasterKey,
  loadKeyring,
  openCredential,
  openImsApp,
  openPersonal,
  type PersonalSecrets,
  ResolveError,
  resolveAccess,
  rotateCredentials,
  seal,
  sealCredential,
  sealPersonal,
} from '../src/index.ts';

const NOW = 1_800_000_000_000;
const keyring = await loadKeyring({ current: generateMasterKey(1) });
const URL_ = 'https://na1.api.commerce.adobe.com/Tenant0001';
const ID = 'crd_AAAAAAAAAAAAAAAAAAAAAAAAAA';
const BINDING = { id: ID, storeId: 'sto_1', storeUrl: URL_ };
const CLIENT_ID = 'invented-client-id-0042';
const ORG = 'ABCDEF1234567890@AdobeOrg';
const APP = { clientId: CLIENT_ID, clientSecret: 'invented-client-secret', orgId: ORG };
const TOKEN = `invented.${'t'.repeat(MAX_IMS_TOKEN_CHARS - 9)}`;
const LOGIN: PersonalSecrets = { kind: 'ims-login', clientId: CLIENT_ID, orgId: ORG, token: TOKEN };
const OWNER = {
  id: 'pcr_00000000000000000000000001',
  workspaceId: 'wsp_1',
  userId: 'usr_1',
  storeId: 'sto_1',
};

const record = async (kind: 'ims' | 'ims-app'): Promise<CredentialRecord> => ({
  id: ID,
  storeId: 'sto_1',
  name: kind,
  revision: 1,
  createdAt: 1,
  ...(await sealCredential(keyring, BINDING, { kind, ...APP })),
});
const login = async (expiresAt?: number): Promise<PersonalCredentialRecord> => ({
  ...OWNER,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...(expiresAt === undefined ? {} : { expiresAt }),
  ...(await sealPersonal(keyring, { ...OWNER, storeUrl: URL_ }, LOGIN)),
});

describe('sealed Adobe credentials', () => {
  it('open as what a connection signs in with', async () => {
    const got = await openCredential(keyring, await record('ims'), URL_);
    expect(got).toMatchObject({ kind: 'ims', clientId: CLIENT_ID, orgId: ORG });
    expect(got.kind === 'ims' && got.clientSecret?.reveal()).toBe(APP.clientSecret);
  });

  it('keep the Adobe app for the sign-in of people, and give it to nothing else', async () => {
    const app = await record('ims-app');
    const got = await openImsApp(keyring, app, URL_);
    expect(got).toMatchObject({ clientId: CLIENT_ID, orgId: ORG });
    expect(got.clientSecret.reveal()).toBe(APP.clientSecret);
    expect(JSON.stringify(got)).not.toContain(APP.clientSecret);
    await expect(openCredential(keyring, app, URL_)).rejects.toThrow(/does not hold/);
    await expect(openImsApp(keyring, await record('ims'), URL_)).rejects.toThrow(/does not hold/);
    // Nor by renaming the kind of a row.
    const ims = await record('ims');
    await expect(openImsApp(keyring, { ...ims, authKind: 'ims-app' }, URL_)).rejects.toThrow(
      /could not be opened/,
    );
    await expect(openCredential(keyring, { ...app, authKind: 'ims' }, URL_)).rejects.toThrow(
      /could not be opened/,
    );
  });

  it('keep the token of an Adobe ID, long ones too, with its end in seconds', async () => {
    const got = await openPersonal(keyring, await login(NOW + 1_500), URL_);
    expect(got).toMatchObject({ kind: 'ims', clientId: CLIENT_ID, orgId: ORG, until: NOW / 1000 + 1 });
    expect(got.kind === 'ims' && got.token?.reveal()).toBe(TOKEN);
    expect(got.kind === 'ims' && got.clientSecret).toBeUndefined();
    expect(await openPersonal(keyring, await login(), URL_)).not.toHaveProperty('until');
  });

  it('show the end of the client id and nothing else', async () => {
    for (const r of [await record('ims'), await record('ims-app'), await login()])
      expect(r.hint).toBe('…0042');
  });

  it('refuse values that are missing, too long or unfit for a header', async () => {
    const server = (over: object) =>
      sealCredential(keyring, BINDING, { kind: 'ims', ...APP, ...over } as CredentialSecrets);
    for (const over of [
      { clientId: 'short' },
      { clientId: 'with a space in it' },
      { orgId: 'ABCDEF1234567890' },
      { orgId: `${ORG}\r\nx: y` },
      { clientSecret: '' },
      { clientSecret: 'x'.repeat(4_097) },
      { clientSecret: undefined },
      { token: 'extra' },
    ])
      await expect(server(over), JSON.stringify(over)).rejects.toThrow(/does not hold/);
    const person = (over: object) =>
      sealPersonal(keyring, { ...OWNER, storeUrl: URL_ }, { ...LOGIN, ...over } as PersonalSecrets);
    for (const over of [{ token: `${TOKEN}x` }, { orgId: 'no' }, { clientSecret: 'extra' }])
      await expect(person(over)).rejects.toThrow(/does not hold/);
    // The same checks when a stored one is opened.
    const sealed = await seal(
      keyring,
      JSON.stringify({ kind: 'ims', ...APP, orgId: 'invented-bad' }),
      credentialAad({ ...BINDING, authKind: 'ims' }),
    );
    const bad = openCredential(keyring, { ...(await record('ims')), sealed }, URL_);
    await expect(bad).rejects.toThrow(/does not hold/);
    await expect(bad).rejects.not.toThrow(/invented/);
  });

  it('do not open in a row they were not sealed for', async () => {
    const app = await record('ims-app');
    for (const over of [{ id: 'crd_other' }, { storeId: 'sto_2' }])
      await expect(openImsApp(keyring, { ...app, ...over }, URL_)).rejects.toThrow(/could not be opened/);
    await expect(openImsApp(keyring, app, `${URL_}x`)).rejects.toThrow(/could not be opened/);
    const mine = await login();
    for (const over of [
      { userId: 'usr_2' },
      { workspaceId: 'wsp_2' },
      { id: 'pcr_00000000000000000000000002' },
      { authKind: 'bearer' as const },
    ])
      await expect(openPersonal(keyring, { ...mine, ...over }, URL_)).rejects.toThrow(/could not be opened/);
  });

  it('are wrapped again with a new master key like any other', async () => {
    const [k1, k2] = [generateMasterKey(1), generateMasterKey(2)];
    const old = await loadKeyring({ current: k1 });
    const shared = await Promise.all(
      (['ims', 'ims-app'] as const).map(async (kind, i) => ({
        id: `crd_${i}`,
        storeId: 'sto_1',
        ...(await sealCredential(old, { ...BINDING, id: `crd_${i}` }, { kind, ...APP })),
      })),
    );
    const personal = [{ ...OWNER, ...(await sealPersonal(old, { ...OWNER, storeUrl: URL_ }, LOGIN)) }];
    const table = (rows: { id: string; sealed: SealedSecret }[]) => ({
      listNotWrappedWith: async (kv: number) => ({ items: rows.filter((r) => r.sealed.kv !== kv) }),
      rewrap: async (id: string, sealed: SealedSecret) => {
        (rows.find((r) => r.id === id) as { sealed: SealedSecret }).sealed = sealed;
        return true;
      },
    });
    const storage = {
      credentials: table(shared),
      personalCredentials: table(personal),
      stores: { get: async () => ({ id: 'sto_1', url: URL_ }) },
    } as unknown as Pick<Storage, 'credentials' | 'personalCredentials' | 'stores'>;
    const got = await rotateCredentials(storage, await loadKeyring({ current: k2, previous: k1 }));
    expect(got).toEqual({ rewrapped: 3, failed: [] });
    const next = await loadKeyring({ current: k2 });
    const [server, app] = shared as unknown as CredentialRecord[];
    await expect(openCredential(next, server as CredentialRecord, URL_)).resolves.toMatchObject({
      kind: 'ims',
    });
    await expect(openImsApp(next, app as CredentialRecord, URL_)).resolves.toMatchObject({ orgId: ORG });
    await expect(
      openPersonal(next, personal[0] as unknown as PersonalCredentialRecord, URL_),
    ).resolves.toMatchObject({ kind: 'ims' });
  });
});

describe('resolveAccess and the platform of a store', () => {
  const base = (url: string): AccessRow => ({
    token: {
      id: 'tok_1',
      kind: 'device',
      userId: 'usr_1',
      workspaceId: 'wsp_1',
      name: 'laptop',
      hash: 'h',
      issuedBy: 'usr_1',
      customerData: false,
      createdAt: 1,
    },
    user: { id: 'usr_1', name: 'Ada', email: 'ada@example.com', role: 'member', createdAt: 1 },
    workspace: {
      id: 'wsp_1',
      slug: 'harbor',
      name: 'Harbor',
      storeId: 'sto_1',
      mode: 'shared',
      credentialId: ID,
      packs: ['catalog'],
      customerData: false,
      createdAt: 1,
    },
    grant: {
      id: 'grt_1',
      workspaceId: 'wsp_1',
      userId: 'usr_1',
      packs: ['catalog'],
      extensions: [],
      customerData: false,
      createdAt: 1,
    },
    store: { id: 'sto_1', name: 'harbor', url, createdAt: 1 },
    extensions: [],
  });
  const shared = async (url: string, secrets: CredentialSecrets): Promise<AccessRow> => ({
    ...base(url),
    credential: {
      id: ID,
      storeId: 'sto_1',
      name: 'main',
      revision: 1,
      createdAt: 1,
      ...(await sealCredential(keyring, { ...BINDING, storeUrl: url }, secrets)),
    },
  });
  const refused = async (row: AccessRow): Promise<string> => {
    const e = await resolveAccess(row, keyring, NOW).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ResolveError);
    expect((e as ResolveError).code).toBe('invalid-connection');
    return (e as ResolveError).message;
  };
  const BEARER: CredentialSecrets = { kind: 'bearer', token: 'invented-bearer-token' };
  const OWN = 'https://store.example.com';

  it('takes the platform from the address', async () => {
    const got = await resolveAccess(await shared(URL_, { kind: 'ims', ...APP }), keyring, NOW);
    expect(got.connection).toMatchObject({ platform: 'saas', url: URL_, credential: { kind: 'ims' } });
  });

  it('refuses a kind that does not fit it', async () => {
    expect(await refused(await shared(URL_, BEARER))).toContain('does not fit');
    expect(await refused(await shared(OWN, { kind: 'ims', ...APP }))).toContain('does not fit');
  });

  it('never signs in a shared workspace with the Adobe app', async () => {
    await refused(await shared(URL_, { kind: 'ims-app', ...APP }));
  });

  it('signs a person in with their Adobe ID, only on a Cloud Service store', async () => {
    const { credentialId: _id, ...workspace } = base(URL_).workspace;
    const mine: AccessRow = {
      ...base(URL_),
      workspace: { ...workspace, mode: 'personal' },
      personal: await login(NOW + 60_000),
    };
    const got = await resolveAccess(mine, keyring, NOW);
    expect(got.connection).toMatchObject({ platform: 'saas', personal: true, credential: { kind: 'ims' } });
    const elsewhere = {
      ...OWNER,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      ...(await sealPersonal(keyring, { ...OWNER, storeUrl: OWN }, LOGIN)),
    };
    expect(await refused({ ...mine, store: base(OWN).store, personal: elsewhere })).toContain('does not fit');
  });
});
