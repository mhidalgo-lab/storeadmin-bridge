// SPDX-License-Identifier: Apache-2.0
// An invented store with one page and one block that saves as the real ones do: what is not sent stays, but a page
// sent without its identifier gets one made from its title.
import { type FakeReply, type Handler, search } from '../fake-store.ts';

type Row = Record<string, unknown>;

export interface ContentShop {
  readonly page: Row;
  readonly block: Row;
  readonly store: Handler;
}

export function contentShop(content: string, over: Row = {}): ContentShop {
  const record = (key: 'page_id' | 'block_id', id: number, identifier: string): Row => ({
    [key]: id,
    id,
    identifier,
    title: `Title of ${identifier}`,
    content,
    active: true,
    update_time: '2026-05-20 10:00:00',
    ...over,
  });
  const page = record('page_id', 3, 'about');
  const block = record('block_id', 8, 'footer');
  const store: Handler = (r) => {
    for (const [name, row] of [
      ['cmsPage', page],
      ['cmsBlock', block],
    ] as const) {
      if (r.method === 'GET' && r.path.endsWith(`/V1/${name}/search`)) return search([row], r.query);
      if (r.method !== 'PUT' || !r.path.endsWith(`/V1/${name}/${row['id']}`)) continue;
      const sent = (r.body as Record<string, Row>)[name === 'cmsPage' ? 'page' : 'block'] as Row;
      const identifier =
        name === 'cmsPage' && sent['identifier'] === undefined
          ? String(sent['title'] ?? row['title'])
              .toLowerCase()
              .replaceAll(' ', '-')
          : (sent['identifier'] ?? row['identifier']);
      Object.assign(row, sent, { identifier, update_time: '2026-12-01 10:00:00' });
      return [200, row] satisfies FakeReply;
    }
    return undefined;
  };
  return { page, block, store };
}
