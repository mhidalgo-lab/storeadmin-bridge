// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { type ActiveRule, activeRule, ruleConflicts } from '../src/tools/rule-conflicts.ts';
import { connectShop, OUTSIDE, type ShopResult, shopData, twoSites } from './harness/shop.ts';

type Row = Record<string, unknown>;
const rows = (r: ShopResult, key: string) => r.structured[key] as Row[];
const LIMIT = { storeLimit: { websites: ['base'], storeViews: [] } };

describe('catalogue quality', () => {
  it('counts what is missing among enabled and visible products, with examples', async () => {
    const r = await (await connectShop()).call('report_catalog_quality');
    // MUG-1, A/B 1 and GONE-1: OFF-1 is disabled.
    expect(r.structured).toMatchObject({ products: 3, products_complete: true });
    const gaps = Object.fromEntries(rows(r, 'gaps').map((g) => [g['gap'], g['products']]));
    expect(gaps).toEqual({
      'no description': 2,
      'no short description': 3,
      'no image': 3,
      'price zero or not set': 0,
      'no weight': 2,
    });
    const examples = rows(r, 'examples').filter((e) => e['gap'] === 'no description');
    expect(examples.map((e) => e['sku']).sort()).toEqual(['A/B 1', 'GONE-1']);
  });

  it('asks for no value or the one that stands for none', async () => {
    const r = await (await connectShop()).call('report_catalog_quality');
    const image = r.requests.find((q) => [...q.query.values()].includes('no_selection'));
    const g = 'searchCriteria[filterGroups][2][filters]';
    expect(image?.query.get(`${g}[0][conditionType]`)).toBe('null');
    expect(image?.query.get(`${g}[1][conditionType]`)).toBe('eq');
  });

  it('says which part is not known when the store refuses it', async () => {
    const t = await connectShop({
      extra: (r) =>
        [...r.query.values()].includes('weight') ? [400, { message: 'unknown attribute' }] : undefined,
    });
    const r = await t.call('report_catalog_quality');
    expect(r.isError).toBe(false);
    expect(r.text).toContain(
      'Not known, because the store did not answer: no weight (SAB_UPSTREAM_REJECTED)',
    );
    expect(rows(r, 'gaps').map((g) => g['gap'])).not.toContain('no weight');
  });

  it('counts the products of the website of a store view that is named', async () => {
    const t = await connectShop({ shop: twoSites() });
    const [all, ours] = [
      await t.call('report_catalog_quality'),
      await t.call('report_catalog_quality', { store_view: 'default' }),
    ];
    expect(ours.structured['products']).toBeLessThan(all.structured['products'] as number);
    expect(ours.text).not.toMatch(OUTSIDE);
    expect((await t.call('report_catalog_quality', { store_view: 'nope' })).text).toMatch(
      /^SAB_INPUT_INVALID/,
    );
  });

  it('gives no total it cannot check to a person with a limit', async () => {
    const shop = twoSites();
    for (let i = 0; i < 9; i++) shop.products.push({ ...shop.products[2], id: 50 + i, sku: `CUP-${i}` });
    const r = await (await connectShop({ shop, connection: LIMIT })).call('report_catalog_quality');
    expect(r.text).toMatch(/^at least 5 enabled/);
    expect(r.structured['products_complete']).toBe(false);
    expect(r.text).not.toMatch(OUTSIDE);
  });
});

