// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

type Row = Record<string, unknown>;
type Mark = (text: string) => string;

const rma = (id: number, over: Row = {}, mark: Mark = (t) => t): Row => ({
  entity_id: id,
  increment_id: `70000000${id}`,
  status: 'pending',
  order_id: 2,
  order_increment_id: '000000002',
  store_id: 1,
  date_requested: '2026-05-20 10:00:00',
  customer_id: 7,
  customer_custom_email: 'ada@example.com',
  items: [
    {
      entity_id: 1,
      order_item_id: 1,
      status: 'pending',
      reason: '10',
      condition: '9',
      resolution: '5',
      qty_requested: 1,
    },
  ],
  tracks: [{ carrier_title: mark('Post'), track_number: mark('BACK-1') }],
  comments: [
    {
      created_at: '2026-05-20 11:00:00',
      admin: false,
      status: 'pending',
      comment: mark('Ada: it is broken'),
    },
  ],
  ...over,
});

const select = (code: string, value: string, label: string): Row => ({
  attribute_code: code,
  options: [
    { label: ' ', value: '' },
    { label, value },
  ],
});

export const returnsFixture: PackFixture = {
  lists: (mark) => ({
    '/returns': [
      rma(1, {}, mark),
      rma(2, { status: 'closed', store_id: 2, order_id: 3, order_increment_id: '000000003' }),
      rma(3, { order_id: 4, order_increment_id: '000000004', date_requested: '2026-05-10 10:00:00' }),
    ],
  }),
  plain: (mark) => ({
    '/returnsAttributeMetadata': [
      select('reason', '10', mark('Wrong color')),
      select('condition', '9', mark('Damaged')),
      select('resolution', '5', mark('Refund')),
    ],
  }),
  others: {
    lists: {
      '/returns': [
        rma(
          9601,
          {
            increment_id: '900009601',
            store_id: 9088,
            order_id: 9601,
            order_increment_id: '900009601',
            date_requested: '2026-05-25 10:00:00',
          },
          () => 'QXZ text',
        ),
      ],
    },
  },
  calls: [
    ['search_returns', { store_view: 'default' }],
    ['get_return', { return_number: '700000001', store_view: 'default' }],
  ],
  silent: ['search_returns'],
  limited: {
    search_returns: [{}, { limit: 1 }, { status: 'pending' }, { store_view: 'default' }],
    get_return: [
      { return_id: 1 },
      { return_number: '700000001' },
      { return_id: 9601 },
      { return_number: '900009601' },
    ],
  },
};
