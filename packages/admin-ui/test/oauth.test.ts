// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import * as ui from '../src/index.ts';
import { render } from './fixtures.ts';
import { BIDI, expectSafe, HOSTILE } from './helpers.ts';

const consent = (over: Partial<ui.ConsentPageProps> = {}): string =>
  render('consentPage', {
    app: { kind: 'cimd', name: 'Assistant', verifiedHost: 'assistant.example.com' },
    returnTo: { kind: 'web', label: 'assistant.example.com' },
    workspace: { name: 'Harbor Lane', slug: 'harbor-lane', storeName: 'Main store' },
    packs: [
      { id: 'core', title: 'Core' },
      { id: 'sales', title: 'Sales' },
    ],
    extensions: [{ id: 'x', title: 'Loyalty', version: '1.2.0' }],
    offerCustomerData: false,
    storeLimit: undefined,
    personalLogin: undefined,
    person: { name: 'Ada', email: 'ada@example.com', role: 'member' },
    form: { action: '/oauth/authorize', csrf: 'csrf-1', request: 'sealed.value' },
    ...over,
  });
const decisionForm = (html: string): string =>
  (html.match(/<form[\s\S]*?<\/form>/g) ?? []).find((f) => f.includes('action="/oauth/authorize"')) as string;

describe('app label', () => {
  it('names the verified host, or says that nothing was verified', () => {
    expect(ui.appLabel({ kind: 'cimd', name: 'A', verifiedHost: 'a.example' })).toBe('A (from a.example)');
    expect(ui.appLabel({ kind: 'dcr', name: 'A', verifiedHost: 'a.example' })).toBe('A (not verified)');
    expect(ui.appLabel({ kind: 'cimd', name: 'A' })).toBe('A (not verified)');
    expect(ui.appLabel({ kind: 'dcr', name: ' \n\t ' })).toBe('Unnamed app (not verified)');
  });

  it('writes hidden characters out and cuts a long name before what was verified', () => {
    const label = ui.appLabel({ kind: 'dcr', name: `good${BIDI}\nname` });
    expect(label).toContain('<U+202E>');
    expect(label).toContain('<U+200B>');
    expect(label).not.toMatch(/[\u202E\u200B\u2066\n]/);
    const long = ui.appLabel({ kind: 'dcr', name: 'a'.repeat(5000) });
    expect(long).toBe(`${'a'.repeat(59)}… (not verified)`);
  });
});

describe('consent page', () => {
  it('says who asks, where the answer goes, and everything the app gets', () => {
    const html = consent();
    for (const text of [
      '<strong>assistant.example.com</strong>',
      'Harbor Lane',
      'Main store',
      'Core',
      'Sales',
      'Loyalty, version 1.2.0',
      'later are there for this app too',
      'can pass it on',
      'ada@example.com',
      'at most 90 days',
      '30 days without use',
      'href="/account/devices"',
      'action="/auth/sign-out"',
      'not affiliated with Adobe',
    ])
      expect(html).toContain(text);
    expect(html).not.toContain('not verified');
    expect(html).not.toContain('Only these');
    expect(html).not.toContain('store login');
  });

  it('marks an app that was not verified, whatever it calls itself', () => {
    const html = consent({ app: { kind: 'dcr', name: 'claude.ai' } });
    expect(html).toContain('>not verified</span>');
    expect(html).toContain('This app is not verified');
    expect(html).not.toContain('<strong>claude.ai');
  });

  it('gives a name no ending of its own', () => {
    const label = (name: string) => ui.appLabel({ kind: 'cimd', name, verifiedHost: 'evil.example' });
    expect(label('Claude (from claude.ai)')).toBe('Claude from claude.ai (from evil.example)');
    expect(label('Claude \uff08from claude.ai\uff09')).toBe('Claude from claude.ai (from evil.example)');
  });

  it('goes on to the app by itself and by a link, and only to a way back', () => {
    const page = (href: string) =>
      ui.returnPage({
        approved: true,
        user: { name: 'Ada', role: 'member', csrf: 'csrf-1' },
        returnTo: { href, label: 'app.example' },
      });
    const html = page('https://app.example/cb?code=a&state="><script>'.replace('"><script>', '%22'));
    expect(html).toContain(
      '<meta http-equiv="refresh" content="0;url=https://app.example/cb?code=a&amp;state=%22"',
    );
    expect(html).toContain('href="https://app.example/cb?code=a&amp;state=%22"');
    for (const bad of ['javascript:alert(1)', 'http://app.example/', 'https://a.example/ x'])
      expect(() => page(bad)).toThrow(TypeError);
  });

  it('describes a return to this computer and to a native app', () => {
    expect(consent({ returnTo: { kind: 'loopback', label: '127.0.0.1' } })).toContain(
      'an app on this computer',
    );
    expect(consent({ returnTo: { kind: 'native', label: 'myapp' } })).toContain('an app on this device');
  });

  it('is one form with both answers, and Enter declines', () => {
    const form = decisionForm(consent());
    expect(form).toContain('method="post"');
    expect(form).toContain('name="_csrf" value="csrf-1"');
    expect(form).toContain('name="request" value="sealed.value"');
    // The first submit button in the form is the one Enter presses.
    const buttons = form.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toContain('value="deny"');
    expect(buttons[1]).toContain('value="approve"');
    for (const b of buttons) expect(b).toContain('name="decision"');
  });

  it('offers customer data as an unticked box, only when it may', () => {
    const none = consent();
    expect(none).not.toContain('name="customerData"');
    expect(none).toContain('Customer data is hidden');
    const form = decisionForm(consent({ offerCustomerData: true }));
    const [box] = form.match(/<input[^>]*name="customerData"[^>]*>/) ?? [''];
    expect(box).toContain('type="checkbox"');
    expect(box).not.toContain('checked');
  });

  it('shows the store limit and a missing store login', () => {
    const limited = consent({ storeLimit: { websites: ['base'], storeViews: [] } });
    expect(limited).toContain('Only these websites');
    expect(limited).not.toContain('Only these store views');
    const href = '/account/workspaces/harbor-lane/login';
    for (const state of ['none', 'ended'] as const)
      expect(consent({ personalLogin: { state, href } })).toContain(`href="${href}"`);
    expect(consent({ personalLogin: { state: 'valid', href } })).not.toContain(href);
  });
});

