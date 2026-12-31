// SPDX-License-Identifier: Apache-2.0
// The panel around apps (ADR-0020): `/admin/apps`, and what a person sees of their own connections.
import { describe, expect, it } from 'vitest';
import { CLIENT_ID, connectApp, listTools, SLUG, scene } from './oauth-harness.ts';

const MINUTE = 60_000;

async function setup() {
  const s = await scene();
  const tokens = await connectApp(s);
  const client = await s.p.storage.oauth.clients.byClientId(CLIENT_ID);
  const owner = await s.p.signIn('owner');
  return { ...s, tokens, clientId: client?.id ?? '', owner };
}

describe('/admin/apps', () => {
  it('is for owners and admins', async () => {
    const s = await setup();
    for (const who of [s.owner, await s.p.signIn('admin')]) {
      const page = await who.get('/admin/apps');
      expect(page.status).toBe(200);
      expect(page.text).toContain('Harbor Notes');
      expect(page.text).toContain('client.example.test');
    }
    expect((await s.ada.get('/admin/apps')).status).toBe(403);
    expect((await s.p.client().get('/admin/apps')).status).toBe(303);
    for (const path of [`/admin/apps/${s.clientId}/disable`, '/admin/apps/settings'])
      expect((await s.ada.submit(path, { confirm: 'yes' })).status).toBe(403);
  });

  it('disables with a confirmation and ends the connections; enables again', async () => {
    const s = await setup();
    const path = `/admin/apps/${s.clientId}`;
    await s.owner.get('/admin/apps');
    expect((await s.owner.submit(`${path}/disable`, { confirm: 'yes' }, { csrf: 'nope' })).status).toBe(403);
    expect((await s.owner.submit(`${path}/disable`)).status).toBeGreaterThanOrEqual(400);
    expect((await s.owner.submit(`${path}/disable`, { confirm: 'yes' })).location).toBe(
      '/admin/apps?flash=app_disabled',
    );
    expect((await s.p.post(SLUG, s.tokens.access, listTools)).status).toBe(401);
    expect((await s.owner.submit(`${path}/enable`)).location).toBe('/admin/apps?flash=app_enabled');
  });

  it('needs a recent sign-in of an owner to change anything', async () => {
    const s = await setup();
    const old = await s.p.session(s.owner.user, { authenticatedAt: s.p.deps.clock.now() - 11 * MINUTE });
    await old.get('/admin/apps');
    await old.submit('/admin/apps/settings', { selfRegistrationWas: 'off', selfRegistration: 'on' });
    expect(await s.p.storage.settings.get('oauth.self-registration')).toBeUndefined();
    const admin = await s.p.signIn('admin');
    await admin.get('/admin/apps');
    const refused = await admin.submit('/admin/apps/settings', {
      selfRegistrationWas: 'off',
      selfRegistration: 'on',
    });
    expect(refused.status).toBe(403);
    await s.owner.get('/admin/apps');
    const done = await s.owner.submit('/admin/apps/settings', {
      selfRegistrationWas: 'off',
      selfRegistration: 'on',
    });
    expect(done.location).toBe('/admin/apps?flash=app_settings_saved');
    expect(await s.p.storage.settings.get('oauth.self-registration')).toBe('on');
  });
});

describe('a person and their connections', () => {
  it('shows the app next to the device, which the person can revoke', async () => {
    const s = await setup();
    const page = await s.ada.get('/account/devices');
    expect(page.text).toContain('Harbor Notes');
    expect(page.text).toContain('client.example.test');
    const devices = (await s.p.storage.tokens.list({ limit: 50 })).items.filter((t) => t.oauthClientId);
    const path = `/account/devices/${devices[0]?.id}/revoke`;
    expect(page.text).toContain(path);
    expect((await s.ada.submit(path, { confirm: 'yes' })).status).toBe(303);
    expect((await s.p.post(SLUG, s.tokens.access, listTools)).status).toBe(401);
  });

  it('points at signing in on the connect page only while served', async () => {
    const list = { enabled: true, clientHosts: [] };
    const s = await scene({ config: { oauth: list } });
    const on = (await s.ada.get(`/account/workspaces/${SLUG}`)).text;
    list.enabled = false;
    const off = (await s.ada.get(`/account/workspaces/${SLUG}`)).text;
    expect(on).not.toBe(off);
    expect(on.length).toBeGreaterThan(off.length);
  });
});