describe('orders at risk', () => {
  const report = async (shop = shopData(), args: Row = {}) =>
    (await connectShop({ shop })).call('report_orders_at_risk', args);

  it('groups orders by what is wrong, oldest first', async () => {
    const shop = shopData();
    shop.orders.push({
      ...shop.orders[0],
      entity_id: 7,
      increment_id: '000000007',
      state: 'pending_payment',
      status: 'pending_payment',
      created_at: '2026-06-01 11:00:00',
    });
    const r = await report(shop);
    const n = Object.fromEntries(rows(r, 'risks').map((g) => [g['risk'], g['orders']]));
    // The unpaid one is an hour old: not late yet.
    expect(n).toEqual({
      'on hold': 1,
      'payment review': 1,
      'unpaid for over a day': 0,
      'new for over 3 day(s)': 1,
      'processing for over 3 day(s)': 1,
    });
    expect(r.text).toMatch(/^4 order\(s\) at risk/);
    expect(rows(r, 'oldest')[0]).toMatchObject({ order_number: '000000003', age_days: 12 });
  });

  it('ends when the store sends an order outside the limit', async () => {
    const t = await connectShop({
      shop: twoSites(),
      connection: LIMIT,
      extra: (r) =>
        r.path.endsWith('/orders')
          ? [200, { items: [{ entity_id: 1, store_id: 9077 }], total_count: 1 }]
          : undefined,
    });
    expect((await t.call('report_orders_at_risk')).text).toMatch(/^SAB_UPSTREAM_ERROR.*outside your limit/s);
  });

  it('counts days as asked', async () => {
    const r = await report(shopData(), { days: 30 });
    expect(rows(r, 'risks').at(-1)).toMatchObject({ risk: 'processing for over 30 day(s)', orders: 0 });
  });

  it('is an error when nothing could be read, and incomplete when a part could not', async () => {
    const none = await connectShop({
      extra: (r) => (r.path.endsWith('/orders') ? [403, { message: 'no' }] : undefined),
    });
    expect((await none.call('report_orders_at_risk')).text).toMatch(/^SAB_UPSTREAM_ERROR/);
    const some = await connectShop({
      extra: (r) => ([...r.query.values()].includes('payment_review') ? [400, { message: 'no' }] : undefined),
    });
    const r = await some.call('report_orders_at_risk');
    expect(r.text).toMatch(/^At least 3 order\(s\)/);
    expect(r.structured['complete']).toBe(false);
  });
});