describe('error pages', () => {
  const codes: ui.OAuthPageError[] = [
    'invalid_request',
    'invalid_client',
    'invalid_redirect_uri',
    'client_disabled',
    'self_registration_off',
    'request_expired',
    'device_cap',
    'rate_limited',
    'access_denied',
  ];
  const page = (props: ui.OAuthErrorPageProps): string => ui.oauthErrorPage(props);

  it('have their own text for every code', () => {
    const pages = codes.map((code) => page({ code }));
    for (const html of pages) expectSafe(html);
    expect(new Set(pages).size).toBe(codes.length);
    expect(page({ code: 'device_cap' })).toContain('href="/account/devices"');
  });

  it('link back to the app only at an address an app can have', () => {
    for (const href of [
      'https://app.example/cb?error=access_denied',
      'http://127.0.0.1:9999/cb',
      'http://[::1]/cb',
      'com.example.app:/cb',
    ])
      expect(page({ code: 'access_denied', returnTo: { href, label: 'the app' } })).toContain(
        `href="${href.replace(/&/g, '&amp;')}"`,
      );
    for (const href of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,x',
      'file:///etc/passwd',
      'http://evil.example/cb',
      '//evil.example',
      ' https://app.example/',
      HOSTILE,
    ])
      expect(page({ code: 'access_denied', returnTo: { href, label: 'the app' } })).not.toContain(
        'Return to',
      );
  });
});

describe('apps page', () => {
  const admin = { name: 'A', role: 'admin', csrf: 'c' };

  it('gives owners the forms and admins none', () => {
    const html = render('appsPage');
    expect(html).toContain('action="/admin/apps/a/disable"');
    expect(html).toContain('action="/admin/apps/b/enable"');
    expect(html).toContain('action="/admin/apps/settings"');
    expect(html).toContain('name="selfRegistrationWas" value="on"');
    expect(html).toMatch(/name="selfRegistration" value="true" checked/);
    expect(html).toMatch(/name="confirm" value="yes" required/);
    const seen = render('appsPage', { user: admin });
    expect(seen).not.toContain('action="/admin/apps');
    expect(seen).toContain('Only an owner');
  });

  it('says how to switch it on only while it is off', () => {
    expect(render('appsPage')).toContain('SAB_OAUTH=true');
    expect(render('appsPage', { served: true })).not.toContain('SAB_OAUTH=true');
    expect(render('appsPage', { clientHosts: [] })).toContain('any public host');
  });

  it('is in the menu of admins', () => {
    expect(ui.NAV_ITEMS.find((i) => i.href === '/admin/apps')?.minRole).toBe('admin');
  });
});

describe('the account pages', () => {
  it('connect by signing in first, only when the server offers it', () => {
    const at = { created: undefined, mcpUrl: 'https://team.example/w/shop/mcp' };
    const on = render('connectPage', at);
    expect(on.indexOf('id="by-sign-in"')).toBeGreaterThan(-1);
    expect(on.indexOf('id="by-sign-in"')).toBeLessThan(on.indexOf('id="new-token"'));
    expect(render('connectPage', { ...at, oauth: false })).not.toContain('by-sign-in');
    expect(render('connectPage')).not.toContain('by-sign-in');
  });

  it('mark the devices and tokens of approved apps', () => {
    expect(render('devicesPage')).toContain('approved app');
    expect(render('tokensPage')).toContain('approved app');
  });
});
