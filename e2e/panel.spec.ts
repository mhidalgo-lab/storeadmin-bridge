// SPDX-License-Identifier: Apache-2.0
// The panel's core flows in a real browser, one story from a new owner to a member whose client calls a tool. It runs
// with JavaScript and without it: the panel must work without it.
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, type Page, test } from '@playwright/test';
import { openSqliteStorage } from '../packages/storage-sqlite/src/index.ts';
import { checkPage } from './layout.ts';
import { choose, confirmAndSend, env, open, type Session, signIn, withJavaScript } from './support.ts';
import { ADA, ADMIN, GRACE, MALLORY, SHARED_TOKEN } from './world.ts';

test.describe.configure({ mode: 'serial' });

let owner: Session;
let member: Session;
let admin: Page;
let grace: Page;
const tokens: Record<string, string> = {};

test.beforeAll(async ({ browser }, testInfo) => {
  owner = await open(browser, testInfo);
  member = await open(browser, testInfo);
  admin = owner.page;
  grace = member.page;
});

test.afterAll(async () => {
  await owner?.context.close();
  await member?.context.close();
});

const flash = (page: Page, text: string) =>
  expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();
const heading = (page: Page, name: string | RegExp) =>
  expect(page.getByRole('heading', { level: 1, name })).toBeVisible();

test('signed out, every page sends to sign in, and a stranger is refused', async () => {
  await admin.goto('/admin/audit');
  await expect(admin).toHaveURL(/\/auth\/sign-in\?return=%2Fadmin%2Faudit$/);
  await heading(admin, 'Sign in');
  // The project really runs with or without JavaScript: the script marks the page when it runs.
  await expect(admin.locator('html.js')).toHaveCount(withJavaScript() ? 1 : 0);
  await checkPage(admin);
  await signIn(admin, MALLORY);
  await expect(admin).toHaveURL(/\/auth\/sign-in\?notice=refused$/);
  await expect(admin.getByRole('alert')).toContainText('Sign-in was not completed.');
  await admin.goto('/account');
  await expect(admin).toHaveURL(/\/auth\/sign-in/);
  owner.expectClean();
});

test('the owner signs in and out', async () => {
  await signIn(admin, ADA);
  await expect(admin).toHaveURL(/\/account$/);
  await heading(admin, 'My workspaces');
  await admin.getByRole('button', { name: 'Sign out' }).click();
  await expect(admin).toHaveURL(/\/auth\/sign-in\?notice=signed-out$/);
  await admin.goto('/admin');
  await expect(admin).toHaveURL(/\/auth\/sign-in/);
  owner.expectClean();
});

async function addStore(page: Page): Promise<void> {
  await page.goto('/admin/stores');
  await page.locator('#name').fill('harbor');
  await page.locator('#url').fill(env('E2E_STORE_URL'));
  await page.getByRole('button', { name: 'Add store' }).click();
}

test('a sensitive change after an old sign-in goes to the provider and back', async () => {
  await signIn(admin, ADA, 3600);
  await addStore(admin);
  await expect(admin).toHaveURL(/\/auth\/reauth\?return=%2Fadmin%2Fstores$/);
  await expect(admin.getByRole('status')).toContainText('Confirm it is you');
  await choose(ADA);
  await admin.getByRole('link', { name: 'Continue with Example sign-in' }).click();
  await expect(admin).toHaveURL(/\/admin\/stores$/);
  await expect(admin.getByRole('cell', { name: 'harbor', exact: true })).toHaveCount(0);
  await addStore(admin);
  await flash(admin, 'Created.');
  await expect(admin.getByRole('cell', { name: 'harbor', exact: true })).toBeVisible();
  owner.expectClean();
});

async function addCredential(page: Page, token: string): Promise<void> {
  await page.goto('/admin/credentials/new');
  const form = page.getByRole('form', { name: 'Add: Bearer token' });
  await form.getByLabel('Name').fill('shared');
  await form.getByLabel('Token').fill(token);
  await form.getByRole('button', { name: 'Test and save' }).click();
}

test('the owner adds a credential, and the store is asked first', async () => {
  await addCredential(admin, 'a-wrong-token-0123456789');
  await expect(admin.getByRole('alert')).toContainText('The store did not accept this credential.');
  await expect(admin.locator('#bearer-token')).toHaveValue('');
  owner.expectRefusal(422);
  await addCredential(admin, SHARED_TOKEN);
  await flash(admin, 'Created.');
  await heading(admin, 'shared');
  expect(await admin.content()).not.toContain(SHARED_TOKEN);
  owner.expectClean();
});

