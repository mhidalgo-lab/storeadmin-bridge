// SPDX-License-Identifier: Apache-2.0
export const BIDI = '\u202E\u200B\u2066';
export const HOSTILE = `<script>alert(1)</script>"'><img src=x onerror=alert(2)> javascript:alert(3) ${BIDI}`;

/** What the panel's CSP and our rules forbid, as assertions on a rendered page. */
/** `wayBack`: the one address of an app that the page may lead to. */
export function expectSafe(markup: string, wayBack?: string): void {
  // Text and attribute values are escaped, so a `<` in the markup always starts a tag.
  for (const tag of markup.replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '').match(/<[a-zA-Z][^>]*>/g) ??
    []) {
    const name = /^<([a-zA-Z0-9]+)/.exec(tag)?.[1]?.toLowerCase() ?? '';
    if (['style', 'iframe', 'object', 'embed', 'base', 'frame', 'img'].includes(name))
      throw new Error(`<${name}>`);
    if (name === 'script' && !/\ssrc="\/assets\//.test(tag)) throw new Error('inline <script>');
    const attrs = tag.replace(/"[^"]*"/g, '""');
    if (/\sstyle[\s=>]/i.test(attrs)) throw new Error('style attribute');
    if (/\son[a-z]+[\s=>]/i.test(attrs)) throw new Error('event handler attribute');
    for (const [, url] of tag.matchAll(/\s(?:href|src|action|formaction)="([^"]*)"/g))
      if (url !== wayBack && !/^(?:#|\/(?![/\\]))/.test(url ?? ''))
        throw new Error(`link outside the origin: ${url}`);
  }
  if (/<script[^>]*>[^<]/i.test(markup)) throw new Error('script with a body');
  if (/<script>alert|<img /.test(markup.replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '')))
    throw new Error('unescaped markup');
  for (const form of markup.match(/<form[\s\S]*?<\/form>/g) ?? []) {
    const post = /^<form[^>]*method="post"/.test(form);
    if (post !== form.includes('name="_csrf"')) throw new Error('CSRF field');
  }
  if (/[\u202E\u200B\u2066]/.test(markup.replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '')))
    throw new Error('hidden characters not written out');
}
