// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { connectShop, shopData } from './harness/shop.ts';

type Row = Record<string, unknown>;
const ids = (r: { structured: Row }) => (r.structured['items'] as Row[]).map((i) => i['id']);

describe('search_content', () => {
  it('finds pages and blocks by text, title, identifier, state and date', async () => {
    const t = await connectShop();
    expect(ids(await t.call('search_content', { kind: 'page', text: 'mugs' }))).toEqual([1]);
    expect(ids(await t.call('search_content', { kind: 'page', active: false }))).toEqual([2]);
    // Newest change first.
    expect(ids(await t.call('search_content', { kind: 'page', identifier: 'term' }))).toEqual([4, 3]);
    expect(ids(await t.call('search_content', { kind: 'page', updated_from: '2026-05-24' }))).toEqual([4]);
    const block = await t.call('search_content', { kind: 'block', title: 'footer' });
    expect(ids(block)).toEqual([1]);
    expect(block.requests[0]?.path).toBe('/rest/V1/cmsBlock/search');
    // The text itself is not read for a list.
    expect(block.requests[0]?.query.get('fields')).not.toContain('content');
    expect(block.text).toContain('does not say in which store views');
  });
});

describe('get_content', () => {
  it('reads a page as text, or as its source', async () => {
    const t = await connectShop();
    const r = await t.call('get_content', { kind: 'page', identifier: 'home' });
    expect(r.structured).toMatchObject({ id: 1, heading: 'Hello', layout: '1column', active: true });
    expect(r.structured['content']).toBe('Welcome\n\nMugs & more\n{{widget type="List"}}');
    expect(r.text).toContain('filled in by the store');
    const html = await t.call('get_content', { kind: 'page', id: 1, format: 'html' });
    expect(html.structured['content']).toContain('<h1>Welcome</h1>');
  });

  it('reads a block, and says when it has no text', async () => {
    const t = await connectShop();
    expect((await t.call('get_content', { kind: 'block', identifier: 'footer' })).structured['content']).toBe(
      'Free shipping',
    );
    expect((await t.call('get_content', { kind: 'block', id: 2 })).text).toContain('no text of its own');
  });

  it('asks for the id when several have the identifier, and refuses none or both', async () => {
    const t = await connectShop();
    const several = await t.call('get_content', { kind: 'page', identifier: 'terms' });
    expect(several.text).toMatch(/Several pages have this identifier/);
    expect(several.text).toContain('4, 3');
    expect((await t.call('get_content', { kind: 'page', id: 99 })).text).toMatch(/^SAB_NOT_FOUND/);
    for (const args of [{}, { id: 1, identifier: 'home' }])
      expect((await t.call('get_content', { kind: 'page', ...args })).text).toContain(
        'either id or identifier',
      );
  });

  it('cuts a long text in both forms of the answer, and says so', async () => {
    const shop = shopData();
    (shop.lists['/cmsBlock/search'] as Row[])[0] = { block_id: 1, id: 1, content: 'word '.repeat(20_000) };
    const r = await (await connectShop({ shop })).call('get_content', { kind: 'block', id: 1 });
    expect((r.structured['content'] as string).length).toBeLessThanOrEqual(24_000);
    expect(r.text).toContain('Only the beginning is shown');
  });
});
