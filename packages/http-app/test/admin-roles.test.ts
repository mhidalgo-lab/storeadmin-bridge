// SPDX-License-Identifier: Apache-2.0
// Who may do what: one row for each action, tried by a member, an admin and an owner (ADR-0016).
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { SECRETS } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

async function world() {
  t = await adminApp();
  const member = await t.signedIn('member');
  const otherOwner = await t.signedIn('owner');
  const otherAdmin = await t.signedIn('admin');
  const workspace = await t.addWorkspace('harbor');
  const shown = await t.addWorkspace('lake', { customerData: true });
  const digest = await t.addExtension(CLAIMS);
  const person = await t.addUser();
  const grant = await t.addGrant(workspace.id, person);
  const dataPerson = await t.addUser();
  await t.addGrant(shown.id, dataPerson, { customerData: true });
  const newcomer = await t.addUser();
  const ofOwner = await t.addGrant(workspace.id, otherOwner.userId);
  const ofAdmin = await t.addGrant(workspace.id, otherAdmin.userId);
  const ofSelf = await t.addGrant(workspace.id, t.admin.userId);
  const spareStore = await t.addStore('spare');
  const spareCredential = await t.addCredential(spareStore);
  return {
    member,
    otherOwner,
    otherAdmin,
    workspace,
    shown,
    digest,
    person,
    grant,
    dataPerson,
    newcomer,
    ofOwner,
    ofAdmin,
    ofSelf,
    spareStore,
    spareCredential,
  };
}

type World = Awaited<ReturnType<typeof world>>;
type Call = [method: string, path: string, body?: unknown];

const bearer = { authKind: 'bearer', token: SECRETS.kind === 'oauth' ? SECRETS.accessToken : '' };