test('the owner uploads an extension, reviews it and installs it', async () => {
  await admin.goto('/admin/extensions');
  const upload = admin.getByRole('form', { name: 'Upload a manifest' });
  await upload
    .getByLabel('Manifest file')
    .setInputFiles(fileURLToPath(new URL('../extensions/mage-os-rma/extension.yaml', import.meta.url)));
  await upload.getByRole('button', { name: 'Review the file' }).click();
  await heading(admin, 'Review before installing');
  await checkPage(admin);
  await admin.getByRole('button', { name: 'Install this version' }).click();
  await flash(admin, 'Installed.');
  await expect(admin.getByRole('link', { name: /Returns for Mage-OS RMA/ })).toBeVisible();
  owner.expectClean();
});

test('the owner adds a shared and a personal workspace, packs and the extension', async () => {
  await admin.goto('/admin/workspaces/new');
  const shared = admin.getByRole('form', { name: 'Create a shared workspace' });
  await shared.locator('#shared-slug').fill('harbor');
  await shared.locator('#shared-name').fill('Harbor shared');
  await shared.getByRole('button', { name: 'Create shared workspace' }).click();
  await flash(admin, 'Created.');
  await heading(admin, 'Harbor shared');

  const diagnoses = admin.getByRole('checkbox', { name: 'Diagnoses of products and orders' });
  await diagnoses.uncheck();
  await admin.getByRole('button', { name: 'Save packs' }).click();
  await flash(admin, 'Saved.');
  await expect(diagnoses).not.toBeChecked();

  const returns = admin.getByRole('heading', { level: 3, name: /Returns for Mage-OS RMA/ }).locator('..');
  await returns.getByRole('button', { name: 'Show what changes' }).click();
  await heading(admin, /what changes in Harbor shared/);
  await checkPage(admin);
  await admin.getByRole('button', { name: 'Switch on' }).click();
  await flash(admin, 'Saved.');

  await admin.goto('/admin/workspaces/new');
  const personal = admin.getByRole('form', { name: 'Create a personal workspace' });
  await personal.locator('#personal-slug').fill('mine');
  await personal.locator('#personal-name').fill('Harbor personal');
  await personal.getByRole('button', { name: 'Create personal workspace' }).click();
  await flash(admin, 'Created.');
  await heading(admin, 'Harbor personal');
  owner.expectClean();
});

test('a code extension of the deployment is shown as code, and is read before it is switched on', async () => {
  await admin.goto('/admin/extensions');
  await expect(admin.getByText(/Code is not contained/)).toBeVisible();
  await admin.getByRole('link', { name: /Products without stock/ }).click();
  await expect(admin.getByText('This is code')).toBeVisible();
  await expect(admin.getByRole('button', { name: /Uninstall/ })).toHaveCount(0);
  await checkPage(admin);

  await admin.goto('/admin/workspaces');
  await admin.getByRole('link', { name: 'Harbor shared' }).click();
  const section = admin.getByRole('heading', { level: 3, name: /Products without stock/ });
  await expect(section).toContainText('code');
  await checkPage(admin);
  // Only read: the tests after this one count the tools of the workspace.
  await section.locator('..').getByRole('button', { name: 'Show what changes' }).click();
  await expect(admin.getByText(/Code is not contained/).first()).toBeVisible();
  await expect(admin.getByRole('button', { name: 'Switch on' })).toBeVisible();
  await checkPage(admin);
  owner.expectClean();
});

test('the owner adds a person and gives them access to both workspaces', async () => {
  await admin.goto('/admin/users/new');
  await admin.getByLabel('Name').fill(GRACE.name);
  await admin.getByLabel('Email').fill(GRACE.email);
  await admin.getByRole('button', { name: 'Add person' }).click();
  await flash(admin, 'Created.');
  await heading(admin, GRACE.name);

  for (const workspace of ['Harbor shared', 'Harbor personal']) {
    await admin.goto('/admin/workspaces');
    await admin.getByRole('link', { name: workspace }).click();
    await admin.getByRole('link', { name: GRACE.name }).click();
    await heading(admin, `Access of ${GRACE.name} to ${workspace}`);
    for (const box of await admin.locator('input[name="extensions"]').all()) await box.check();
    await admin.getByRole('button', { name: 'Give access' }).click();
    await flash(admin, 'Created.');
  }
  owner.expectClean();
});

