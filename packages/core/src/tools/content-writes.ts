// SPDX-License-Identifier: Apache-2.0
// Changing a CMS page or block (ADR-0023). Measured on the stores (docs/RESEARCH.md): a partial save keeps store views,
// layout and design, but a page saved without its identifier gets a new address made from its title. So the identifier
// and title that the store has are always sent with it.
import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import { noSuchRecord } from '../commerce/run.ts';
import { defineWriteOperation, type WriteOperation } from '../commerce/write-operation.ts';
import { ErrorCode, SabError } from '../errors.ts';
import type { Pack } from '../registry.ts';
import { defineStoreWriteTool, type StoreCall } from '../store-tool.ts';
import type { PreviewChange, WriteConfirmation } from '../writes/types.ts';
import type { WriteAccess } from './access.ts';
import { blocks, pages } from './content.ts';
import { riskyContent } from './risky-content.ts';
import { num, rowsIn, yes } from './shared.ts';

const textFields = {
  id: z.number().int().positive(),
  identifier: z.string(),
  title: z.string().optional(),
  content: z.string().optional(),
  active: z.boolean().optional(),
};

export const updatePageOperation: WriteOperation = defineWriteOperation({
  id: 'cms.page.update',
  write: 'PUT /V1/cmsPage/{id}',
  params: { id: { type: 'integer' } },
  body: z.strictObject({ page: z.strictObject(textFields) }),
  // Adobe Commerce as a Cloud Service has no REST for CMS (ADR-0022).
  platforms: ['self-managed'],
});
export const updateBlockOperation: WriteOperation = defineWriteOperation({
  id: 'cms.block.update',
  write: 'PUT /V1/cmsBlock/{id}',
  params: { id: { type: 'integer' } },
  body: z.strictObject({ block: z.strictObject(textFields) }),
  platforms: ['self-managed'],
});

const KINDS = {
  page: { read: pages, write: updatePageOperation, key: 'page_id', noun: 'page' },
  block: { read: blocks, write: updateBlockOperation, key: 'block_id', noun: 'block' },
} as const;
type Kind = keyof typeof KINDS;

/**
 * What the web service of the store refuses in any text (measured): a script element from its start to its end. In steps,
 * because one pattern for all of it would read a long text again from every `<script`. When any element is complete, the
 * first one is too.
 */
function hasWholeScript(text: string): boolean {
  let rest = text;
  for (const part of [/<script\b/i, />/, /<\/script/i, />/]) {
    const at = rest.search(part);
    if (at < 0) return false;
    rest = rest.slice(at + 1);
  }
  return true;
}
const MAX_REPLACEMENTS = 20;

const invalid = (message: string, hint?: string): SabError =>
  new SabError(ErrorCode.InputInvalid, message, hint === undefined ? {} : { hint });

