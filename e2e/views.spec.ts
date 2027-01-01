// SPDX-License-Identifier: Apache-2.0
// Every page a person can reach by its links, once: layout, labels, colours, focus and confirm boxes (layout.ts). It
// reads what panel.spec.ts made. With E2E_SHOTS=<folder> the JavaScript run also writes pictures of the main pages.
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { checkPage } from './layout.ts';
import { confirmAndSend, open, type Session, signIn } from './support.ts';
import { ADA, CLOUD, GRACE, type Person } from './world.ts';

test.describe.configure({ mode: 'serial' });

const WORDS = new Set(
  'admin account stores credentials workspaces extensions users tokens apps audit new devices sessions login grants approvals usage'.split(
    ' ',
  ),
);
/** The address with every id or name replaced: one page of each kind is enough. */
const shape = (path: string): string =>
  path
    .split('/')
    .map((part) => (part === '' || WORDS.has(part) ? part : ':x'))
    .join('/');

const PICTURES = new Set([
  '/admin',
  '/admin/workspaces/:x',
  '/admin/workspaces/:x/usage',
  '/admin/audit',
  '/admin/tokens',
  '/admin/apps',
  '/admin/credentials/new',
  '/account/workspaces/:x',
  '/account/devices',
  '/account/workspaces/:x/login',
]);

async function picture(page: Page, kind: string): Promise<void> {
  const folder = process.env['E2E_SHOTS'];
  if (folder === undefined || test.info().project.name !== 'js' || !PICTURES.has(kind)) return;
  const size = page.viewportSize() ?? { width: 1200, height: 800 };
  const name = kind.replaceAll(':x', 'one').split('/').filter(Boolean).join('-');
  // The keyboard walk has left the focus somewhere.
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    for (const table of document.querySelectorAll('.table-wrap')) table.scrollLeft = 0;
  });
  for (const width of [360, 1200])
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: join(folder, `${name}-${width}-${colorScheme}.png`), fullPage: true });
    }
  await page.setViewportSize(size);
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Follows the links of the panel from `start`; returns the kinds of page it checked. */
async function walk(session: Session, start: string): Promise<string[]> {
  const { page } = session;
  const seen = new Set<string>([shape(start)]);
  const queue = [start];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    await checkPage(page);
    session.expectClean();
    await picture(page, shape(path));
    const links = await page
      .locator('a[href^="/"]')
      .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
    for (const href of links) {
      const next = new URL(href ?? '/', 'http://panel.invalid').pathname;
      if (!/^\/(?:admin|account)(?:\/|$)/.test(next) || seen.has(shape(next))) continue;
      seen.add(shape(next));
      queue.push(next);
    }
  }
  return [...seen].sort();
}

async function visit(browser: Parameters<typeof open>[0], person: Person): Promise<Session> {
  const session = await open(browser, test.info());
  await signIn(session.page, person);
  await expect(session.page).toHaveURL(/\/account$/);
  return session;
}

test('every page of the member', async ({ browser }) => {
  const member = await visit(browser, GRACE);
  expect(await walk(member, '/account')).toEqual([
    '/account',
    '/account/approvals',
    '/account/devices',
    '/account/sessions',
    '/account/workspaces/:x',
    '/account/workspaces/:x/login',
  ]);
  await member.context.close();
});

test('the pages for a store on Adobe Commerce as a Cloud Service', async ({ browser }) => {
  const owner = await visit(browser, ADA);
  const { page } = owner;
  // Both runs share the server: the first one adds the store.
  await page.goto('/admin/stores');
  if ((await page.getByText(CLOUD).count()) === 0) {
    const form = page.getByRole('form', { name: 'Add a store' });
    await form.getByLabel('Name').fill('cloud');
    await form.getByLabel('Address').fill(CLOUD);
    await form.getByRole('button').click();
    await expect(page.getByText(CLOUD)).toBeVisible();
  }
  await page.goto('/admin/credentials/new');
  const app = page.getByRole('form', { name: /Adobe app/ });
  await expect(app.getByLabel('Organization id')).toBeVisible();
  // Nothing is sent to Adobe for the app: it is tried when the first person signs in.
  await expect(app.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
  await expect(page.getByText('/account/adobe/callback')).toBeVisible();
  await checkPage(page);
  owner.expectClean();
  await picture(page, '/admin/credentials/new');
  await owner.context.close();
});

test('every page of the owner, and the end of every session behind its box', async ({ browser }) => {
  const owner = await visit(browser, ADA);
  expect(await walk(owner, '/admin')).toEqual([
    '/account',
    '/account/approvals',
    '/account/devices',
    '/account/sessions',
    '/admin',
    '/admin/apps',
    '/admin/audit',
    '/admin/credentials',
    '/admin/credentials/:x',
    '/admin/credentials/new',
    '/admin/extensions',
    '/admin/extensions/:x',
    '/admin/stores',
    '/admin/tokens',
    '/admin/tokens/new',
    '/admin/users',
    '/admin/users/:x',
    '/admin/users/new',
    '/admin/workspaces',
    '/admin/workspaces/:x',
    '/admin/workspaces/:x/grants/:x',
    '/admin/workspaces/:x/usage',
    '/admin/workspaces/new',
  ]);
  await owner.page.goto('/admin/users');
  await confirmAndSend(owner.page, 'end-all-sessions', 'End every session');
  await expect(owner.page).toHaveURL(/\/auth\/sign-in\?notice=all-ended$/);
  await checkPage(owner.page);
  owner.expectClean();
  await owner.context.close();
});
