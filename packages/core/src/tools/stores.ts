// SPDX-License-Identifier: Apache-2.0

import type { Row } from '../commerce/answer.ts';
import { storeGroups, websites } from '../commerce/store-limit.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { CACHE_MODEL } from '../query-cache.ts';
import { defineStoreTool } from '../store-tool.ts';
import { together } from '../together.ts';
import type { ToolDefinition } from '../tool.ts';
import { rowsIn, storeViews, yes } from './shared.ts';

export const configs: Operation = defineOperation(
  'store.configs',
  { rest: 'GET /V1/store/storeConfigs' },
  undefined,
  CACHE_MODEL,
);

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
  // With a limit three of the four were read to resolve it.
  limitedCost: 4,
  limitView: 'any',
  needs: [storeViews, websites, storeGroups, configs],
  input: {},
  async handler(_args, call) {
    const all = async (op: Operation, fields: string[], whole = false): Promise<readonly Row[]> =>
      rowsIn(await call.run(op, { fields, limit: 100, all: whole })).rows;
    const settingsFields = ['id', 'locale', 'default_display_currency_code', 'timezone', 'base_url'];
    const by = (rows: readonly Row[], id: unknown) => rows.find((r) => r['id'] === id);
    const line = (v: Row, website: unknown, store: unknown, root: unknown, c: Row | undefined): Row => ({
      code: v['code'],
      id: v['id'],
      name: v['name'],
      active: yes(v['is_active']),
      website,
      store,
      root_category_id: root,
      locale: c?.['locale'],
      currency: c?.['default_display_currency_code'],
      timezone: c?.['timezone'],
      url: c?.['base_url'],
    });
    let rows: Row[];
    let cut = false;
    const { visible } = call;
    if (visible === undefined) {
      const [views, sites, stores, settings] = await together([
        all(storeViews, ['id', 'code', 'name', 'website_id', 'store_group_id', 'is_active']),
        all(websites, ['id', 'code']),
        all(storeGroups, ['id', 'name', 'root_category_id']),
        all(configs, settingsFields),
      ]);
      cut = views.length >= 100;
      // 0 is the administration, not a store.
      rows = views
        .filter((v) => v['id'] !== 0)
        .map((v) => {
          const store = by(stores, v['store_group_id']);
          return line(
            v,
            by(sites, v['website_id'])?.['code'],
            store?.['name'],
            store?.['root_category_id'],
            by(settings, v['id']),
          );
        });
    } else {
      // The settings of the other store views come too: only those of a visible one are looked up.
      const settings = await all(configs, settingsFields, true);
      rows = visible.views.map((v) =>
        line(
          { code: v.code, id: v.id, name: v.name, is_active: v.active },
          v.websiteCode,
          v.storeName,
          v.rootCategoryId,
          settings.find((c) => String(c['id']) === String(v.id)),
        ),
      );
    }
    const sitesShown =
      visible === undefined
        ? new Set(rows.map((r) => r['website'])).size
        : new Set(visible.views.map((v) => v.websiteId)).size;
    return shapeResult(call.ctx, {
      summary: `${rows.length} store view(s) in ${sitesShown} website(s) on "${call.connection.name}", ${visible === undefined ? 'all store views' : 'all your store views'}.`,
      notes: cut ? ['Only the first 100 store views are shown.'] : [],
      blocks: [{ source: 'store views', rows, columns: COLUMNS }],
      structured: { items: rows },
    });
  },
});
