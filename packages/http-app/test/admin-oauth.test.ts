// SPDX-License-Identifier: Apache-2.0
// The apps and the switch of self-registration in the admin API (ADR-0020).
import { describe, expect, it } from 'vitest';
import { adminApp } from './admin-harness.ts';
import { PUBLIC_URL } from './helpers.ts';
import { OAUTH, REDIRECT } from './oauth-harness.ts';

const IDENTITY = {
  SAB_OIDC_ISSUER: 'https://idp.example.com',
  SAB_OIDC_CLIENT_ID: 'id',
  SAB_OIDC_CLIENT_SECRET: 's',
};

async function setup() {
  const t = await adminApp({ identity: IDENTITY, config: { oauth: OAUTH, publicUrl: PUBLIC_URL } });
  const now = () => t.deps.clock.now();
  const client = await t.storage.oauth.clients.upsertCimd(
    {
      clientId: 'https://app.example.test/client.json',
      name: 'Harbor Notes',
      redirectUris: [REDIRECT],
      authMethod: 'none',
      fetchedAt: now(),
      staleAt: now() + 3_600_000,
    },
    now(),
  );
  await t.storage.oauth.clients.registerDcr(
    {
      clientId: 'dcr_harborharborharborharb',
      redirectUris: [REDIRECT],
      authMethod: 'client_secret_basic',
      secretHash: 'ab'.repeat(32),
    },
    now() + 1,
    { maxClients: 10 },
  );
  return { t, client };
}

describe('the apps', () => {
  it('lists them with the verified host and no secret hash, a page at a time', async () => {
    const { t, client } = await setup();
    const all = await t.api(t.admin, 'GET', '/oauth/clients');
    expect(all.status).toBe(200);
    const found = all.body.items.find((c: { id: string }) => c.id === client.id);
    expect(found).toMatchObject({
      name: 'Harbor Notes',
      kind: 'cimd',
      verifiedHost: 'app.example.test',
      liveDevices: 0,
    });
    expect(all.text).not.toContain('abababab');
    expect(all.text).not.toContain('secretHash');
    const first = await t.api(t.owner, 'GET', '/oauth/clients?limit=1');
    const rest = await t.api(t.owner, 'GET', `/oauth/clients?limit=1&after=${first.body.next}`);
    expect(rest.body.items[0].id).toBe(client.id);
    expect((await t.api(null, 'GET', '/oauth/clients')).status).toBe(401);
    const member = await t.signedIn('member');
    expect((await t.api(member, 'GET', '/oauth/clients')).status).toBeGreaterThanOrEqual(401);
  });

  it('only an owner disables and enables, with a row each time', async () => {
    const { t, client } = await setup();
    const path = `/oauth/clients/${client.id}`;
    expect((await t.api(t.admin, 'POST', `${path}/disable`)).status).toBe(403);
    expect((await t.api(t.owner, 'POST', `${path}/disable`)).body.disabledAt).toBeDefined();
    expect((await t.api(t.owner, 'POST', `${path}/disable`)).status).toBe(409);
    expect((await t.api(t.owner, 'POST', `${path}/enable`)).body.disabledAt).toBeUndefined();
    expect(
      (await t.api(t.owner, 'POST', '/oauth/clients/ocl_aaaaaaaaaaaaaaaaaaaaaaaaaa/disable')).status,
    ).toBe(404);
    const rows = (await t.audit()).filter((r) => r.action.startsWith('oauth.client.'));
    expect(rows.filter((r) => r.outcome === 'ok').map((r) => r.targetId)).toEqual([client.id, client.id]);
    expect(rows.some((r) => r.outcome === 'refused')).toBe(true);
  });

  it('only an owner switches self-registration', async () => {
    const { t } = await setup();
    const get = () => t.api(t.admin, 'GET', '/oauth/settings');
    expect((await get()).body).toEqual({ selfRegistration: false, served: true, clientHosts: [] });
    expect((await t.api(t.admin, 'PUT', '/oauth/settings', { selfRegistration: true })).status).toBe(403);
    expect((await t.api(t.owner, 'PUT', '/oauth/settings', { selfRegistration: 'yes' })).status).toBe(400);
    expect((await t.api(t.owner, 'PUT', '/oauth/settings', { selfRegistration: true, x: 1 })).status).toBe(
      400,
    );
    expect(
      (await t.api(t.owner, 'PUT', '/oauth/settings', { selfRegistration: true })).body.selfRegistration,
    ).toBe(true);
    expect((await get()).body.selfRegistration).toBe(true);
    expect(
      (await t.audit()).filter((r) => r.action === 'oauth.settings.set' && r.outcome === 'ok'),
    ).toHaveLength(1);
  });
});
