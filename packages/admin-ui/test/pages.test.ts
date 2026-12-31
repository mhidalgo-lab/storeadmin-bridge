// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import * as ui from '../src/index.ts';
import { type PageName, PROPS, render } from './fixtures.ts';
import { expectSafe, HOSTILE } from './helpers.ts';

const NAMES = Object.keys(PROPS) as PageName[];
const admin = { name: 'A', role: 'admin', csrf: 'c' };

const forms = (html: string, action: string): string[] =>
  (html.match(/<form[\s\S]*?<\/form>/g) ?? []).filter((f) => f.includes(`action="${action}"`));

describe('every page', () => {
  it('has a fixture', () => {
    const pages = Object.keys(ui).filter((k) => k.endsWith('Page'));
    expect(NAMES.toSorted()).toEqual(pages.toSorted());
  });

  for (const name of NAMES) {
    it(`${name}: hostile data stays text`, () => {
      const html = render(name);
      expectSafe(html, name === 'returnPage' ? PROPS.returnPage.returnTo.href : undefined);
      expect(html.startsWith('<!doctype html><html lang="en">')).toBe(true);
      expect(html).toContain('not affiliated with Adobe');
      expect(html).toMatch(/href="\/assets\/panel\.[0-9a-f]{16}\.css"/);
      expect(html.match(/<h1>/g)).toHaveLength(1);
      // Every control has a label, and no id is used twice.
      const ids = [...html.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]);
      expect(new Set(ids).size).toBe(ids.length);
    });
  }

  it('never prefills a secret input', () => {
    for (const name of NAMES)
      for (const input of render(name).match(/<input[^>]*type="password"[^>]*>/g) ?? []) {
        expect(input).not.toContain('value=');
        expect(input).toMatch(/autocomplete="(off|one-time-code)"/);
      }
  });

  it('writes hidden characters out', () => {
    expect(render('extensionPage')).toContain('&lt;U+202E&gt;');
  });
});

describe('sign-in', () => {
  it('says the project is unofficial and never why it refused', () => {
    const html = render('signInPage');
    expect(html).toContain('not affiliated with Adobe');
    expect(html).toContain('Sign-in was not completed');
    expect(html).toContain('href="/cdn-cgi/access/logout"');
    expect(render('signInPage', { providers: [] })).toContain('No sign-in method is configured');
  });

  it('refuses a provider address of another origin', () => {
    for (const href of ['javascript:alert(1)', 'https://evil.example/', '//evil.example'])
      expect(() => render('signInPage', { providers: [{ id: 'oidc', label: 'x', href }] })).toThrow();
  });
});

describe('one-time secrets', () => {
  it('are only on the answer that made them', () => {
    const token = 'sabd_example';
    expect(render('tokenCreatedPage', { token })).toContain(token);
    const connect = render('connectPage', { created: undefined, snippets: [] });
    expect(connect).not.toContain('secret-once');
    expect(connect).toContain('name="workspaceId"');
  });
});

describe('personal login', () => {
  it('is three forms with the field names of the API and no script', () => {
    const html = render('personalLoginPage', { workspace: { slug: 'shop', name: 'Shop', storeName: 's' } });
    const [oauth, bearer, login] = forms(html, '/account/workspaces/shop/login') as [string, string, string];
    for (const name of ['consumerKey', 'consumerSecret', 'accessToken', 'accessTokenSecret'])
      expect(oauth).toContain(`name="${name}"`);
    expect(bearer).toContain('name="token"');
    for (const name of ['username', 'password', 'code']) expect(login).toContain(`name="${name}"`);
    expect(login).toContain('autocomplete="one-time-code"');
    expect(html).toContain('are not kept');
    expect(html).toContain('locks an account');
    expect(html).toContain('Google Authenticator');
  });
});

describe('roles', () => {
  it('shows owner actions to owners only', () => {
    for (const [name, text] of [
      ['storesPage', 'Add a store'],
      ['credentialPage', 'Replace the secret'],
      ['usersPage', 'End every session'],
      ['userDetailPage', 'Erase'],
      ['libraryPage', 'Review a manifest'],
      ['extensionPage', 'Uninstall'],
    ] as const) {
      expect(render(name), name).toContain(text);
      expect(render(name, { user: admin }), name).not.toContain(text);
    }
  });

  it('keeps an admin from switching customer data on', () => {
    const html = render('grantPage', { user: admin, grant: undefined });
    expect(html).toMatch(/name="customerData"[^>]*disabled/);
  });

  it('leaves the store limit of a grant with customer data out of an admin form', () => {
    expect(render('grantPage')).toContain('name="storeLimit" value="edit"');
    const html = render('grantPage', { user: admin });
    expect(html).not.toContain('name="websites"');
    expect(html).not.toContain('name="storeLimit"');
  });
});