/** `true`: an admin may too. `false`: only an owner. */
const ACTIONS: ReadonlyArray<readonly [name: string, admin: boolean, call: (w: World) => Call]> = [
  ['list users', true, () => ['GET', '/users']],
  ['list stores', true, () => ['GET', '/stores']],
  ['list credentials', true, () => ['GET', '/credentials']],
  ['list extensions', true, () => ['GET', '/extensions']],
  ['inspect an extension', true, (w) => ['GET', `/extensions/${w.digest}`]],
  ['read the audit', true, () => ['GET', '/audit']],
  ['add a member', true, () => ['POST', '/users', { name: 'Bo', email: 'bo@example.com' }]],
  ['add an admin', false, () => ['POST', '/users', { name: 'Bo', email: 'bo@example.com', role: 'admin' }]],
  ['add an owner', false, () => ['POST', '/users', { name: 'Bo', email: 'bo@example.com', role: 'owner' }]],
  ['rename a member', true, (w) => ['PATCH', `/users/${w.person}`, { name: 'Cy' }]],
  ['disable a member', true, (w) => ['PATCH', `/users/${w.person}`, { disabled: true }]],
  ['make a member an admin', false, (w) => ['PATCH', `/users/${w.person}`, { role: 'admin' }]],
  ['rename an owner', false, (w) => ['PATCH', `/users/${w.otherOwner.userId}`, { name: 'Cy' }]],
  ['disable an owner', false, (w) => ['PATCH', `/users/${w.otherOwner.userId}`, { disabled: true }]],
  ['demote an admin', false, (w) => ['PATCH', `/users/${w.otherAdmin.userId}`, { role: 'member' }]],
  ['erase a member', false, (w) => ['POST', `/users/${w.person}/erase`]],
  ['add a store', false, () => ['POST', '/stores', { name: 'new', url: 'https://new.example.com' }]],
  ['delete a store', false, () => ['DELETE', '/stores/:spare']],
  [
    'add a credential',
    false,
    (w) => ['POST', '/credentials', { storeId: w.spareStore, name: 'new', ...bearer }],
  ],
  ['replace a secret', false, (w) => ['PUT', `/credentials/${w.spareCredential}/secret`, SECRETS_BODY]],
  ['test a credential', false, (w) => ['POST', `/credentials/${w.spareCredential}/test`]],
  ['delete a credential', false, (w) => ['DELETE', `/credentials/${w.spareCredential}`]],
  [
    'add a workspace',
    false,
    (w) => ['POST', '/workspaces', { slug: 'pond', name: 'Pond', credentialId: w.spareCredential }],
  ],
  [
    'add a workspace with customer data',
    false,
    (w) => [
      'POST',
      '/workspaces',
      { slug: 'pond', name: 'Pond', credentialId: w.spareCredential, customerData: true },
    ],
  ],
  ['change packs', true, (w) => ['PATCH', `/workspaces/${w.workspace.id}`, { packs: ['catalog'] }]],
  [
    'switch customer data on',
    false,
    (w) => ['PATCH', `/workspaces/${w.workspace.id}`, { customerData: true }],
  ],
  ['switch customer data off', true, (w) => ['PATCH', `/workspaces/${w.shown.id}`, { customerData: false }]],
  ['delete a workspace', true, (w) => ['DELETE', `/workspaces/${w.shown.id}`]],
  ['install an extension', false, () => ['POST', '/extensions', { manifest: OTHER }]],
  ['uninstall an extension', false, (w) => ['DELETE', `/extensions/${w.digest}`]],
  [
    'enable an extension',
    true,
    (w) => [
      'PUT',
      `/workspaces/${w.workspace.id}/extensions/acme-warranty`,
      { digest: w.digest, expect: null },
    ],
  ],
  ['grant a member', true, (w) => ['POST', '/grants', { workspaceId: w.workspace.id, userId: w.newcomer }]],
  [
    'take a first grant of one’s own',
    true,
    (w) => ['POST', '/grants', { workspaceId: w.shown.id, userId: ':self' }],
  ],
  [
    'grant another owner',
    false,
    (w) => ['POST', '/grants', { workspaceId: w.shown.id, userId: w.otherOwner.userId }],
  ],
  [
    'grant customer data',
    false,
    (w) => ['POST', '/grants', { workspaceId: w.shown.id, userId: w.newcomer, customerData: true }],
  ],
  ['limit a member', true, (w) => ['PATCH', `/grants/${w.grant.id}`, { storeLimit: { websites: ['base'] } }]],
  [
    'widen a grant to customer data',
    false,
    (w) => ['PATCH', `/grants/${w.grant.id}`, { customerData: true }],
  ],
  ['change the grant of an owner', false, (w) => ['PATCH', `/grants/${w.ofOwner.id}`, { packs: [] }]],
  ['change the grant of an admin', false, (w) => ['PATCH', `/grants/${w.ofAdmin.id}`, { packs: [] }]],
  ['change one’s own grant', false, (w) => ['PATCH', `/grants/${w.ofSelf.id}`, { storeLimit: null }]],
  ['delete one’s own grant', false, (w) => ['DELETE', `/grants/${w.ofSelf.id}`]],
  ['delete the grant of an owner', false, (w) => ['DELETE', `/grants/${w.ofOwner.id}`]],
  [
    'make a token for a member',
    true,
    (w) => ['POST', '/tokens', { userId: w.person, workspaceId: w.workspace.id, name: 'laptop' }],
  ],
  [
    'make a token that shows customer data for a member',
    false,
    (w) => ['POST', '/tokens', { userId: w.dataPerson, workspaceId: w.shown.id, name: 'laptop' }],
  ],
  [
    'make a token for an owner',
    false,
    (w) => ['POST', '/tokens', { userId: w.otherOwner.userId, workspaceId: w.workspace.id, name: 'x' }],
  ],
  [
    'make an admin token for an owner',
    false,
    (w) => ['POST', '/tokens', { kind: 'admin', userId: w.otherOwner.userId, name: 'x' }],
  ],
  [
    'make an admin token for another admin',
    false,
    (w) => ['POST', '/tokens', { kind: 'admin', userId: w.otherAdmin.userId, name: 'x' }],
  ],
  [
    'make an admin token of one’s own',
    true,
    () => ['POST', '/tokens', { kind: 'admin', userId: ':self', name: 'x' }],
  ],
  ['revoke the token of an owner', false, (w) => ['POST', `/tokens/${w.otherOwner.tokenId}/revoke`]],
  ['revoke the token of an admin', false, (w) => ['POST', `/tokens/${w.otherAdmin.tokenId}/revoke`]],
];

const SECRETS_BODY = (() => {
  if (SECRETS.kind !== 'oauth') throw new Error('oauth expected');
  const { kind: authKind, ...values } = SECRETS;
  return { authKind, ...values };
})();
const OTHER = CLAIMS.replace('id: acme-warranty', 'id: acme-other');

describe.each(ACTIONS)('%s', (_name, adminMay, call) => {
  it.each(['member', 'admin', 'owner'] as const)('as %s', async (role) => {
    const w = await world();
    const who = role === 'member' ? w.member : role === 'admin' ? t.admin : t.owner;
    let [method, path, body] = call(w);
    path = path.replace(':spare', await t.addStore('unused'));
    if (body !== undefined) body = JSON.parse(JSON.stringify(body).replace(':self', who.userId));
    const before = (await t.audit()).length;
    const res = await t.api(who, method, path, body);
    const rows = (await t.audit()).slice(0, -before || undefined);
    if (role === 'member') return expect(res.status).toBe(401);
    const allowed = role === 'owner' || adminMay;
    // An owner changes their own grant and takes one: the fixtures give the owner none, so both are fine.
    if (!allowed) expect(res.status, res.text).toBe(403);
    else expect(res.status, res.text).toBeLessThan(300);
    // Every change leaves its row, refused ones too.
    if (method !== 'GET')
      expect(rows.filter((r) => r.kind === 'admin')).toMatchObject([
        { outcome: allowed ? 'ok' : 'refused', userId: who.userId },
      ]);
  });
});