describe('promotion conflicts', () => {
  const rule = (id: number, over: Partial<ActiveRule> = {}): ActiveRule => ({
    id,
    name: `Rule ${id}`,
    websites: [1],
    groups: [0, 1],
    from: undefined,
    to: undefined,
    priority: id,
    stops: false,
    coupon: false,
    conditional: false,
    ...over,
  });
  const kinds = (...rules: ActiveRule[]) =>
    ruleConflicts(rules, '2026-06-01').map((f) => [
      f['kind'],
      f['rule_id'],
      f['other_rule_id'],
      f['certain'],
    ]);

  it.each<[string, ActiveRule[], unknown[]]>([
    ['add up', [rule(1), rule(2)], [['adds up', 1, 2, true]]],
    ['the first stops the second', [rule(1, { stops: true }), rule(2)], [['stopped', 1, 2, true]]],
    ['the last one may stop: both apply', [rule(1), rule(2, { stops: true })], [['adds up', 1, 2, true]]],
    [
      'equal priority and a stop',
      [rule(1, { priority: 0 }), rule(2, { priority: 0, stops: true })],
      [['undefined winner', 1, 2, true]],
    ],
    ['another website', [rule(1), rule(2, { websites: [2] })], []],
    ['another customer group', [rule(1), rule(2, { groups: [3] })], []],
    ['one after the other', [rule(1, { to: '2026-06-10' }), rule(2, { from: '2026-06-11' })], []],
    [
      'the last day counts',
      [rule(1, { to: '2026-06-10' }), rule(2, { from: '2026-06-10' })],
      [['adds up', 1, 2, true]],
    ],
    ['they only met in the past', [rule(1, { to: '2026-05-30' }), rule(2)], [['ended', 1, undefined, true]]],
    ['ended yesterday in UTC: not everywhere yet', [rule(1, { to: '2026-05-31' }), rule(2)], []],
    [
      'an earlier rule stops both: they never meet',
      [rule(1, { stops: true }), rule(2), rule(3)],
      [
        ['stopped', 1, 2, true],
        ['stopped', 1, 3, true],
      ],
    ],
    [
      'a rule between them stops the second',
      [rule(1), rule(2, { stops: true }), rule(3)],
      [
        ['adds up', 1, 2, true],
        ['stopped', 2, 3, true],
      ],
    ],
    [
      'an earlier stop for some carts only: not certain',
      [rule(1, { stops: true, conditional: true }), rule(2), rule(3)],
      [
        ['stopped', 1, 2, false],
        ['stopped', 1, 3, false],
        ['adds up', 2, 3, false],
      ],
    ],
    [
      'an earlier stop for one of two groups: not certain',
      [rule(1, { stops: true, groups: [0] }), rule(2), rule(3)],
      [
        ['stopped', 1, 2, true],
        ['stopped', 1, 3, true],
        ['adds up', 2, 3, false],
      ],
    ],
    ['ends today', [rule(1, { to: '2026-06-01' })], []],
    ['two coupons: one for each cart', [rule(1, { coupon: true }), rule(2, { coupon: true })], []],
    ['a coupon and an automatic one', [rule(1, { coupon: true }), rule(2)], [['adds up', 1, 2, false]]],
    ['conditions', [rule(1, { conditional: true }), rule(2)], [['adds up', 1, 2, false]]],
    [
      'priority decides the order, not the id',
      [rule(1, { priority: 5 }), rule(2, { priority: 1, stops: true })],
      [['stopped', 2, 1, true]],
    ],
  ])('%s', (_what, rules, expected) => {
    expect(kinds(...rules)).toEqual(expected);
  });

  it('agrees with the order in which the store applies rules', () => {
    // Every order that equal priorities allow, up to the first rule that stops.
    const orders = (rules: ActiveRule[]): ActiveRule[][] =>
      rules.length === 0
        ? [[]]
        : rules
            .filter((r) => rules.every((x) => x.priority >= r.priority))
            .flatMap((r) => orders(rules.filter((x) => x !== r)).map((rest) => [r, ...rest]));
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const some = [[1], [2], [1, 2]];
    for (let round = 0; round < 1_500; round++) {
      const rules = Array.from({ length: 3 + pick(2) }, (_, i) =>
        rule(i + 1, {
          priority: 1 + pick(4),
          stops: pick(2) === 0,
          websites: some[pick(3)] as number[],
          groups: some[pick(3)] as number[],
        }),
      );
      // For each cart: the rules it could get, and those it gets in each order.
      const carts = [1, 2].flatMap((site) =>
        [1, 2].flatMap((group) => {
          const fit = rules.filter((r) => r.websites.includes(site) && r.groups.includes(group));
          return orders(fit).map((o) => {
            const stop = o.findIndex((r) => r.stops);
            const got = stop < 0 ? o : o.slice(0, stop + 1);
            return { fit: fit.map((r) => r.id), got: got.map((r) => r.id) };
          });
        }),
      );
      const found = ruleConflicts(rules, '2026-06-01');
      const what = JSON.stringify({ rules, found });
      for (const f of found.filter((x) => x['certain'] === true && x['kind'] !== 'undefined winner')) {
        const [a, b] = [f['rule_id'] as number, f['other_rule_id'] as number];
        for (const c of carts.filter((x) => x.fit.includes(a) && x.fit.includes(b)))
          expect([c.got.includes(a), c.got.includes(b)], what).toEqual([true, f['kind'] === 'adds up']);
      }
      for (const r of rules)
        if (!carts.some((c) => c.got.includes(r.id)))
          expect(
            found.some((f) => f['rule_id'] === r.id || f['other_rule_id'] === r.id),
            what,
          ).toBe(true);
    }
  });

  it('is not certain of a rule that a customer gets once, or that needs several items', () => {
    const base = { rule_id: 1, website_ids: [1], customer_group_ids: [0], coupon_type: 'NO_COUPON' };
    expect(activeRule(base, undefined)?.conditional).toBe(false);
    expect(activeRule({ ...base, uses_per_customer: 1 }, undefined)?.conditional).toBe(true);
    expect(activeRule({ ...base, discount_step: 2 }, undefined)?.conditional).toBe(true);
    expect(activeRule({ ...base, discount_step: 1 }, undefined)?.conditional).toBe(false);
  });

  it('says from when a finding holds', () => {
    const [f] = ruleConflicts([rule(1, { from: '2027-01-01', stops: true }), rule(2)], '2026-06-01');
    expect(f).toMatchObject({ kind: 'stopped', from: '2027-01-01' });
    expect(f?.['explanation']).toMatch(/^Not yet, only from 2027-01-01\./);
  });

  it('takes no time over the endless lists of a broken store', () => {
    const website_ids = Array.from({ length: 200_000 }, (_, i) => i + 1);
    const long = (rule_id: number) =>
      activeRule(
        { rule_id, website_ids, customer_group_ids: website_ids, coupon_type: 'NO_COUPON' },
        undefined,
      ) as ActiveRule;
    expect(long(1).websites).toHaveLength(1_000);
    expect(ruleConflicts([long(1), long(2)], '2026-06-01')).toHaveLength(1);
    // As many as the report reads, each in the way of all others, with ids that overlap in part.
    for (const priority of [() => 1, (i: number) => i]) {
      const many = Array.from({ length: 300 }, (_, i) =>
        rule(i, {
          priority: priority(i),
          stops: true,
          websites: website_ids.slice(i, i + 1_000),
          groups: [0, i % 7],
        }),
      );
      // The best of three: one run can wait for the processor while other suites have it.
      const times = [1, 2, 3].map(() => {
        const started = performance.now();
        ruleConflicts(many, '2026-06-01');
        return performance.now() - started;
      });
      expect(Math.min(...times)).toBeLessThan(3_000);
    }
  });

  it('reads the words of REST, and drops a rule of no visible website', () => {
    const r = {
      rule_id: 4,
      website_ids: [1, 2],
      customer_group_ids: [0],
      to_date: '2026-06-30',
      coupon_type: 'NO_COUPON',
      stop_rules_processing: true,
      condition: { condition_type: 'x', conditions: [{ condition_type: 'y' }] },
    };
    expect(activeRule(r, undefined)).toMatchObject({ websites: [1, 2], coupon: false, conditional: true });
    expect(activeRule({ ...r, coupon_type: 'SPECIFIC_COUPON' }, [2])).toMatchObject({
      websites: [2],
      coupon: true,
    });
    expect(activeRule(r, [3])).toBeUndefined();
    // A rule that does not say where it is for is not shown to a person with a limit.
    expect(activeRule({ rule_id: 5 }, [1])).toBeUndefined();
  });
});

