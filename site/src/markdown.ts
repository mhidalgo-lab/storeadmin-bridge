// SPDX-License-Identifier: Apache-2.0
// The text changes the pages of docs/ need to work as a site. They stay written for GitHub: nothing here is a second
// copy of the text. Code is never touched.
import { posix } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { BASE } from './paths.ts';

/** Calls `edit` for every line outside fenced code blocks. */
function outsideFences(markdown: string, edit: (line: string) => string): string {
  let fence: string | undefined;
  return markdown
    .split('\n')
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== undefined) {
        if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
        return line;
      }
      if (marker !== undefined) {
        fence = marker;
        return line;
      }
      return edit(line);
    })
    .join('\n');
}

const fenceAt = (markdown: string, at: number): string | undefined => {
  const [, marker, rest = ''] = /^[ \t]*(`{3,}|~{3,})([^\n]*)/.exec(markdown.slice(at)) ?? [];
  // A backtick fence has no backtick after it: "```a```" is a code span.
  return marker?.startsWith('`') && rest.includes('`') ? undefined : marker;
};

/** The end of the line `at` is in, after its newline. */
const lineEnd = (markdown: string, at: number): number => {
  const end = markdown.indexOf('\n', at);
  return end === -1 ? markdown.length : end + 1;
};

/** Where the code span opened by the backticks at `at` ends, if it closes within its paragraph. */
function spanEnd(markdown: string, at: number, width: number): number | undefined {
  const rest = markdown.slice(at + width);
  const paragraph = rest.slice(0, /\n[ \t]*\n|\n[ \t]*(`{3,}|~{3,})/.exec(rest)?.index);
  for (const run of paragraph.matchAll(/`+/g))
    if (run[0].length === width) return at + width + run.index + width;
  return undefined;
}

interface Node {
  readonly type: string;
  readonly position?:
    | { start: { offset?: number | undefined }; end: { offset?: number | undefined } }
    | undefined;
  readonly children?: readonly Node[];
}

/**
 * Where the code is, as offsets: fenced and indented blocks, also inside a quote or a list, and code spans, also over
 * several lines. Asked of the parser GitHub's Markdown follows: a pattern over lines misses most of these.
 */
function codeRanges(markdown: string): [from: number, to: number][] {
  const ranges: [number, number][] = [];
  const walk = (node: Node): void => {
    if (node.type === 'code' || node.type === 'inlineCode')
      ranges.push([node.position?.start.offset as number, node.position?.end.offset as number]);
    node.children?.forEach(walk);
  };
  walk(fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  return ranges;
}

/**
 * Removes HTML comments: the site renders with raw HTML off, where a comment would show as text. Fenced blocks and
 * code spans keep theirs, and a "<!--" that never closes is text unless it starts its line, as on GitHub.
 */
export function stripComments(markdown: string): string {
  let out = '';
  let at = 0;
  const code = codeRanges(markdown);
  const keep = (end: number): void => {
    out += markdown.slice(at, end);
    at = end;
  };
  while (at < markdown.length) {
    // Indented code and fences in a quote, which the patterns below do not see.
    const inCode = code.find(([from, to]) => at >= from && at < to);
    if (inCode !== undefined) {
      keep(inCode[1]);
      continue;
    }
    const fence = at === 0 || markdown[at - 1] === '\n' ? fenceAt(markdown, at) : undefined;
    if (fence !== undefined) {
      keep(lineEnd(markdown, at));
      while (at < markdown.length) {
        const end = lineEnd(markdown, at);
        const line = markdown.slice(at, end).trim();
        keep(end);
        if (line.startsWith(fence) && line === (fence[0] as string).repeat(line.length)) break;
      }
    } else if (markdown[at] === '\\') {
      keep(Math.min(at + 2, markdown.length));
    } else if (markdown[at] === '`') {
      const width = (/^`+/.exec(markdown.slice(at)) as RegExpExecArray)[0].length;
      keep(spanEnd(markdown, at, width) ?? at + width);
    } else if (markdown.startsWith('<!--', at)) {
      const close = markdown.indexOf('-->', at + 4);
      const startsLine = markdown.slice(markdown.lastIndexOf('\n', at) + 1, at).trim() === '';
      if (close === -1 && !startsLine) keep(at + 4);
      else {
        const end = close === -1 ? markdown.length : close + 3;
        out += markdown.slice(at, end).replace(/[^\n]/g, '');
        at = end;
      }
    } else keep(at + 1);
  }
  return out;
}

/**
 * Front matter configures the site: it can add elements to the head of a page or replace its layout. Only the
 * generator writes it, and a page of docs/ that starts with its own stops the build. Check the text that will be
 * written.
 */
export function refuseFrontMatter(source: string, staged: string): string {
  if (/^\s*---/.test(staged))
    throw new Error(`${source}: a page may not start with "---" (front matter is refused, docs/dev/site.md)`);
  return staged;
}

/** A plain title inside a Markdown link. */
export const escapeMarkdown = (text: string): string => text.replace(/[\\`*_[\]<>&]/g, '\\$&');

/** The address of a page, as the site writes it: `guide/a.md` is `<base>guide/a.html`. */
export function pageUrl(page: string): string {
  const slug = page.replace(/\.md$/, '').replace(/(^|\/)index$/, '');
  return slug === '' ? BASE : `${BASE}${slug}.html`;
}

/** The anchors GitHub gives the headings of a file. */
export function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  outsideFences(markdown, (line) => {
    const heading = /^ {0,3}#{1,6} (.+?)\s*#*$/.exec(line)?.[1];
    if (heading === undefined) return line;
    const slug = githubSlug(heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'));
    let anchor = slug;
    for (let n = 1; anchors.has(anchor); n++) anchor = `${slug}-${n}`;
    anchors.add(anchor);
    return line;
  });
  return anchors;
}

/** Gives every link and image target outside code to `map`. */
export function mapLinks(markdown: string, map: (target: string, image: boolean) => string): string {
  const code = codeRanges(markdown);
  return markdown.replace(/\]\(([^()\s]+)\)/g, (whole, target: string, at: number) => {
    if (code.some(([from, to]) => at >= from && at < to)) return whole;
    const opening = markdown.lastIndexOf('[', at);
    return `](${map(target, opening > 0 && markdown[opening - 1] === '!')})`;
  });
}