interface Stored {
  readonly identifier: string;
  readonly title: string;
  readonly active: boolean;
  readonly content: string;
  readonly updated: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

async function stored(call: StoreCall, kind: Kind, id: number): Promise<Stored> {
  const { read, key } = KINDS[kind];
  const { rows } = rowsIn(
    await call.run(read, {
      fields: ['id', 'identifier', 'title', 'active', 'content', 'update_time'],
      filters: [{ field: key, condition: 'eq', value: id }],
      limit: 1,
    }),
  );
  const row: Row | undefined = rows[0];
  if (row === undefined || num(row['id']) !== id)
    throw noSuchRecord('search_content finds the ids of pages and blocks.');
  return {
    identifier: text(row['identifier']),
    title: text(row['title']),
    active: yes(row['active']),
    content: text(row['content']),
    updated: text(row['update_time']),
  };
}

interface Edit {
  readonly at: number;
  readonly find: string;
  readonly replace: string;
}

const occurrences = (where: string, what: string): number[] => {
  const found: number[] = [];
  for (let at = where.indexOf(what); at >= 0 && found.length < 100; at = where.indexOf(what, at + 1))
    found.push(at);
  return found;
};

const lineBreaks = (value: string, crlf: boolean): string => (crlf ? value.replace(/\n/g, '\r\n') : value);

/**
 * Each `find` exactly once in the text as it is stored, none over another: then what a person is shown is all that
 * changes. Arguments hold no carriage returns, so in a text with CRLF a line break stands for that.
 */
function replaced(
  content: string,
  replacements: ReadonlyArray<{ readonly find: string; readonly replace: string }>,
): { readonly content: string; readonly edits: readonly Edit[] } {
  const crlf = content.includes('\r\n');
  const edits = replacements.map(({ find, replace }, i): Edit => {
    let sought = lineBreaks(find, crlf);
    let found = occurrences(content, sought);
    if (found.length === 0 && sought !== find) {
      sought = find;
      found = occurrences(content, sought);
    }
    const at = found[0];
    if (at === undefined || found.length > 1)
      throw invalid(
        `Replacement ${i + 1}: its find text ${at === undefined ? 'is not in the content' : `is in the content ${found.length} times`}. Nothing was proposed.`,
        at === undefined
          ? 'Copy it exactly from get_content with format html. Invisible characters are not shown there.'
          : 'Take more of the text around it, so that it is there once.',
      );
    return { at, find: sought, replace: lineBreaks(replace, crlf) };
  });
  const ordered = [...edits].sort((a, b) => a.at - b.at);
  let out = '';
  let done = 0;
  for (const edit of ordered) {
    if (edit.at < done) throw invalid('Two replacements overlap. Put them into one.');
    out += content.slice(done, edit.at) + edit.replace;
    done = edit.at + edit.find.length;
  }
  return { content: out + content.slice(done), edits };
}

/** Characters shown on each side of a replacement, so that a person sees where it is. */
const AROUND = 40;
/** The text around an edit. A character of two units at its edge is left out whole. */
const around = (content: string, e: Edit): readonly [string, string] => [
  content.slice(Math.max(0, e.at - AROUND), e.at).replace(/^[\uDC00-\uDFFF]/, ''),
  content.slice(e.at + e.find.length, e.at + e.find.length + AROUND).replace(/[\uD800-\uDBFF]$/, ''),
];

/** A replaced text as an approval can hold it: without the carriage returns, which a note speaks of. */
const shown = (value: string): string => value.replaceAll('\r\n', '\n');

const updateContent = defineStoreWriteTool({
  name: 'update_content',
  title: 'Change a CMS page or block',
  description:
    'Change one CMS page or static block, such as the home page or a banner: replace parts of its text (`replacements`) or all of it (`content`), change its title, or switch it on or off. Find it with search_content and copy `find` from get_content with format html. Its address (identifier), store views and layout stay. Not for product texts. Not paged.',
  pack: 'content-writes',
  storeScope: 'hidden',
  planCost: 1,
  alternatives: true,
  needs: [pages, updatePageOperation, updateBlockOperation],
  input: {
    kind: z.enum(['page', 'block']).describe('page: has its own address. block: a piece used inside pages'),
    id: z.number().int().positive().describe('Id from search_content or get_content'),
    replacements: z
      .array(
        z.strictObject({
          find: z.string().min(1).max(10_000).describe('Exact HTML source, found exactly once'),
          replace: z.string().max(20_000).describe('What takes its place. Empty: it is removed'),
        }),
      )
      .min(1)
      .max(MAX_REPLACEMENTS)
      .optional()
      .describe('Changes to parts of the text; the rest stays as it is. Better than content'),
    content: z.string().max(100_000).optional().describe('The whole new HTML, in place of the old one'),
    title: z.string().min(1).max(255).optional(),
    active: z.boolean().optional(),
  },
  async plan(args, call) {
    const { kind, id, replacements, title, active } = args;
    const { write, noun } = KINDS[kind];
    if (replacements !== undefined && args.content !== undefined)
      throw invalid('Give replacements or content, not both.');
    if (
      replacements === undefined &&
      args.content === undefined &&
      title === undefined &&
      active === undefined
    )
      throw invalid('Nothing to change: give replacements, content, title or active.');

    const now = await stored(call, kind, id);
    // A page saved without one gets an address made from its title.
    if (now.identifier === '')
      throw invalid(`This ${noun} has no identifier, so it cannot be saved without changing its address.`);
    const made = replacements === undefined ? undefined : replaced(now.content, replacements);
    const content =
      made?.content ??
      (args.content === undefined ? undefined : lineBreaks(args.content, now.content.includes('\r\n')));
    const newContent = content === now.content ? undefined : content;
    const newTitle = title === now.title ? undefined : title;
    const newActive = active === now.active ? undefined : active;
    if (newContent === undefined && newTitle === undefined && newActive === undefined)
      throw invalid(`The ${noun} is already like this. Nothing was proposed.`);
    if ([newContent, newTitle ?? now.title].some((v) => v !== undefined && hasWholeScript(v)))
      throw invalid(
        'The web service of the store takes no text with a complete <script> element, so it would refuse this. Nothing was proposed.',
        `Change this ${noun} in the admin of the store.`,
      );

    const changes: PreviewChange[] = [
      { label: kind === 'page' ? 'Page id' : 'Block id', after: id },
      { label: 'Identifier (stays as it is)', after: now.identifier },
      newTitle === undefined
        ? { label: 'Title', after: now.title }
        : { label: 'Title', before: now.title, after: newTitle },
      newActive === undefined
        ? { label: 'Active (stays as it is)', after: now.active }
        : { label: 'Active', before: now.active, after: newActive },
      { label: 'Last changed in the store', after: now.updated },
    ];
    const notes = [
      `The store does not say in which store views this ${noun} is shown: the change shows in every one that does. Those views, the layout and the design stay as they are.`,
      'A scheduled update of Adobe Commerce is not shown here and is not changed.',
    ];
    if (newContent !== undefined && made !== undefined) {
      made.edits.forEach((e, i) => {
        const nth = `Replacement ${i + 1} of ${made.edits.length}`;
        const line = now.content.slice(0, e.at).split('\n').length;
        const [left, right] = around(now.content, e);
        changes.push({
          label: `${nth}, from line ${line}, with the text around it`,
          before: shown(left + e.find + right),
          after: shown(left + e.replace + right),
        });
      });
      notes.push('All the rest of the text stays exactly as it is.');
    } else if (newContent !== undefined) {
      changes.push({ label: 'The whole text', before: shown(now.content), after: shown(newContent) });
    }
    if (newContent?.includes('\r\n'))
      notes.push('Line breaks are written as the text has them already (CRLF).');

    const confirmations: WriteConfirmation[] = [];
    const risky = riskyContent(
      `${now.title}\n${now.content}`,
      `${newTitle ?? now.title}\n${newContent ?? now.content}`,
    );
    if (risky.length > 0)
      confirmations.push({ key: 'new_code', title: `The new text adds ${risky.join(', ')}` });
    if (newActive === false)
      confirmations.push({ key: 'switch_off', title: `Switch the ${noun} off: shoppers no longer see it` });

    const record = {
      id,
      identifier: now.identifier,
      ...(now.title === '' && newTitle === undefined ? {} : { title: newTitle ?? now.title }),
      ...(newContent === undefined ? {} : { content: newContent }),
      ...(newActive === undefined ? {} : { active: newActive }),
    };
    return {
      operation: write,
      params: { id },
      body: kind === 'page' ? { page: record } : { block: record },
      scope: 'all',
      summary: `Change CMS ${noun} ${id} ${call.where}`,
      changes,
      confirmations,
      notes,
      targets: [`${noun} ${id}`],
    };
  },
  async readBack({ kind, id }, call, plan) {
    const now = await stored(call, kind, id);
    const sent = (plan.body as Record<Kind, Record<string, unknown>>)[kind];
    return [
      { label: 'Identifier', after: now.identifier },
      { label: 'Title', after: now.title },
      { label: 'Active', after: now.active },
      ...(sent['content'] === undefined
        ? []
        : [
            {
              label: 'Text',
              after:
                now.content === sent['content'] ? 'as approved' : 'NOT as approved: read it with get_content',
            },
          ]),
    ];
  },
});

export const contentWritesAccess: readonly WriteAccess[] = [
  {
    permission: 'Content > Elements > Pages > Save Page',
    pack: 'content-writes',
    tools: ['update_content'],
    op: updatePageOperation,
  },
  {
    permission: 'Content > Elements > Blocks',
    pack: 'content-writes',
    tools: ['update_content'],
    op: updateBlockOperation,
  },
];

export const contentWritesPack: Pack = {
  id: 'content-writes',
  title: 'Changes to CMS pages and blocks',
  byDefault: false,
  tools: [updateContent],
};