async function connect(token: string, slug: string): Promise<Client> {
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${env('E2E_BASE_URL')}/w/${slug}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

async function call(slug: string, name: string): Promise<{ isError: boolean; text: string }> {
  const client = await connect(tokens[slug] as string, slug);
  const r = await client.callTool({ name, arguments: {} });
  await client.close();
  return { isError: r.isError === true, text: JSON.stringify(r) };
}

const seenByStore = async (): Promise<string[]> =>
  ((await (await fetch(`${env('E2E_STORE_URL')}/__seen`)).json()) as { path: string; as: string }[])
    .filter((r) => r.path === '/orders')
    .map((r) => r.as);

async function createToken(page: Page, slug: string): Promise<void> {
  await page.goto(`/account/workspaces/${slug}`);
  await page.getByRole('textbox', { name: /^Name/ }).fill(`laptop-${slug}`);
  await page.getByRole('button', { name: 'Create device token' }).click();
  const shown = page.locator('#device-token');
  await expect(shown).toHaveText(/^sabd_/);
  tokens[slug] = (await shown.textContent())?.trim() ?? '';
}

test('the member signs in, makes a device token, and a real MCP call with it works', async () => {
  await signIn(grace, GRACE);
  await expect(grace).toHaveURL(/\/account$/);
  await expect(grace.getByRole('link', { name: 'Harbor shared' })).toBeVisible();
  await createToken(grace, 'harbor');
  await checkPage(grace);
  // The copy buttons are the script's: without it they stay hidden.
  await expect(grace.getByRole('button', { name: 'Copy', exact: true })).toHaveCount(
    withJavaScript() ? 1 : 0,
  );

  const client = await connect(tokens['harbor'] as string, 'harbor');
  const names = (await client.listTools()).tools.map((t) => t.name);
  expect(names).toEqual(expect.arrayContaining(['whoami', 'search_orders', 'mage_os_rma_search_returns']));
  expect(names).not.toContain('diagnose_order');
  await client.close();
  const orders = await call('harbor', 'search_orders');
  expect(orders.isError, orders.text).toBe(false);
  expect(orders.text).toContain('000000001');
  expect(await seenByStore()).toContain('shared');
  member.expectClean();
});

test('the owner sets a quota with its form, and the usage page counts the call of the member', async () => {
  await admin.goto('/admin/workspaces');
  await admin.getByRole('link', { name: 'Harbor shared' }).click();
  const form = admin.getByRole('form', { name: 'Quotas' });
  await form.getByLabel('Tool calls per day').fill('500');
  await form.getByRole('button', { name: 'Save quotas' }).click();
  await flash(admin, 'Saved.');
  await expect(form.getByLabel('Tool calls per day')).toHaveValue('500');
  await checkPage(admin);

  const counted = await call('harbor', 'search_orders');
  expect(counted.isError, counted.text).toBe(false);
  await admin.getByRole('link', { name: 'What each person used' }).click();
  await heading(admin, 'Quota usage of Harbor shared');
  await expect(admin.getByRole('row').filter({ hasText: GRACE.email })).toContainText('1 of 500');
  await checkPage(admin);
  owner.expectClean();
});

test('the member signs in to the store with a one-time code, and calls use that login', async () => {
  await createToken(grace, 'mine');
  const before = await call('mine', 'search_orders');
  expect(before.isError).toBe(true);
  expect(before.text).toContain('SAB_SIGN_IN_REQUIRED');
  expect(before.text).toContain('/account/workspaces/mine/login');
  expect(await seenByStore()).not.toContain('admin-user');

  await grace.goto('/account/workspaces/mine/login');
  const form = grace.getByRole('form', { name: 'Sign in as an admin user' });
  await form.getByLabel('User name').fill(ADMIN.username);
  await form.getByLabel('Password').fill(ADMIN.password);
  await form.getByRole('button', { name: 'Sign in to the store' }).click();
  await expect(grace.getByRole('alert')).toContainText('The store asks for a one-time code.');
  await expect(form.getByLabel('User name')).toHaveValue(ADMIN.username);
  await expect(form.getByLabel('Password')).toHaveValue('');
  member.expectRefusal(422);

  await form.getByLabel('Password').fill(ADMIN.password);
  await form.getByLabel('One-time code').fill(ADMIN.code);
  await form.getByRole('button', { name: 'Sign in to the store' }).click();
  await flash(grace, 'Your store login was saved.');
  await expect(grace.getByText('signed in', { exact: true })).toBeVisible();
  expect(await grace.content()).not.toContain(ADMIN.password);
  await checkPage(grace);

  const after = await call('mine', 'search_orders');
  expect(after.isError, after.text).toBe(false);
  expect(await seenByStore()).toContain('admin-user');
  member.expectClean();
});

test('the member revokes a device, and its token stops working', async () => {
  await grace.goto('/account/devices');
  const row = grace.getByRole('row').filter({ hasText: 'laptop-harbor' });
  const id = (await row.getByRole('checkbox').getAttribute('id'))?.replace(/-confirm$/, '') ?? '';
  // Without the tick the browser does not send the form.
  await row.getByRole('button', { name: 'Revoke' }).click();
  await expect(row.getByText('live', { exact: true })).toBeVisible();
  await confirmAndSend(grace, id, 'Revoke');
  await flash(grace, 'Revoked.');
  await expect(row.getByText('revoked', { exact: true })).toBeVisible();
  await expect(connect(tokens['harbor'] as string, 'harbor')).rejects.toThrow();
  member.expectClean();
});

/** What an app sends the browser to, and the secret it keeps for the exchange. */
function askAccess(slug: string): { path: string; verifier: string; state: string } {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(12).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: `${env('E2E_APP_URL')}/app.json`,
    redirect_uri: `${env('E2E_APP_URL')}/callback`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${env('E2E_BASE_URL')}/w/${slug}/mcp`,
    scope: 'store:read',
    state,
  });
  return { path: `/oauth/authorize?${query}`, verifier, state };
}

test('an app asks for access: declined it gets nothing, approved it can call until it is ended', async () => {
  const first = askAccess('harbor');
  await grace.goto(first.path);
  await heading(grace, 'Allow this app to read your store?');
  await expect(grace.getByText('Example Notes', { exact: true })).toBeVisible();
  await expect(grace.getByText('Harbor shared')).toBeVisible();
  // The workspace does not allow customer data, so there is no box to tick.
  await expect(grace.getByRole('checkbox')).toHaveCount(0);
  await checkPage(grace);
  await grace.getByRole('button', { name: 'Decline' }).click();
  await expect(grace).toHaveURL(/\/done\?/);
  const declined = new URL(grace.url()).searchParams;
  expect(declined.get('error')).toBe('access_denied');
  expect(declined.get('state')).toBe(first.state);
  expect(declined.has('code')).toBe(false);

  const second = askAccess('harbor');
  await grace.goto(second.path);
  await grace.getByRole('button', { name: 'Approve' }).click();
  await expect(grace).toHaveURL(/\/done\?/);
  const approved = new URL(grace.url()).searchParams;
  expect(approved.get('state')).toBe(second.state);
  const exchanged = await fetch(`${env('E2E_BASE_URL')}/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: approved.get('code') ?? '',
      client_id: `${env('E2E_APP_URL')}/app.json`,
      redirect_uri: `${env('E2E_APP_URL')}/callback`,
      code_verifier: second.verifier,
      resource: `${env('E2E_BASE_URL')}/w/harbor/mcp`,
    }),
  });
  expect(exchanged.status).toBe(200);
  const pair = (await exchanged.json()) as { access_token: string; refresh_token: string };
  tokens['app'] = pair.access_token;
  tokens['app-refresh'] = pair.refresh_token;
  const client = await connect(pair.access_token, 'harbor');
  const orders = await client.callTool({ name: 'search_orders', arguments: {} });
  await client.close();
  expect(orders.isError ?? false).toBe(false);

  await grace.goto('/account/devices');
  const row = grace.getByRole('row').filter({ hasText: 'Example Notes' });
  await checkPage(grace);
  const id = (await row.getByRole('checkbox').getAttribute('id'))?.replace(/-confirm$/, '') ?? '';
  await confirmAndSend(grace, id, 'Revoke');
  await flash(grace, 'Revoked.');
  await expect(connect(pair.access_token, 'harbor')).rejects.toThrow();
  member.expectClean();

  await admin.goto('/admin/apps');
  await expect(admin.getByRole('row').filter({ hasText: 'Example Notes' })).toBeVisible();
  owner.expectClean();
});