export interface LinkContext {
  /** The source file, relative to the repository root. */
  readonly source: string;
  /** The page it becomes, relative to the site root. */
  readonly page: string;
  /** Repository path of a source file or folder to the page it became. */
  readonly pageOf: ReadonlyMap<string, string>;
  /** What the path is in the repository, or undefined if it is not there. */
  readonly kind: (path: string) => 'file' | 'dir' | undefined;
  readonly github: string;
  /** Called for an image, which has to be copied next to the pages. */
  readonly image?: (path: string) => string;
}

const relative = (from: string, to: string): string => {
  const path = posix.relative(posix.dirname(from), to);
  return path.startsWith('.') ? path : `./${path}`;
};

/**
 * A relative link of a repository file, as the site has to write it: to the page when the target is one, else to the
 * file on GitHub. A target that does not exist is an error.
 */
export function siteLink(target: string, context: LinkContext, image = false): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) return target;
  const [path = '', anchor] = target.split('#', 2);
  const hash = anchor === undefined ? '' : `#${anchor}`;
  const file = posix.normalize(posix.join(posix.dirname(context.source), path)).replace(/\/$/, '');
  const kind = file.startsWith('..') ? undefined : context.kind(file);
  if (kind === undefined) throw new Error(`${context.source}: the link "${target}" points at nothing`);
  const page = context.pageOf.get(file);
  if (page !== undefined) return `${pageUrl(page)}${hash}`;
  if (image && context.image !== undefined) return relative(context.page, context.image(file));
  return `${context.github}/${kind === 'dir' ? 'tree' : 'blob'}/main/${file}${hash}`;
}

/** The anchor GitHub gives a heading, so that one link works in both places. */
export function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** The first level-one heading, as plain text. */
export function titleOf(markdown: string, fallback: string): string {
  let title: string | undefined;
  outsideFences(markdown, (line) => {
    title ??= /^# (.+)$/.exec(line)?.[1];
    return line;
  });
  return (title ?? fallback).replace(/`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
}

/**
 * The first level-one heading and the rest. The theme writes the title itself, above the page, so it is taken out of
 * the text.
 */
export function splitTitle(markdown: string, fallback: string): { title: string; body: string } {
  let found = false;
  const body = outsideFences(markdown, (line) => {
    if (found || !line.startsWith('# ')) return line;
    found = true;
    return '';
  });
  return { title: titleOf(markdown, fallback), body: body.replace(/^\n+/, '') };
}
