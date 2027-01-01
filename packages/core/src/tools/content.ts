// SPDX-License-Identifier: Apache-2.0
// CMS pages and blocks (ADR-0021). The store never says which store views show one, so neither do we.

import { z } from 'zod';
import { adminLinks } from '../commerce/admin-links.ts';
import type { Filter } from '../commerce/request.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { DEFAULT_OUTPUT_CAPS } from '../output/format.ts';
import { shapeResult } from '../output/result.ts';
import { cleanText, htmlToText, MAX_HTML_INPUT_CHARS } from '../output/text.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool } from '../store-tool.ts';
import type { Access } from './access.ts';
import { facts } from './catalog.ts';
import { DATE, filtersFrom, num, PAGE, pageResult, rowsIn, yes } from './shared.ts';

const contentOf = (id: string, path: string, key: string): Operation =>
  // Adobe Commerce as a Cloud Service has no REST for CMS (ADR-0022).
  defineOperation(
    id,
    {
      rest: `GET ${path}`,
      search: {
        [key]: ['eq'],
        identifier: ['eq', 'like'],
        title: ['like'],
        content: ['like'],
        is_active: ['eq'],
        update_time: ['gteq', 'lteq'],
      },
      sort: ['update_time', key],
    },
    ['self-managed'],
  );
export const pages: Operation = contentOf('cms.pages', '/V1/cmsPage/search', 'page_id');
export const blocks: Operation = contentOf('cms.blocks', '/V1/cmsBlock/search', 'block_id');

const KINDS = {
  page: { op: pages, key: 'page_id', noun: 'pages' },
  block: { op: blocks, key: 'block_id', noun: 'blocks' },
} as const;
const KIND = z
  .enum(['page', 'block'])
  .describe('page: has its own address. block: a piece used inside pages');

const NO_VIEWS_NOTE =
  'The store does not say in which store views this is shown, so naming one changes nothing here. The same identifier may exist once for each of them.';

const searchContent = defineStoreTool({
  name: 'search_content',
  title: 'Search CMS content',
  description:
    'Find CMS pages or static blocks, such as the home page, a landing page, a banner or the terms, by words in their text, title or identifier, by date changed, or whether they are active. Newest change first. To read what one says use get_content. Paged: pass nextCursor back as cursor.',
  pack: 'content',
  storeScope: 'hidden',
  cost: 1,
  needs: [pages],
  input: {
    kind: KIND,
    text: z.string().min(1).max(100).optional().describe('Part of the content, HTML included'),
    title: z.string().min(1).max(100).optional().describe('Part of the title'),
    identifier: z.string().min(1).max(100).optional().describe('Part of the identifier (URL key of a page)'),
    active: z.boolean().optional(),
    updated_from: DATE,
    updated_to: DATE,
    ...PAGE,
  },
  handler: (args, call) => {
    const { op, noun, key } = KINDS[args.kind];
    return pageResult(call, {
      tool: 'search_content',
      noun,
      op,
      args,
      input: {
        fields: ['id', 'identifier', 'title', 'active', 'creation_time', 'update_time'],
        filters: filtersFrom(
          { ...args, active: args.active === undefined ? undefined : args.active ? 1 : 0 },
          [
            ['text', 'content', 'like'],
            ['title', 'title', 'like'],
            ['identifier', 'identifier', 'like'],
            ['active', 'is_active', 'eq'],
            ['updated_from', 'update_time', 'gteq'],
            ['updated_to', 'update_time', 'lteq'],
          ],
        ),
        sort: { field: 'update_time', tieBy: key },
      },
      columns: ['id', 'identifier', 'title', 'active', 'created_at', 'updated_at'],
      row: (r) => ({
        id: r['id'],
        identifier: r['identifier'],
        title: r['title'],
        active: yes(r['active']),
        created_at: r['creation_time'],
        updated_at: r['update_time'],
      }),
      notes: [NO_VIEWS_NOTE],
    });
  },
});

/** What one answer holds of a text, in the structured content too. */
const MAX_CHARS = DEFAULT_OUTPUT_CAPS.maxBlockChars;