/**
 * A change that waits for Grace, put into the server's database as a write tool leaves it: the built server has no write
 * tool that the invented store could answer.
 */
async function propose(): Promise<void> {
  const storage = openSqliteStorage(env('E2E_DATABASE'));
  try {
    const token = (await storage.tokens.list({ limit: 100 })).items.find(
      (t) => t.writes === true && t.revokedAt === undefined,
    );
    if (token?.workspaceId === undefined) throw new Error('no device that may propose changes');
    const now = Date.now();
    const [grant] = (await storage.grants.list({ userId: token.userId })).items.filter(
      (g) => g.workspaceId === token.workspaceId,
    );
    if (grant === undefined) throw new Error('no access');
    await storage.pendingWrites.create(
      {
        id: randomBytes(16).toString('hex'),
        experimental: false,
        userId: token.userId,
        tokenId: token.id,
        workspaceId: token.workspaceId,
        grantId: grant.id,
        tool: 'set_label',
        connection: 'harbor',
        operation: 'set-label',
        fingerprint: 'e2e',
        summary: 'Change the label of thing 7',
        changes: [{ label: 'Label', before: 'old label', after: `new label ${'long '.repeat(80)}` }],
        confirmations: [{ key: 'seen', title: 'Customers will see it' }],
        notes: [],
        targets: ['7'],
        pack: 'orders',
        expiresAt: now + 600_000,
      },
      now,
      { maxPending: 5 },
    );
  } finally {
    await storage.close();
  }
}

