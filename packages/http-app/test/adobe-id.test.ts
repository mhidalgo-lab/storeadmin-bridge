// SPDX-License-Identifier: Apache-2.0
// Adobe Commerce as a Cloud Service on the team server (ADR-0022): the shared credential, and people who sign in with
// their own Adobe ID. Against a store and a sign-in that answer as Adobe's documentation says.
import { openPersonal } from '@storeadmin-bridge/auth';
import { IMS_AUTHORIZE_URL, IMS_TOKEN_URL, STRUCTURE_TTL_MS } from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { APP, CLIENT, type FakeSaas, fakeSaas, SAAS_URL } from '../../core/test/harness/fake-saas.ts';
import { shopData, shopHandler } from '../../core/test/harness/shop.ts';
import { call } from './helpers.ts';
import { type Client, type Panel, panelApp } from './panel-harness.ts';

let p: Panel;
let adobe: FakeSaas;
/** What happens while Adobe answers. */
let meanwhile: (() => Promise<unknown>) | undefined;
afterEach(() => p.close());

const web = { kind: 'ims-app', clientId: APP.clientId, clientSecret: APP.secret, orgId: APP.orgId } as const;
const server = {
  kind: 'ims',
  clientId: CLIENT.clientId,
  clientSecret: CLIENT.secret,
  orgId: CLIENT.orgId,
} as const;
const LOGIN = '/account/workspaces/own/login';
const START = '/account/workspaces/own/adobe';
const CALLBACK = '/account/adobe/callback';
const CLICK = { 'sec-fetch-site': 'same-origin' };

async function setup(o: { app?: boolean; expiresIn?: number } = {}) {
  const shop = shopHandler(shopData());
  adobe = fakeSaas(
    (r) => (r.path.endsWith('/V1/modules') ? [200, ['Magento_Store', 'Magento_Sales']] : shop(r)),
    o.expiresIn === undefined ? {} : { expiresIn: o.expiresIn },
  );
  meanwhile = undefined;
  const fetch: typeof adobe.fetch = async (url, init) => {
    const res = await adobe.fetch(url, init);
    if (String(url) === IMS_TOKEN_URL) await meanwhile?.();
    return res;
  };
  p = await panelApp({ deps: { fetch } });
  const storeId = await p.addStore('cloud', SAAS_URL);
  const appId = o.app === false ? undefined : await p.addCredential(storeId, web);
  const workspace = await p.addWorkspace('own', { mode: 'personal', storeId });
  const join = async () => {
    const c = await p.session('member');
    await p.addGrant(workspace.id, c.user.id);
    return c;
  };
  const stored = (c: { user: { id: string } }) => p.storage.personalCredentials.get(workspace.id, c.user.id);
  return { storeId, appId, workspace, join, stored };
}

/** From the button to Adobe, which sends the person back with a code. */
async function toAdobe(c: Client, code: string) {
  const step = await c.get(START, CLICK);
  expect(step.status, step.text).toBe(303);
  const to = new URL(step.location ?? '');
  adobe.codes.add(code);
  return {
    to,
    back: `${CALLBACK}?${new URLSearchParams({ code, state: to.searchParams.get('state') ?? '' })}`,
  };
}

