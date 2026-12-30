// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  cookieNameFor,
  csrfMatches,
  csrfTokenFor,
  generateMasterKey,
  isRecentAuth,
  loadKeyring,
  openSigninState,
  parseSessionCookie,
  RECENT_AUTH_WINDOW_MS,
  SIGNIN_STATE_TTL_MS,
  type SigninState,
  sealSigninState,
  signinCookieNameFor,
} from '../../src/index.ts';

const K1 = generateMasterKey(1);
const K2 = generateMasterKey(2);
const NOW = 1_800_000_000_000;

const STATE: SigninState = {
  provider: 'oidc',
  state: 'state-value-0123456789',
  nonce: 'nonce-value',
  verifier: 'plainverifiervalue',
  returnTo: '/account',
  reauth: false,
};
const CALLBACK = { provider: 'oidc', state: STATE.state };

describe('sealed sign-in state', () => {
  it('round-trips under the current master key', async () => {
    const ring = await loadKeyring({ current: K1 });
    const text = await sealSigninState(ring, STATE, NOW);
    expect(text).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(await openSigninState(ring, text, CALLBACK, NOW)).toEqual(STATE);
    // a second keyring from the same key derives the same state key
    expect(await openSigninState(await loadKeyring({ current: K1 }), text, CALLBACK, NOW)).toBeDefined();
  });

  it('refuses the state of another provider, and another or no state value', async () => {
    const ring = await loadKeyring({ current: K1 });
    const text = await sealSigninState(ring, STATE, NOW);
    for (const callback of [
      { ...CALLBACK, provider: 'google' },
      { ...CALLBACK, state: 'another-state' },
      { ...CALLBACK, state: '' },
      { ...CALLBACK, state: null },
    ])
      expect(await openSigninState(ring, text, callback, NOW), JSON.stringify(callback)).toBeUndefined();
  });

  it('does not show its content, and seals the same state differently each time', async () => {
    const ring = await loadKeyring({ current: K1 });
    const a = await sealSigninState(ring, STATE, NOW);
    const b = await sealSigninState(ring, STATE, NOW);
    expect(a).not.toBe(b);
    expect(atob(a.split('.')[2]?.replace(/-/g, '+').replace(/_/g, '/') ?? '')).not.toContain(STATE.verifier);
  });

  it('expires after ten minutes, also when replayed', async () => {
    const ring = await loadKeyring({ current: K1 });
    const text = await sealSigninState(ring, STATE, NOW);
    expect(SIGNIN_STATE_TTL_MS).toBe(600_000);
    expect(await openSigninState(ring, text, CALLBACK, NOW + 599_999)).toBeDefined();
    expect(await openSigninState(ring, text, CALLBACK, NOW + 600_000)).toBeUndefined();
  });

  it('refuses tampering, another key, truncation and garbage without throwing', async () => {
    const ring = await loadKeyring({ current: K1 });
    const other = await loadKeyring({ current: K2 });
    const text = await sealSigninState(ring, STATE, NOW);
    const [v, iv, ct] = text.split('.') as [string, string, string];
    const flip = (s: string): string => `${s.startsWith('A') ? 'B' : 'A'}${s.slice(1)}`;
    for (const bad of [
      `${v}.${iv}.${flip(ct)}`,
      `${v}.${flip(iv)}.${ct}`,
      `v1.${iv}.${ct.slice(0, 10)}`,
      `v9.${iv}.${ct}`,
      '',
      'v1..',
      'x'.repeat(100),
      `${v}.${iv}.${ct}.extra`,
      `v1.AAAAAAAAAAAAAAAA.${'A'.repeat(5000)}`,
    ])
      expect(await openSigninState(ring, bad, CALLBACK, NOW), bad.slice(0, 30)).toBeUndefined();
    expect(await openSigninState(other, text, CALLBACK, NOW)).toBeUndefined();
    expect(await openSigninState(ring, undefined, CALLBACK, NOW)).toBeUndefined();
  });

  it('opens state sealed under a previous key while it is still configured', async () => {
    const text = await sealSigninState(await loadKeyring({ current: K1 }), STATE, NOW);
    const rotated = await loadKeyring({ current: K2, previous: K1 });
    expect(await openSigninState(rotated, text, CALLBACK, NOW)).toEqual(STATE);
    expect((await sealSigninState(rotated, STATE, NOW)).startsWith('v2.')).toBe(true);
    expect(await openSigninState(await loadKeyring({ current: K2 }), text, CALLBACK, NOW)).toBeUndefined();
  });

  it('names its cookie by whether the address is https', () => {
    expect(signinCookieNameFor(true)).toBe('__Host-sab_signin');
    expect(signinCookieNameFor(false)).toBe('sab_signin');
    expect(cookieNameFor(true)).toBe('__Host-sab_session');
    expect(cookieNameFor(false)).toBe('sab_session');
  });
});

describe('session cookie and CSRF helpers', () => {
  const secret = 'S'.repeat(43);
  it('parses only <ses_id>.<43 base64url>', () => {
    const id = `ses_${'a'.repeat(26)}`;
    expect(parseSessionCookie(`${id}.${secret}`)).toEqual({ id, secret });
    for (const bad of [
      undefined,
      '',
      id,
      `${id}.`,
      `${id}.short`,
      `usr_${'a'.repeat(26)}.${secret}`,
      `ses_${'A'.repeat(26)}.${secret}`,
      `${id}.${secret}x`,
      `${id}.${secret}.${secret}`,
      `${'x'.repeat(200)}`,
    ])
      expect(parseSessionCookie(bad), String(bad)).toBeNull();
  });

  it('derives the CSRF token from the secret and compares it', async () => {
    const t = await csrfTokenFor(secret);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(t).not.toContain(secret);
    expect(await csrfTokenFor(secret)).toBe(t);
    expect(await csrfTokenFor('T'.repeat(43))).not.toBe(t);
    expect(await csrfMatches(secret, t)).toBe(true);
    for (const bad of [undefined, null, '', t.slice(1), `${t}x`, await csrfTokenFor('T'.repeat(43))])
      expect(await csrfMatches(secret, bad)).toBe(false);
  });

  it('calls a sign-in recent for under ten minutes', () => {
    expect(RECENT_AUTH_WINDOW_MS).toBe(600_000);
    expect(isRecentAuth(NOW, NOW)).toBe(true);
    expect(isRecentAuth(NOW, NOW + 599_999)).toBe(true);
    expect(isRecentAuth(NOW, NOW + 600_000)).toBe(false);
    expect(isRecentAuth(NOW + 1, NOW)).toBe(false); // from the future
  });
});
