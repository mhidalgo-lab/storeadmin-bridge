// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { conditionLines, ruleMatches } from '../src/tools/promotions.ts';
import { priceRuleRow } from './harness/packs/promotions.ts';
import { connectShop, OUTSIDE, type ShopResult, shopData, twoSites } from './harness/shop.ts';

type Row = Record<string, unknown>;
const items = (r: ShopResult) => r.structured['items'] as Row[];
const LIMITED = { storeLimit: { websites: ['base'], storeViews: [] } };

describe('price rules', () => {
  it('says whether a rule runs now, not only whether it is on', async () => {
    const r = await (await connectShop()).call('search_price_rules');
    expect(Object.fromEntries(items(r).map((x) => [x['rule_id'], x['state']]))).toEqual({
      4: 'running',
      5: 'ended',
      6: 'scheduled',
      7: 'off',
    });
    expect(items(r).find((x) => x['rule_id'] === 6)).toMatchObject({
      stops_later_rules: true,
      needs_coupon: false,
    });
  });

  it('searches by the numbers the store knows', async () => {
    const t = await connectShop({
      extra: (r) =>
        r.path.endsWith('/salesRules/search') ? [200, { items: null, total_count: 0 }] : undefined,
    });
    const asked = async (args: Row) =>
      [...((await t.call('search_price_rules', args)).requests[0]?.query ?? [])]
        .filter(([k]) => /filterGroups.*(?:field|value|conditionType)\]$/.test(k))
        .map(([, v]) => v);
    expect(await asked({ needs_coupon: true })).toEqual(['coupon_type', '2,3', 'in']);
    expect(await asked({ needs_coupon: false })).toEqual(['coupon_type', '1', 'eq']);
    expect(await asked({ active: false })).toEqual(['is_active', '0', 'eq']);
    expect(await asked({ ends_to: '2026-06-30' })).toEqual(['to_date', '2026-06-30 23:59:59', 'lteq']);
  });

  it('reads one with its conditions in words', async () => {
    const r = await (await connectShop()).call('get_price_rule', { rule_id: 4 });
    expect(r.structured).toMatchObject({
      rule: { customer_groups: ['NOT LOGGED IN', 'General'], coupons: 2, uses_per_coupon: 'no limit' },
      cart_conditions: [
        '- all of these are true:',
        '  - any of these are false:',
        '    - base_subtotal >= 100',
        '    - country_id is one of AT, DE',
        '  - total qty >= 2, over the products for which all of these are true:',
        '    - sku contains MUG',
      ],
    });
    expect(r.text).toContain('the discount is for all of them');
    expect((await (await connectShop()).call('get_price_rule', { rule_id: 77 })).text).toMatch(
      /^SAB_NOT_FOUND/,
    );
  });

  it('asks for no coupons where a rule needs none', async () => {
    const r = await (await connectShop()).call('get_price_rule', { rule_id: 5 });
    expect(r.requests.map((q) => q.path).join()).not.toContain('coupons');
    expect((r.structured['rule'] as Row)['coupons']).toBeUndefined();
  });

  it('shows ids where the groups or coupons cannot be read', async () => {
    const t = await connectShop({
      extra: (r) => (/customerGroups|coupons/.test(r.path) ? [403, { message: 'no' }] : undefined),
    });
    const r = await t.call('get_price_rule', { rule_id: 4 });
    expect(r.structured['rule']).toMatchObject({ customer_groups: [0, 1] });
    expect(r.text).toMatch(/groups could not be read/);
    expect(r.text).toMatch(/coupons could not be read/);
  });

  it('cuts conditions that are too deep, too long or not what is expected', () => {
    let deep: Row = { condition_type: 'X\\Address', attribute_name: 'weight', operator: '>', value: 1 };
    for (let i = 0; i < 5000; i++) deep = { condition_type: 'X\\Combine', conditions: [deep] };
    expect(conditionLines(deep)).toMatchObject({ cut: true });
    expect(conditionLines(deep).lines.length).toBeLessThan(12);
    const wide = conditionLines({
      condition_type: 'X\\Combine',
      conditions: Array.from({ length: 5000 }, () => ({})),
    });
    expect([wide.cut, wide.lines.length]).toEqual([true, 100]);
    for (const odd of [null, undefined, 'x', [], { conditions: 'x' }])
      expect(conditionLines(odd)).toEqual({ lines: [], cut: false });
  });
});

describe('long conditions', () => {
  it('are cut in the structured answer too', () => {
    const value = Array.from({ length: 20_000 }, (_, i) => `SKU-${i}`).join(',');
    const one = { condition_type: 'x\\Product', attribute_name: 'sku', operator: '()', value };
    const { lines, cut } = conditionLines({ condition_type: 'x\\Combine', conditions: Array(50).fill(one) });
    expect(cut).toBe(true);
    expect(lines.join('').length).toBeLessThan(25_000);
  });
});

describe('coupons', () => {
  it('finds a code with the state of its rule', async () => {
    const r = await (await connectShop()).call('search_coupons', { code: 'WELCOME' });
    expect(items(r)).toMatchObject([
      {
        code: 'WELCOME',
        rule: 'Welcome',
        rule_state: 'running',
        usage_limit: 'no limit',
        usage_per_customer: 1,
      },
    ]);
  });

  it('never lists the codes of everything', async () => {
    const r = await (await connectShop()).call('search_coupons');
    expect(r.text).toMatch(/^SAB_INPUT_INVALID/);
    expect(r.requests).toHaveLength(0);
  });

  it('goes on without the rule, but says so', async () => {
    const t = await connectShop({
      extra: (r) => (r.path.endsWith('/salesRules/search') ? [403, { message: 'no' }] : undefined),
    });
    const r = await t.call('search_coupons', { code: 'WELCOME' });
    expect(items(r)).toHaveLength(1);
    expect(r.text).toContain('whether a code works is not known');
  });
});

