// SPDX-License-Identifier: Apache-2.0
// Answers, cookies and return paths of the panel.

export function html(body: string, status = 200, cookies: readonly string[] = []): Response {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(body, { status, headers });
}

export function redirect(location: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({ location });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 303, headers });
}

/** The first cookie of that name. */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get('cookie');
  if (header === null || header.length > 65_536) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** `SameSite=Lax`, because the way back from the provider is a navigation from another site. */
export const setCookie = (name: string, value: string, secure: boolean, maxAgeSeconds: number): string =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}${secure ? '; Secure' : ''}`;

export const clearCookie = (name: string, secure: boolean): string => setCookie(name, '', secure, 0);

/** Another site cannot start a sign-in. Browsers send the header; one that does not is old and let through. */
export const ownNavigation = (site: string | null): boolean =>
  site === null || site === 'same-origin' || site === 'none';

const MAX_RETURN = 500;
/**
 * The one longer address: the request of an app that a person without a session came with (ADR-0020). Sealed, it still
 * fits a cookie of 4096 bytes.
 */
const MAX_AUTHORIZE_RETURN = 2048;
const AUTHORIZE = '/oauth/authorize?';

/**
 * A page of the panel, or the authorization request of an app, to go on to; else the fallback: never another site, the
 * admin API or a sign-in route.
 */
export function safeReturn(value: string | null | undefined, fallback = '/account'): string {
  if (!value) return fallback;
  const authorize = value.startsWith(AUTHORIZE);
  const max = authorize ? MAX_AUTHORIZE_RETURN : MAX_RETURN;
  if (value.length > max) return fallback;
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\p{Cc}]/u.test(value)) return fallback;
  let url: URL;
  let path: string;
  try {
    url = new URL(value, 'https://panel.invalid');
    // As the router reads it: `%61pi` is `api`.
    path = decodeURIComponent(url.pathname);
  } catch {
    return fallback;
  }
  if (url.origin !== 'https://panel.invalid') return fallback;
  // Nor the way back from Adobe: its code belongs to one session, and in no other address.
  const panel =
    /^\/(?:account|admin)(?:\/|$)/.test(path) && !/^\/(?:admin\/api|account\/adobe)(?:\/|$)/.test(path);
  if (authorize ? url.pathname !== '/oauth/authorize' : !panel) return fallback;
  // Encoding makes it longer, and it has to fit the state cookie.
  const out = `${url.pathname}${url.search}`;
  return out.length > max ? fallback : out;
}

const enc = new TextEncoder();

/** 32 random bytes, or the SHA-256 of a text, as base64url. */
export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export async function sha256Url(text: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}
