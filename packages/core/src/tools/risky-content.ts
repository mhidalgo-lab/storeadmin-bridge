// SPDX-License-Identifier: Apache-2.0
// What in a new text could run in a shopper's browser, lead shoppers elsewhere or be filled in by the store, and was not
// there before. The person who approves a change to content gets a box of its own for it (ADR-0023). This is not a
// sanitiser and blocks nothing: it errs on the side of one box too many. So it reads the text with patterns instead of as
// a browser would, where a difference between the two would hide something. No pattern may scan the same characters twice
// from many places: a text can have 100,000 of them.

import { decodeEntities } from '../output/text.ts';

/** White space inside a tag. Fewer characters than `\s`: a browser reads on over the others. */
const WS = String.raw`[\t\n\f\r ]`;
/** A quoted or unquoted attribute value. An open quote takes the rest: a browser may read on. */
const VALUE = String.raw`(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\t\n\f\r >]*)`;
/** From the name of a tag to its end. Quotes count only where a value begins, as in a browser. */
const REST_OF_TAG = String.raw`(?:=${WS}*"[^"]*"|=${WS}*'[^']*'|[^>=]|=(?!${WS}*["']))*(?:>|=[\s\S]*|$)`;
/** Where the name of an attribute can begin: `<svg/onload=…>` and `"onerror=…` need no space before it. */
const NAME_AT = String.raw`(?<=[\s"'/])`;
/** Browsers drop tabs and line breaks inside an address. */
const spelled = (word: string): string => [...word].join(String.raw`[\t\n\r\0]*`);

type Find = (text: string) => string[];
const all =
  (pattern: RegExp): Find =>
  (text) =>
    Array.from(text.matchAll(pattern), ([item]) => item);
const tag = (names: string): Find => all(new RegExp(`<(?:${names})\\b${REST_OF_TAG}`, 'gi'));
const attribute = (names: string): Find =>
  all(new RegExp(`${NAME_AT}(?:${names})${WS}*=${WS}*${VALUE}`, 'gi'));

const ANY_VALUE = new RegExp(`=${WS}*${VALUE}`, 'g');
const RUNS_CODE = /^(?:javascript|vbscript|data:text\/html)/i;
/** Attribute values, whole, that are an address which runs code. */
const codeAddresses: Find = (text) =>
  all(ANY_VALUE)(text).filter((item) =>
    RUNS_CODE.test(readable(item).replace(/^=[\0-\x20]*["']?|[\0-\x20]/g, '')),
  );

const HANDLER = 'an event handler';

/** A kind of thing, and what finds it. */
const KINDS: ReadonlyArray<readonly [words: string, finds: readonly Find[]]> = [
  [
    'a script',
    [
      // With its body: another body is another script.
      all(/<script\b[\s\S]*?(?:<\/script[\s/]*>|$)/gi),
      codeAddresses,
      // Such an address anywhere else: in a style, or where a quote left open hides that it is in an attribute.
      all(
        new RegExp(
          String.raw`(?:(?:${spelled('javascript')}|${spelled('vbscript')})[\t\n\r\0]*:|${spelled('data:text/html')})[^"'<>]*`,
          'gi',
        ),
      ),
      // The store starts scripts of its own from these.
      attribute('data-mage-init|data-bind'),
    ],
  ],
  [
    'a frame or embedded object',
    [tag('iframe|frame|frameset|object|embed|applet|portal'), attribute('srcdoc')],
  ],
  [
    HANDLER,
    [
      attribute('on[a-z]{2,}'),
      // The same in the words of Alpine.js, which some storefront themes run.
      attribute(String.raw`x-(?:data|init|html|effect|on|bind|if|for)[\w:.-]*|[@:][a-z][\w:.-]*`),
      // SVG can set a handler or an address from another element.
      all(
        new RegExp(
          `${NAME_AT}attributeName${WS}*=${WS}*(?:["']${WS}*)?(?:on[a-z]+|(?:xlink:)?href)[\\s\\S]*?(?:>|$)`,
          'gi',
        ),
      ),
    ],
  ],
  [
    'a form, a redirect, a base address or an outside style sheet',
    [tag('form|base|meta|link'), attribute('formaction'), all(/@import\b[^;<]*/gi)],
  ],
  [
    'a template directive ({{...}})',
    // Not for an image or a page of the store itself, which every editor writes.
    [
      all(
        /\{\{(?!(?:media url|store (?:url|direct_url))=(?:"[\w/. -]*"|'[\w/. -]*'|&quot;[\w/. -]*&quot;|[\w/.-]*)\}\})[\s\S]*?(?:\}\}|$)/g,
      ),
    ],
  ],
];

const count = (items: readonly string[]): Map<string, number> => {
  const found = new Map<string, number>();
  for (const item of items) found.set(item, (found.get(item) ?? 0) + 1);
  return found;
};

/** Entities decoded, also numbers without the semicolon or with zeros before them, and the names that can spell an address. */
const readable = (text: string): string =>
  decodeEntities(
    text
      .replace(/&#([xX])0*([0-9a-fA-F]{1,6});?/g, '&#$1$2;')
      .replace(/&#0*([0-9]{1,7});?/g, '&#$1;')
      .replace(/&colon;/gi, ':')
      .replace(/&tab;/gi, '\t')
      .replace(/&newline;/gi, '\n'),
  );

/** The ways a text is read: as written, with entities decoded, and without what a browser takes for a comment. */
const VIEWS: ReadonlyArray<(text: string) => string> = [
  (t) => t,
  readable,
  (t) => t.replace(/<!--(?:-?>|[\s\S]*?(?:--!?>|$))/g, ''),
];

const HAS_TAG = /<[a-z]/i;

/** Our words for each kind of thing in `after` that `before` does not have. Empty when there is nothing new. */
export function riskyContent(before: string, after: string): string[] {
  return KINDS.filter(([words, finds]) =>
    VIEWS.some((view) => {
      const [was, is] = [view(before), view(after)];
      // Without a tag there is nothing a handler could be on: "online = true" in plain words is none, before or after.
      if (words === HANDLER && !HAS_TAG.test(is)) return false;
      const wasPlain = words === HANDLER && !HAS_TAG.test(was);
      return finds.some((find) => {
        const had = count(wasPlain ? [] : find(was));
        return [...count(find(is))].some(([item, n]) => n > (had.get(item) ?? 0));
      });
    }),
  ).map(([words]) => words);
}
