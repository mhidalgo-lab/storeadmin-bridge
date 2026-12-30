// SPDX-License-Identifier: Apache-2.0
// A component tree as a full document. Characters a person cannot see are written out here, once for every page, by
// the rule of core: no screen can forget it.
import { forTerminal } from '@storeadmin-bridge/core';
import type { JSX } from 'hono/jsx/jsx-runtime';

const TEXTAREA_RE = /(<textarea[^>]*>[\s\S]*?<\/textarea>)/;

/**
 * Data is escaped, so no real tag starts with `<U+`: the marks of `forTerminal` can be escaped afterwards. A textarea
 * is left as it is, because its text is sent back and must stay what was reviewed; the only one with data is hidden.
 */
const writtenOut = (html: string): string =>
  html
    .split(TEXTAREA_RE)
    .map((part, i) => (i % 2 === 1 ? part : forTerminal(part).replace(/<(U\+[0-9A-F]{4,6})>/g, '&lt;$1&gt;')))
    .join('');

export function renderPage(node: JSX.Element): string {
  const out = (node as unknown as { toString(): string | Promise<string> }).toString();
  if (typeof out !== 'string') throw new TypeError('panel components must render synchronously');
  return `<!doctype html>${writtenOut(out)}`;
}
