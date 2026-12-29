// SPDX-License-Identifier: Apache-2.0
import type { Row } from '../commerce/answer.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { defineStoreTool } from '../store-tool.ts';
import type { ToolDefinition } from '../tool.ts';
import { rowsIn, storeViews, yes } from './shared.ts';

const websites = defineOperation('store.websites', { rest: 'GET /V1/store/websites' });
const groups = defineOperation('store.groups', { rest: 'GET /V1/store/storeGroups' });
const configs = defineOperation('store.configs', { rest: 'GET /V1/store/storeConfigs' });

const COLUMNS = [
  'code',
  'id',
  'name',
  'active',
  'website',
  'store',
  'root_category_id',
  'locale',
  'currency',
  'timezone',
  'url',
];

export const listStores: ToolDefinition = defineStoreTool({
  name: 'list_stores',
  title: 'List websites and store views',
  description:
    'List the store views of a store with their website, store, language, currency, timezone, root category and address. Use it to find the code that other tools take as store_view, or the root category for list_categories. For the connections of this server use whoami. Not paged.',
  pack: 'core',
  storeScope: 'filter',
  cost: 4,
  needs: [storeViews, websites, groups, configs],
  input: {},
  async handler(_args, call) {
    const all = async (op: Operation, fields: string[]): Promise<readonly Row[]> =>
      rowsIn(await call.run(op, { fields, limit: 100 })).rows;
    const [views, sites, stores, settings] = await Promise.all([
      all(storeViews, ['id', 'code', 'name', 'website_id', 'store_group_id', 'is_active']),
      all(websites, ['id', 'code']),
      all(groups, ['id', 'name', 'root_category_id']),
      all(configs, ['id', 'locale', 'default_display_currency_code', 'timezone', 'base_url']),
    ]);
    const by = (rows: readonly Row[], id: unknown) => rows.find((r) => r['id'] === id);
    // 0 is the administration, not a store.
    const rows = views
      .filter((v) => v['id'] !== 0)
      .map((v) => {
        const store = by(stores, v['store_group_id']);
        const c = by(settings, v['id']);
        return {
          code: v['code'],
          id: v['id'],
          name: v['name'],
          active: yes(v['is_active']),
          website: by(sites, v['website_id'])?.['code'],
          store: store?.['name'],
          root_category_id: store?.['root_category_id'],
          locale: c?.['locale'],
          currency: c?.['default_display_currency_code'],
          timezone: c?.['timezone'],
          url: c?.['base_url'],
        };
      });
    return shapeResult(call.ctx, {
      summary: `${rows.length} store view(s) in ${new Set(rows.map((r) => r.website)).size} website(s) on "${call.connection.name}", all store views.`,
      notes: views.length >= 100 ? ['Only the first 100 store views are shown.'] : [],
      blocks: [{ source: 'store views', rows, columns: COLUMNS }],
      structured: { items: rows },
    });
  },
});
