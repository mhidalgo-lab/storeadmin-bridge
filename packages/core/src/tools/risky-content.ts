// SPDX-License-Identifier: Apache-2.0
// What a new text brings that can act in a page: a person confirms it with a box of its own (ADR-0023). It looks for too
// much rather than too little: a false alarm costs one tick, a miss puts code into the storefront.

interface Kind {
  /** Our words. */
  readonly what: string;
  readonly find: (text: string) => readonly string[];
}

const all =
  (re: RegExp) =>
  (text: string): string[] =>
    text.match(re) ?? [];

const KINDS: readonly Kind[] = [
  {
    what: 'a script',
    find: all(/<script\b[\s\S]*?(?:<\/script\s*>|$)|(?:javascript|vbscript):[^"'<>]*/gi),
  },
  { what: 'a frame or embedded object', find: all(/<(?:iframe|frame|object|embed|applet)\b[^>]*>?/gi) },
  {
    what: 'an event handler',
    // Only in a text with tags: "on sale = good" in plain words is none.
    find: (text) =>
      /<[a-z]/i.test(text) ? all(/(?<=[\s/"'])on[a-z]{3,}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi)(text) : [],
  },
  { what: 'a template directive ({{...}})', find: all(/\{\{[\s\S]*?(?:\}\}|$)/g) },
];

/** As a browser reads it: references to characters resolved, and nothing hidden inside `javascript:`. */
const plain = (text: string): string =>
  text
    .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));?/gi, (m, hex: string | undefined, dec: string) => {
      const n = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);
      return n <= 0x10ffff ? String.fromCodePoint(n) : m;
    })
    .replace(/&colon;/gi, ':')
    .replace(/&(?:tab|newline);/gi, '')
    .replace(/(?<=[a-z])[\t\r\n]+(?=[a-z]*(?:script)?:)/gi, '');

/** Our words for each kind of which `after` holds something that `before` did not. */
export function riskyContent(before: string, after: string): string[] {
  const [old, now] = [plain(before), plain(after)];
  return KINDS.flatMap(({ what, find }) => {
    const known = new Map<string, number>();
    for (const x of find(old)) known.set(x, (known.get(x) ?? 0) + 1);
    const added = find(now).some((x) => {
      const n = known.get(x) ?? 0;
      known.set(x, n - 1);
      return n <= 0;
    });
    return added ? [what] : [];
  });
}
