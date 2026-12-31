// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

const time = '2026-05-20 10:00:00';

export const contentFixture: PackFixture = {
  lists: (mark) => {
    const item = (key: 'page_id' | 'block_id', id: number, identifier: string, content: string) => ({
      [key]: id,
      id,
      identifier,
      title: mark(`Title of ${identifier}`),
      content: mark(content),
      active: true,
      is_active: 1,
      creation_time: time,
      update_time: `2026-05-2${id % 10} 10:00:00`,
    });
    return {
      '/cmsPage/search': [
        {
          ...item('page_id', 1, 'home', '<h1>Welcome</h1><p>Mugs &amp; more</p>{{widget type="List"}}'),
          content_heading: mark('Hello'),
          page_layout: '1column',
          meta_description: mark('Everything for the kitchen'),
        },
        { ...item('page_id', 2, 'old-sale', '<p>Over</p>'), active: false, is_active: 0 },
        item('page_id', 3, 'terms', '<p>English terms</p>'),
        item('page_id', 4, 'terms', '<p>French terms</p>'),
      ],
      '/cmsBlock/search': [
        item('block_id', 1, 'footer', '<style>p{}</style><p>Free shipping</p>'),
        item('block_id', 2, 'only-code', '<script>track()</script>'),
      ],
    };
  },
  calls: [
    ['search_content', { kind: 'page', active: true }],
    ['get_content', { kind: 'page', identifier: 'home' }],
  ],
  writeCalls: [
    [
      'update_content',
      { kind: 'page', id: 1, title: 'New title', active: false, content: '<p>New <b>text</b></p>' },
    ],
  ],
  // Both are hidden from a person with a limit.
  limited: {},
};