describe('store views', () => {
  it('shows only what differs, and which store views share a value', async () => {
    const t = await connectShop();
    const r = await t.call('compare_store_views', { sku: 'MUG-1', store_views: ['default', 'fr'] });
    expect(r.structured['store_views']).toEqual(['default', 'fr']);
    expect(rows(r, 'differences')).toEqual([
      { attribute: 'name', store_views: ['default'], value: 'Mug' },
      { attribute: 'name', store_views: ['fr'], value: 'Tasse' },
      { attribute: 'description', store_views: ['default'], value: 'A mug' },
      { attribute: 'description', store_views: ['fr'], value: '(no value)' },
    ]);
  });

  it('needs two known store views, and says so before it reads the product', async () => {
    const t = await connectShop();
    // Only one of the invented store views is active.
    const one = await t.call('compare_store_views', { sku: 'MUG-1' });
    expect(one.text).toMatch(/^SAB_INPUT_INVALID: Two store views/);
    const unknown = await t.call('compare_store_views', { sku: 'MUG-1', store_views: ['default', 'nope'] });
    expect(unknown.text).toMatch(/^SAB_INPUT_INVALID: There is no store view/);
    for (const q of [...one.requests, ...unknown.requests]) expect(q.path).toMatch(/storeViews$/);
  });

  it('reads only store views that a person with a limit may see', async () => {
    const shop = twoSites();
    shop.views.push({ id: 3, code: 'base_de', website_id: 1, store_group_id: 1, is_active: 1 });
    const t = await connectShop({ shop, connection: LIMIT });
    const r = await t.call('compare_store_views', { sku: 'MUG-1' });
    expect(r.isError, r.text).toBe(false);
    expect(r.structured['store_views']).toEqual(['default', 'base_de']);
    expect(r.text + JSON.stringify(r.structured)).not.toMatch(OUTSIDE);
    const theirs = await t.call('compare_store_views', { sku: 'MUG-1', store_views: ['qxz_view'] });
    const none = await t.call('compare_store_views', { sku: 'MUG-1', store_views: ['nope'] });
    expect(theirs.text).toMatch(/^SAB_STORE_NOT_GRANTED/);
    expect(none.text).toBe(theirs.text);
  });
});