const getContent = defineStoreTool({
  name: 'get_content',
  title: 'Read a CMS page or block',
  description:
    'Read what one page (home, terms, returns policy) or block says, by its id or exact identifier: plain text without markup or the HTML source, plus heading, layout and metadata for search engines. To find one use search_content. Not paged.',
  pack: 'content',
  storeScope: 'hidden',
  cost: 1,
  needs: [pages],
  input: {
    kind: KIND,
    id: z.number().int().positive().optional().describe('Give this or identifier'),
    identifier: z.string().min(1).max(100).optional().describe('Exact, such as home'),
    format: z.enum(['text', 'html']).optional().describe('Default: text'),
  },
  async handler(args, call) {
    if ((args.id === undefined) === (args.identifier === undefined))
      throw new SabError(ErrorCode.InputInvalid, 'Give either id or identifier.');
    const { op, key } = KINDS[args.kind];
    const page = args.kind === 'page';
    const filter: Filter =
      args.id === undefined
        ? { field: 'identifier', condition: 'eq', value: args.identifier as string }
        : { field: key, condition: 'eq', value: args.id };
    const { rows, hasMore } = rowsIn(
      await call.run(op, {
        fields: [
          'id',
          'identifier',
          'title',
          'active',
          'creation_time',
          'update_time',
          'content',
          ...(page ? ['content_heading', 'page_layout', 'meta_title', 'meta_description'] : []),
        ],
        filters: [filter],
        limit: 10,
      }),
    );
    const found = rows[0];
    if (found === undefined)
      throw new SabError(ErrorCode.NotFound, `There is no such ${args.kind}.`, {
        hint: 'search_content finds it by a part of its title, identifier or text.',
      });
    if (rows.length > 1)
      throw new SabError(ErrorCode.InputInvalid, `Several ${args.kind}s have this identifier.`, {
        hint: `Usually one for each store view. Read one by its id: ${rows.map((r) => num(r['id'])).join(', ')}${hasMore ? ' and more' : ''}.`,
      });
    const source = typeof found['content'] === 'string' ? found['content'] : '';
    const html = args.format === 'html';
    const whole = html ? cleanText(source) : htmlToText(source);
    const content = whole.length > MAX_CHARS ? whole.slice(0, MAX_CHARS) : whole;
    const notes = [NO_VIEWS_NOTE];
    if (content.length < whole.length || (!html && source.length > MAX_HTML_INPUT_CHARS))
      notes.push(
        `Only the beginning is shown: ${content.length} characters. The rest is not in this answer.`,
      );
    if (whole === '')
      notes.push(
        source === ''
          ? 'It has no content.'
          : 'It has no text of its own: use format html to see its source.',
      );
    if (source.includes('{{'))
      notes.push(
        'Parts in {{...}} are filled in by the store, such as a block or a list of products: not shown.',
      );
    const record = {
      kind: args.kind,
      id: found['id'],
      identifier: found['identifier'],
      title: found['title'],
      active: yes(found['active']),
      heading: found['content_heading'],
      layout: found['page_layout'],
      search_title: found['meta_title'],
      search_description: found['meta_description'],
      created_at: found['creation_time'],
      updated_at: found['update_time'],
    };
    return shapeResult(call.ctx, {
      summary: `One ${args.kind}, ${call.where}, as ${html ? 'HTML source' : 'plain text'}.`,
      notes,
      blocks: [
        { source: args.kind, rows: facts(record), columns: ['field', 'value'] },
        { source: 'content', text: content },
      ],
      structured: { ...record, content },
      links: adminLinks(call.connection, [[args.kind, found['id']]]),
    });
  },
});

export const contentAccess: readonly Access[] = [
  {
    permission: 'Content > Elements > Pages',
    pack: 'content',
    tools: ['search_content', 'get_content'],
    op: pages,
    input: { fields: ['id'], limit: 1 },
  },
  {
    permission: 'Content > Elements > Blocks',
    pack: 'content',
    tools: ['search_content', 'get_content'],
    op: blocks,
    input: { fields: ['id'], limit: 1 },
  },
];

export const contentPack: Pack = {
  id: 'content',
  title: 'CMS pages and blocks',
  byDefault: false,
  tools: [searchContent, getContent],
};
