// SPDX-License-Identifier: Apache-2.0
// Helpers of the browser suite: who signs in at the fake provider, a watcher for what no page may do (console errors,
// CSP violations, requests to another host), and the steps every spec takes.
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import { expect, test } from '@playwright/test';
import type { Person } from './world.ts';

export const env = (name: string): string => {
  const v = process.env[name];
  if (v === undefined || v === '') throw new Error(`${name} is not set: run the suite through pnpm e2e.`);
  return v;
};

/** Chooses who the fake provider signs in next, and how long ago they "logged in" there. */
export async function choose(person: Person, authAgeSeconds = 0): Promise<void> {
  const r = await fetch(`${env('E2E_IDP_URL')}/__person`, {
    method: 'POST',
    body: JSON.stringify({ ...person, authAgeSeconds }),
  });
  if (r.status !== 204) throw new Error(`fake idp refused the person: ${r.status}`);
}

export interface Session {
  readonly context: BrowserContext;
  readonly page: Page;
  /** Fails on anything a page complained about or asked another host for. */
  expectClean(): void;
  /** A refusal that was meant: the browser logs the status, and nothing else may be there. */
  expectRefusal(status: number): void;
}

/** A browser of one person, watched from the start. */
export async function open(browser: Browser, testInfo: TestInfo): Promise<Session> {
  const { javaScriptEnabled = true, viewport = null } = testInfo.project.use;
  const context = await browser.newContext({
    baseURL: env('E2E_BASE_URL'),
    javaScriptEnabled,
    viewport,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
  });
  const problems: string[] = [];
  const own = new URL(env('E2E_BASE_URL')).origin;
  // The provider is another site: the browser may only be sent there to sign in.
  const provider = `${env('E2E_IDP_URL')}/authorize?`;
  // So is the app, and only for the answer to its question.
  const app = `${env('E2E_APP_URL')}/callback?`;
  const onward = `${env('E2E_APP_URL').replace('127.0.0.1', 'localhost')}/done?`;
  context.on('request', (r) => {
    if (new URL(r.url()).origin === own) return;
    if (
      r.isNavigationRequest() &&
      (r.url().startsWith(provider) || r.url().startsWith(app) || r.url().startsWith(onward))
    )
      return;
    problems.push(`request to another host: ${r.url()}`);
  });
  context.on('response', (r) => {
    if (r.request().resourceType() !== 'document' || new URL(r.url()).origin !== own) return;
    if (r.status() >= 300 && r.status() < 400) return;
    const csp = r.headers()['content-security-policy'] ?? '';
    if (!csp.includes("default-src 'none'") || csp.includes('unsafe-'))
      problems.push(`weak or missing CSP on ${r.url()}: ${csp}`);
  });
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning')
      problems.push(`console.${m.type()} on ${page.url()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return {
    context,
    page,
    expectClean() {
      expect(problems.splice(0), 'no console errors, CSP violations or foreign requests').toEqual([]);
    },
    expectRefusal(status) {
      const rest = problems.splice(0).filter((p) => !p.includes(`status of ${status}`));
      expect(rest, `nothing but the refusal ${status}`).toEqual([]);
    },
  };
}

/** Signs `person` in through the provider's button. */
export async function signIn(page: Page, person: Person, authAgeSeconds = 0): Promise<void> {
  await choose(person, authAgeSeconds);
  await page.goto('/auth/sign-in');
  await page.getByRole('link', { name: 'Continue with Example sign-in' }).click();
}

export const withJavaScript = (): boolean => test.info().project.use.javaScriptEnabled !== false;

/** Ticks the box of a dangerous form and sends it. With JavaScript the page asks once more. */
export async function confirmAndSend(page: Page, id: string, button: string): Promise<void> {
  const form = page.locator('form', { has: page.locator(`#${id}-confirm`) });
  await page.locator(`#${id}-confirm`).check();
  let asked = false;
  if (withJavaScript())
    page.once('dialog', (d) => {
      asked = true;
      void d.accept();
    });
  await form.getByRole('button', { name: button, exact: true }).click();
  if (withJavaScript()) expect(asked, 'the page asks before it sends').toBe(true);
}