describe('signing in with an Adobe ID', () => {
  it('goes to Adobe and back, and the tools then act as this person', async () => {
    const s = await setup({ expiresIn: 3_600 });
    const ada = await s.join();
    expect((await ada.get(LOGIN)).text).toContain('Sign in with Adobe ID');
    const { to, back } = await toAdobe(ada, 'code-of-ada');
    expect(`${to.origin}${to.pathname}`).toBe(IMS_AUTHORIZE_URL);
    expect(to.searchParams.get('redirect_uri')).toBe(`${p.base}${CALLBACK}`);
    expect(to.href).not.toContain(APP.secret);

    const done = await ada.get(back, { 'sec-fetch-site': 'cross-site' });
    expect([done.status, done.location]).toEqual([303, `${LOGIN}?flash=login_saved`]);
    expect(ada.jar.has('__Host-sab_adobe')).toBe(false);
    const row = await s.stored(ada);
    if (row === undefined) throw new Error('not stored');
    expect(row).toMatchObject({ authKind: 'ims-login', validation: { status: 'ok' } });
    expect(row.expiresAt).toBe(Math.floor(p.deps.clock.now() / 1000) * 1000 + 3_600_000);
    const kept = await openPersonal(p.keyring, row, SAAS_URL);
    expect(kept).toMatchObject({ kind: 'ims', clientId: APP.clientId });
    expect(kept).not.toHaveProperty('clientSecret');
    const page = await ada.get(LOGIN);
    expect(page.text).toContain('Adobe ID');

    const { token } = await p.addToken(ada.user.id, s.workspace.id);
    const before = adobe.requests.length;
    const answer = await p.post('own', token, call('list_stores'));
    // Written past the API and not made by the person: not served, as in every personal workspace.
    expect(answer.status).toBe(503);
    expect(adobe.requests).toHaveLength(before);
    const made = await ada.submit('/account/workspaces/own/tokens', {
      workspaceId: s.workspace.id,
      name: 'laptop',
    });
    const mine = /sabd_[A-Za-z0-9_-]{43}/.exec(made.text)?.[0];
    const res = await p.post('own', mine, call('list_stores'));
    expect(await res.text()).toContain('default');
    const sent = adobe.requests.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    const bearer = kept.kind === 'ims' ? kept.token?.reveal() : '';
    for (const r of sent) expect(r.headers.get('authorization')).toBe(`Bearer ${bearer}`);

    // After its end the person is sent back here, and nothing is sent.
    p.advance(3_600_000);
    const count = adobe.requests.length;
    const ended = await (await p.post('own', mine, call('list_stores'))).text();
    expect(ended).toContain('SAB_SIGN_IN_REQUIRED');
    expect(ended).toContain(`${p.base}${LOGIN}`);
    expect(adobe.requests).toHaveLength(count);

    const seen = await p.seen();
    for (const secret of [APP.secret, 'code-of-ada', bearer as string]) expect(seen).not.toContain(secret);
    expect((await p.audit()).find((r) => r.action === 'personal-credential.set')).toMatchObject({
      outcome: 'ok',
      userId: ada.user.id,
      targetId: row.id,
    });
  });

  it('takes a way back once', async () => {
    const s = await setup();
    const ada = await s.join();
    const { back } = await toAdobe(ada, 'code-1');
    const cookie = ada.jar.get('__Host-sab_adobe') ?? '';
    expect((await ada.get(back)).status).toBe(303);
    expect((await ada.get(back)).status).toBe(400);
    // Nor when the cookie is kept, up to the end of the state.
    for (const wait of [0, 9 * 60_000]) {
      p.advance(wait);
      ada.jar.set('__Host-sab_adobe', cookie);
      expect((await ada.get(back)).status).toBe(400);
    }
    expect(adobe.signIns).toHaveLength(1);
  });

  it('takes no way back of another person, session or state', async () => {
    const s = await setup();
    const [ada, ben] = [await s.join(), await s.join()];
    const { back } = await toAdobe(ada, 'code-of-ada');
    // Ben follows the link of Ada, alone and even with her cookie.
    expect((await ben.get(back)).status).toBe(400);
    ben.jar.set('__Host-sab_adobe', ada.jar.get('__Host-sab_adobe') ?? '');
    expect((await ben.get(back)).status).toBe(400);
    // Ada in a new session.
    const other = await p.session(ada.user);
    other.jar.set('__Host-sab_adobe', ada.jar.get('__Host-sab_adobe') ?? '');
    expect((await other.get(back)).status).toBe(400);
    expect((await ada.get(`${CALLBACK}?code=code-of-ada&state=${'x'.repeat(43)}`)).status).toBe(400);
    expect((await ada.get(`${CALLBACK}?code=code-of-ada`)).status).toBe(400);
    expect((await p.audit()).filter((r) => r.action === 'adobe.refused').map((r) => r.userId)).toEqual(
      expect.arrayContaining([ada.user.id, ben.user.id]),
    );
    p.advance(10 * 60_000);
    expect((await ada.get(back)).status).toBe(400);
    expect(adobe.signIns).toHaveLength(0);
    expect(await s.stored(ada)).toBeUndefined();
    expect(await s.stored(ben)).toBeUndefined();
  });

  it('does not carry a code through the sign-in to this server', async () => {
    const s = await setup();
    const ada = await s.join();
    const { back } = await toAdobe(ada, 'code-of-ada');
    ada.jar.delete(ada.sessionCookie);
    const step = await ada.get(back);
    expect(step.status).toBe(303);
    expect(step.location).toMatch(/^\/auth\/sign-in/);
    expect(step.location).not.toContain('code-of-ada');
  });

  it('cannot be started by another site, and asks for a recent sign-in', async () => {
    const s = await setup();
    const ada = await s.join();
    const forged = await ada.get(START, { 'sec-fetch-site': 'cross-site' });
    expect([forged.location, forged.cookies.size]).toEqual([LOGIN, 0]);
    p.advance(11 * 60_000);
    const old = await ada.get(START, CLICK);
    expect(old.location).toBe(`/auth/reauth?return=${encodeURIComponent(LOGIN)}`);
  });

  it('keeps what was there when Adobe or the store refuses', async () => {
    const s = await setup();
    const ada = await s.join();
    await ada.get((await toAdobe(ada, 'good')).back);
    const before = await s.stored(ada);
    const said = await toAdobe(ada, 'x');
    const state = said.to.searchParams.get('state') ?? '';
    const no = await ada.get(`${CALLBACK}?error=access_denied&error_description=EVIL+TEXT&state=${state}`);
    expect(no.location).toBe(`${LOGIN}?flash=adobe_refused`);
    const { back } = await toAdobe(ada, 'used');
    adobe.codes.clear();
    const refused = await ada.get(back);
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('Adobe did not accept this sign-in');
    expect(await p.seen()).not.toContain('EVIL');
    expect(await s.stored(ada)).toEqual(before);
  });

  it('ends with the grant, and with a new Adobe app', async () => {
    const s = await setup();
    const [ada, ben] = [await s.join(), await s.join()];
    const gone = await toAdobe(ada, 'code-1');
    const grant = (await p.storage.grants.list({ workspaceId: s.workspace.id, userId: ada.user.id }))
      .items[0];
    await p.storage.grants.delete(grant?.id ?? '', p.deps.clock.now());
    expect((await ada.get(gone.back)).status).toBe(404);
    const late = await toAdobe(ben, 'code-2');
    await p.storage.credentials.delete(s.appId ?? '');
    await p.addCredential(s.storeId, web);
    expect((await ben.get(late.back)).status).toBe(409);
    expect(adobe.signIns).toHaveLength(0);
  });

  it('tells a person whose account the store refuses what they can do', async () => {
    const s = await setup();
    const ada = await s.join();
    const { back } = await toAdobe(ada, 'code-1');
    meanwhile = async () => adobe.end();
    const refused = await ada.get(back);
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('did not accept your Adobe account');
    expect(refused.text).not.toContain('client id');
    expect(await s.stored(ada)).toBeUndefined();
  });

  it('spends no code on a store this server may not reach any more', async () => {
    const s = await setup();
    const ada = await s.join();
    const { back } = await toAdobe(ada, 'code-1');
    Object.assign(p.deps, { resolvesToPrivate: async () => true });
    expect((await ada.get(back)).status).toBe(422);
    expect(adobe.signIns).toHaveLength(0);
  });

  it('stores nothing when the app goes away while Adobe answers', async () => {
    const s = await setup();
    const ada = await s.join();
    const { back } = await toAdobe(ada, 'code-1');
    meanwhile = () => p.storage.credentials.delete(s.appId ?? '');
    expect((await ada.get(back)).status).toBe(409);
    expect(adobe.signIns).toHaveLength(1);
    expect(await s.stored(ada)).toBeUndefined();
  });

  it('is the only way in, and says what is missing', async () => {
    const s = await setup({ app: false });
    const ada = await s.join();
    const page = await ada.get(LOGIN);
    expect(page.text).toContain('no Adobe app');
    expect(page.text).not.toContain('name="password"');
    expect((await ada.get(START, CLICK)).status).toBe(422);
    const typed = await ada.submit(LOGIN, { authKind: 'bearer', token: 'some-token' });
    expect(typed.status).toBe(422);
    expect(await s.stored(ada)).toBeUndefined();
  });

  it('stops after a few tries', async () => {
    const s = await setup();
    const ada = await s.join();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await ada.get((await toAdobe(ada, `code-${i}`)).back)).status);
    expect(statuses).toEqual([303, 303, 303, 303, 303, 429]);
  });
});

