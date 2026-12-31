// SPDX-License-Identifier: Apache-2.0
// What in a new text could run in a shopper's browser or be filled in by the store, and was not there before. The person
// who approves a change to content gets a box of its own for it (ADR-0023). This is not a sanitiser and blocks nothing:
// it errs on the side of one box too many. So it reads the text with patterns instead of as a browser would, where a
// difference between the two would hide something.

import { decodeEntities } from '../output/text.ts';

/** A quoted or unquoted attribute value. An open quote takes the rest: a browser may read on. */
const VALUE = String.raw`(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)`;
/** From the name of a tag to its end. Quotes count only where a value begins, as in a browser. */
const REST_OF_TAG = String.raw`(?:=\s*"[^"]*"|=\s*'[^']*'|[^>=]|=(?!\s*["']))*(?:>|=[\s\S]*|$)`;
/** Browsers drop tabs and line breaks inside an address. */
const spelled = (word: string): string => [...word].join(String.raw`[\t\n\r\0]*`);

/** A kind of thing, and the patterns that find it. */
const KINDS: ReadonlyArray<readonly [words: string, patterns: readonly RegExp[]]> = [
  [
    'a script',
    [
      // With its body: another body is another script.
      /<script\b[\s\S]*?(?:<\/script[\s/]*>|$)/gi,
      // An address that runs code, wherever it stands.
      new RegExp(String.raw`(?:${spelled('javascript')}|${spelled('vbscript')})[\t\n\r\0]*:[^"'<>]*`, 'gi'),
      // In an attribute also with what follows a quote inside it, and a page given as data.
      new RegExp(
        String.raw`(?:=|url\()\s*["']?[\0-\x20]*(?:${spelled('javascript')}|${spelled('vbscript')}|${spelled('data')}[\t\n\r\0]*:[\t\n\r\0]*${spelled('text/html')})[\t\n\r\0]*(?::|(?<=html))[^"'>]*(?:["'][^>]*)?`,
        'gi',
      ),
      // The store starts scripts of its own from these.
      new RegExp(String.raw`(?<=[\s"'/])(?:data-mage-init|data-bind)\s*=\s*${VALUE}`, 'gi'),
    ],
  ],
  [
    'a frame or embedded object',
    [
      new RegExp(`<(?:iframe|frame|frameset|object|embed|applet|portal)\\b${REST_OF_TAG}`, 'gi'),
      new RegExp(String.raw`(?<=[\s"'/])srcdoc\s*=\s*${VALUE}`, 'gi'),
    ],
  ],
  [
    'an event handler',
    [
      // `<svg/onload=…>` and `"onerror=…` need no space before the name.
      new RegExp(String.raw`(?<=[\s"'/])on[a-z]{2,}\s*=\s*${VALUE}`, 'gi'),
      // SVG can set a handler or an address from another element.
      /(?<=[\s"'/])attributeName\s*=\s*["']?\s*(?:on[a-z]+|(?:xlink:)?href)[\s\S]*?(?:>|$)/gi,
    ],
  ],
  ['a template directive ({{...}})', [/\{\{[\s\S]*?(?:\}\}|$)/g]],
];

const count = (text: string, pattern: RegExp): Map<string, number> => {
  const found = new Map<string, number>();
  for (const [item] of text.matchAll(pattern)) found.set(item, (found.get(item) ?? 0) + 1);
  return found;
};

/** The ways a text is read: as written, with entities decoded, and without what is commented out. */
const VIEWS: ReadonlyArray<(text: string) => string> = [
  (t) => t,
  // Also numbers without the semicolon, and the names that can spell an address, which browsers accept too.
  (t) =>
    decodeEntities(
      t
        .replace(/&#([xX]0*[0-9a-fA-F]{1,6}|0*[0-9]{1,7});?/g, '&#$1;')
        .replace(/&colon;/gi, ':')
        .replace(/&tab;/gi, '\t')
        .replace(/&newline;/gi, '\n'),
    ),
  (t) => t.replace(/<!--[\s\S]*?(?:-->|$)/g, ''),
];

/** Our words for each kind of thing in `after` that `before` does not have. Empty when there is nothing new. */
export function riskyContent(before: string, after: string): string[] {
  return KINDS.filter(([words, patterns]) =>
    VIEWS.some((view) => {
      const [was, is] = [view(before), view(after)];
      // Without a tag there is nothing a handler could be on: "online = true" in plain words is none.
      if (words === 'an event handler' && !/<[a-z]/i.test(is)) return false;
      return patterns.some((pattern) => {
        const had = count(was, pattern);
        return [...count(is, pattern)].some(([item, n]) => n > (had.get(item) ?? 0));
      });
    }),
  ).map(([words]) => words);
}
