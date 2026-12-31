// SPDX-License-Identifier: Apache-2.0
// The one gate every `href` and `action` built from data passes through.

/**
 * Same-origin path for `href` / `action`: starts with one `/`, no backslash, printable ASCII. Anything else throws, so a
 * component can never emit `javascript:`, `//host` or another origin, whatever a caller passes.
 */
export function localHref(path: string): string {
  if (!/^\/(?![/\\])[!-~]*$/.test(path) || path.includes('\\')) {
    throw new TypeError('panel links must be same-origin paths');
  }
  return path;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Schemes a browser or an operating system runs: never a way back to an app. */
const RUN_SCHEMES = new Set(
  'about blob chrome data file filesystem ftp intent javascript mailto sms tel vbscript view-source ws wss'
    .split(' ')
    .map((s) => `${s}:`),
);

/**
 * The one link that may leave this origin: the way back to an app, at its verified redirect address (ADR-0020).
 * `https`, `http` to this computer, or the scheme of a native app. Anything else gives no link.
 */
export function appReturnHref(href: string): string | undefined {
  if (!/^[a-z][a-z0-9+.-]*:[!-~]*$/i.test(href)) return undefined;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname) ? href : undefined;
  return RUN_SCHEMES.has(url.protocol) ? undefined : href;
}