describe('the credentials of a Cloud Service store', () => {
  const form = (storeId: string, authKind: string, o: Partial<typeof web> = {}) => ({
    storeId,
    name: `new-${authKind}`,
    authKind,
    clientId: authKind === 'ims' ? CLIENT.clientId : APP.clientId,
    clientSecret: authKind === 'ims' ? CLIENT.secret : APP.secret,
    orgId: CLIENT.orgId,
    ...o,
  });

  it('are tried, sealed, and used by a shared workspace', async () => {
    const s = await setup({ app: false });
    const owner = await p.session('owner');
    const made = await owner.submit('/admin/credentials', form(s.storeId, 'ims'));
    expect(made.status, made.text).toBe(303);
    const id = made.location?.split('/').at(-1)?.split('?')[0] ?? '';
    expect(await p.storage.credentials.get(id)).toMatchObject({
      authKind: 'ims',
      validation: { status: 'ok' },
    });
    const workspace = await p.addWorkspace('team', { storeId: s.storeId, credentialId: id });
    const person = await p.person(workspace);
    for (let i = 0; i < 2; i++)
      expect(await (await p.post('team', person.token, call('list_stores'))).text()).toContain('default');
    // One for the try, and one for both calls.
    expect(adobe.signIns).toHaveLength(2);
    expect(await p.seen()).not.toContain(CLIENT.secret);
  });

  it('sign in beside the requests that a tool may make', async () => {
    const s = await setup({ app: false, expiresIn: 90 });
    const credentialId = await p.addCredential(s.storeId, server);
    const person = await p.person(await p.addWorkspace('team', { storeId: s.storeId, credentialId }));
    const ask = async (tool: string) => (await p.post('team', person.token, call(tool))).text();
    // As many as `list_stores` makes.
    Object.assign(p.deps.config, { limits: { ...p.deps.config.limits, callBudget: 4 } });
    // The first call looks at the store with a budget of its own, on Workers only when a tool needs the store. Then the
    // token ends, and what is known of the store views does too.
    await ask('list_stores');
    p.advance(STRUCTURE_TTL_MS + 1);
    const before = [adobe.signIns.length, adobe.requests.length] as const;
    expect(await ask('list_stores')).toContain('"upstreamRequests":5');
    expect([adobe.signIns.length - before[0], adobe.requests.length - before[1]]).toEqual([1, 4]);
  });

  it('are refused when Adobe refuses them, and not stored', async () => {
    const s = await setup({ app: false });
    const owner = await p.session('owner');
    const res = await owner.submit(
      '/admin/credentials',
      form(s.storeId, 'ims', { clientSecret: 'wrong-one' as never }),
    );
    expect(res.status).toBe(422);
    expect(res.text).toContain(`value="${CLIENT.clientId}"`);
    expect(res.text).not.toContain('wrong-one');
    expect(adobe.signIns).toHaveLength(1);
    expect((await p.storage.credentials.list({ storeId: s.storeId })).items).toEqual([]);
  });

  it('must fit the store', async () => {
    const s = await setup({ app: false });
    const owner = await p.session('owner');
    const plain = await p.addStore('plain');
    expect((await owner.submit('/admin/credentials', form(plain, 'ims'))).status).toBe(422);
    expect((await owner.submit('/admin/credentials', form(plain, 'ims-app'))).status).toBe(422);
    const bearer = { storeId: s.storeId, name: 'b', authKind: 'bearer', token: 'some-token' };
    expect((await owner.submit('/admin/credentials', bearer)).status).toBe(422);
    expect(adobe.signIns).toHaveLength(0);
  });

  it('keep the Adobe app away from shared workspaces, and one for each store', async () => {
    const s = await setup();
    const owner = await p.session('owner');
    const page = await owner.get('/admin/workspaces/new');
    expect(page.text).not.toContain(s.appId);
    const shared = { mode: 'shared', credentialId: s.appId ?? '', slug: 'x', name: 'x', packs: ['orders'] };
    expect((await owner.submit('/admin/workspaces', shared)).status).toBe(422);
    const credentialId = await p.addCredential(s.storeId, server);
    const team = await p.addWorkspace('team', { storeId: s.storeId, credentialId });
    const moved = await owner.submit(`/admin/workspaces/${team.id}`, {
      name: 'team',
      credentialId: s.appId ?? '',
    });
    expect(moved.status).toBe(422);
    expect((await owner.submit('/admin/credentials', form(s.storeId, 'ims-app'))).status).toBe(409);
    expect((await owner.submit(`/admin/credentials/${s.appId}/test`)).status).toBe(422);
    expect(adobe.signIns).toHaveLength(0);
  });
});