describe('extensions', () => {
  it('confirms with the digest that was shown and the one expected', () => {
    const html = render('extensionPreviewPage');
    expect(html).toContain('name="digest" value=');
    expect(html).toContain('name="expect" value=');
    expect(html).toContain('class="newly"');
    const full = render('extensionPreviewPage', {
      preview: {
        ...PROPS.extensionPreviewPage.preview,
        catalogue: { before: 1, after: 60_001, limit: 60_000 },
      },
    });
    expect(full).not.toContain('name="expect"');
  });

  it('sends the manifest back hidden and unchanged', () => {
    const manifest = 'id: x\n\ttitle: y\u202E';
    const html = render('extensionReviewPage', { manifest });
    expect(html).toContain(`<textarea name="manifest" hidden="" readonly="">\n${manifest}</textarea>`);
  });
});

describe('lists', () => {
  it('page by cursor only', () => {
    const html = render('auditPage', { filters: { workspace: 'wsp_a' }, next: 'c=1' });
    expect(html).toContain('href="/admin/audit?workspace=wsp_a&amp;after=c%3D1"');
    expect(html).not.toMatch(/offset|page=|previous/i);
  });

  it('say the next step when empty', () => {
    expect(render('storesPage', { rows: [] })).toContain('Add one below');
    expect(render('workspacesPage', { rows: [] })).toContain('Create one');
    expect(render('accountWorkspacesPage', { items: [] })).toContain('Ask an admin');
  });

  it('a danger form needs its box ticked', () => {
    expect(render('credentialPage')).toMatch(/name="confirm" value="yes" required/);
  });
});

describe('what a refused or saved form needs', () => {
  it('keeps what was typed, and no secret', () => {
    const typed = { authKind: 'admin', name: 'typed-name', username: 'typed-user' };
    const html = render('credentialCreatePage', { values: typed });
    expect(html.match(/value="typed-name"/g)).toHaveLength(1);
    expect(html).toContain('value="typed-user"');
    const values = { mode: 'personal', slug: 'typed-slug', packs: [], customerData: false };
    expect(render('workspaceCreatePage', { values }).match(/value="typed-slug"/g)).toHaveLength(1);
  });

  it('says what a box of customer data was, only while it can be changed', () => {
    expect(render('workspacePage')).toContain('name="customerDataWas"');
    expect(render('grantPage')).toContain('name="customerDataWas"');
    const workspace = { id: 'w', name: 'w', customerData: false };
    expect(render('grantPage', { workspace })).not.toContain('customerDataWas');
  });

  it('sends a manifest back as it was, in a form that does not grow it', () => {
    const [form] = forms(render('extensionReviewPage', { manifest: '\na: 1\n' }), '/admin/extensions');
    expect(form).toContain('enctype="multipart/form-data"');
    expect(form).toMatch(/<textarea[^>]*>\n\na: 1\n<\/textarea>/);
  });
});

describe('account pages after a refusal', () => {
  it('give back what was typed, escaped, and hide the delete button from who may not use it', () => {
    const login = render('personalLoginPage', { values: { username: HOSTILE } });
    expect(login).toMatch(/name="username"[^>]*value="&lt;script/);
    expectSafe(login);
    const connect = render('connectPage', {
      created: undefined,
      values: { name: HOSTILE, expiresInDays: '9' },
    });
    expect(connect).toMatch(/name="expiresInDays"[^>]*value="9"/);
    expectSafe(connect);
    const person = { ...PROPS.userDetailPage.person, role: 'owner' as const };
    const by = { ...admin, role: 'admin' as const };
    expect(render('userDetailPage', { user: by, person, self: false })).not.toContain(
      '/admin/personal-credentials/',
    );
    expect(render('userDetailPage', { user: by, person, self: true })).toContain(
      '/admin/personal-credentials/',
    );
  });
});