test('a change waits for its person, who approves it after ticking its box', async () => {
  await admin.goto('/admin/workspaces');
  await admin.getByRole('link', { name: 'Harbor shared' }).click();
  await admin.locator('input[type="checkbox"][name="writes"]').check();
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await flash(admin, 'Saved.');
  await admin.getByRole('link', { name: GRACE.name }).click();
  await admin.locator('input[type="checkbox"][name="writes"]').check();
  await admin.getByRole('button', { name: 'Save access' }).click();
  await flash(admin, 'Saved.');
  owner.expectClean();

  await createToken(grace, 'harbor');
  await propose();
  await grace.goto('/account/approvals');
  await checkPage(grace);
  await grace.getByRole('link', { name: 'Change the label of thing 7' }).click();
  await heading(grace, /.+/);
  await expect(grace.getByText('old label')).toBeVisible();
  await expect(grace.getByText('Approve only what you asked for yourself.')).toBeVisible();
  await checkPage(grace);
  const box = grace.getByRole('checkbox', { name: 'Customers will see it' });
  await expect(box).not.toBeChecked();
  await box.check();
  await grace.getByRole('button', { name: 'Approve' }).click();
  await flash(grace, 'tell it that you approved');
  await expect(grace.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  member.expectClean();
});

test('a forged POST and one without its confirmation change nothing, and a member is kept out', async () => {
  await admin.goto('/admin/users');
  const csrf = (await admin.locator('input[name="_csrf"]').first().getAttribute('value')) ?? '';
  const headers = { origin: env('E2E_BASE_URL') };
  const post = async (s: Session, path: string, form: Record<string, string>) =>
    (await s.context.request.post(path, { form, headers, maxRedirects: 0 })).status();
  const eve = { name: 'Eve', email: 'eve@example.com', role: 'owner' };
  expect(await post(owner, '/admin/users', eve)).toBe(403);
  expect(await post(owner, '/admin/users', { ...eve, _csrf: 'not-the-token' })).toBe(403);
  expect(await post(owner, '/admin/sessions/end-all', { _csrf: csrf })).toBe(400);
  await admin.goto('/admin/users');
  await expect(admin.getByText('eve@example.com')).toHaveCount(0);
  owner.expectClean();

  const denied = await grace.goto('/admin/users');
  expect(denied?.status()).toBe(403);
  await heading(grace, 'Not allowed');
  await checkPage(grace);
  await expect(grace.getByRole('link', { name: 'People' })).toHaveCount(0);
  member.expectRefusal(403);
});

test('the audit tells what happened and holds no secret', async () => {
  await admin.goto('/admin/audit');
  for (const action of [
    'signin.ok',
    'signin.refused',
    'personal-credential.set',
    'token.create',
    'oauth.consent',
    'write.approved',
  ])
    await expect(admin.getByRole('cell').getByText(action, { exact: true }).first()).toBeVisible();
  const page = await admin.content();
  for (const secret of [SHARED_TOKEN, ADMIN.password, ...Object.values(tokens)])
    expect(page).not.toContain(secret);
  owner.expectClean();
});