describe('for a person limited to one website', () => {
  const limited = () => connectShop({ shop: twoSites(), connection: LIMITED });

  it('leaves out rules of others, and their websites and labels', async () => {
    const shop = twoSites();
    const both = priceRuleRow(8, {
      website_ids: [1, 9077],
      store_labels: [
        { store_id: 1, store_label: 'Ours' },
        { store_id: 9088, store_label: 'QXZ label' },
      ],
    });
    // One that does not say where it is for.
    shop.lists['/salesRules/search'] = [
      both,
      priceRuleRow(9, { website_ids: undefined }),
      ...(shop.lists['/salesRules/search'] ?? []),
    ];
    shop.plain['/salesRules/8'] = both;
    const t = await connectShop({ shop, connection: LIMITED });
    const r = await t.call('search_price_rules');
    expect(items(r).map((x) => x['rule_id'])).not.toContain(9);
    expect(items(r).find((x) => x['rule_id'] === 8)).toMatchObject({ website_ids: [1] });
    expect(r.structured).not.toHaveProperty('total');
    const one = await t.call('get_price_rule', { rule_id: 8 });
    expect(one.structured).toMatchObject({
      rule: { website_ids: [1] },
      labels: [{ store_view_id: 1, label: 'Ours' }],
    });
    expect(one.text + r.text).not.toMatch(OUTSIDE);
  });

  it.each([
    ['get_price_rule', { rule_id: 9601 }, { rule_id: 777 }],
    // Thirty coupons are there: a second page would tell.
    ['search_coupons', { rule_id: 9601 }, { rule_id: 777 }],
    ['search_coupons', { code: 'QXZ-1' }, { code: 'NO-SUCH' }],
  ])('%s answers %j exactly like %j', async (name, theirs, none) => {
    const t = await limited();
    const [a, b] = [await t.call(name, theirs), await t.call(name, none)];
    expect(a.text).toBe(b.text);
    expect(a.structured).toEqual(b.structured);
    expect(a.requests).toHaveLength(b.requests.length);
  });

  it('does not tell by its pages what rules of other websites are called', async () => {
    const shop = shopData();
    shop.lists['/salesRules/search'] = [1, 2, 3, 4].map((id) =>
      priceRuleRow(id, { website_ids: [id === 1 ? 1 : 2], name: id === 1 ? 'Ours' : `Hidden plan ${id}` }),
    );
    const t = await connectShop({ shop, connection: LIMITED });
    const ask = (name: string) => t.call('search_price_rules', { name, limit: 1 });
    const [hit, miss] = [await ask('Hidden'), await ask('Nothing')];
    expect('nextCursor' in hit.structured).toBe('nextCursor' in miss.structured);
    // A cursor belongs to its question, so only that differs.
    const plain = (r: ShopResult) => r.text.replaceAll(String(r.structured['nextCursor']), 'CURSOR');
    expect(plain(hit)).toBe(plain(miss));
    expect(JSON.stringify(hit.requests.map((q) => [...q.query]))).not.toContain('Hidden');
    const all = await t.call('search_price_rules', { name: 'oUr' });
    expect(items(all)).toMatchObject([{ rule_id: 1 }]);
  });

  it('compares like the store does', () => {
    const rule = priceRuleRow(1, { name: 'Summer', from_date: '2026-06-01', to_date: undefined });
    expect(ruleMatches({ name: 'SUM', active: true, starts_from: '2026-06-01' }, rule)).toBe(true);
    expect(ruleMatches({ name: 'noel' }, { ...rule, name: 'Noël' })).toBe(true);
    expect(ruleMatches({ starts_to: '2026-05-31' }, rule)).toBe(false);
    // Without an end it is not found by its end.
    expect(ruleMatches({ ends_to: '2030-01-01' }, rule)).toBe(false);
    expect(ruleMatches({ active: false }, rule)).toBe(false);
  });

  it('shows no coupon when its rule cannot be checked', async () => {
    const t = await connectShop({
      shop: twoSites(),
      connection: LIMITED,
      extra: (r) => (r.path.endsWith('/salesRules/search') ? [403, { message: 'no' }] : undefined),
    });
    const r = await t.call('search_coupons', { code: 'WELCOME' });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('WELCOME');
  });

  it('pages over what is left out without losing a rule', async () => {
    const shop = shopData();
    shop.lists['/salesRules/search'] = Array.from({ length: 9 }, (_, i) =>
      priceRuleRow(i + 1, { website_ids: [i % 3 === 0 ? 1 : 2] }),
    );
    const t = await connectShop({ shop, connection: LIMITED });
    const seen: unknown[] = [];
    let cursor: unknown;
    do {
      const r = await t.call('search_price_rules', { limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...items(r).map((x) => x['rule_id']));
      cursor = r.structured['nextCursor'];
    } while (cursor !== undefined);
    expect(seen).toEqual([7, 4, 1]);
  });
});
