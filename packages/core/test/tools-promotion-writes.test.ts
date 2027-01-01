// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { builtInRegistry, type ToolDefinition } from '../src/index.ts';
import { couponShop } from './harness/packs/promotion-writes.ts';
import { writeSetup } from './harness/writes.ts';

const tools = builtInRegistry()
  .list()
  .filter((t) => t.pack === 'promotion-writes') as ToolDefinition[];
const cost = (name: string) => tools.find((t) => t.name === name)?.cost as number;

const setup = async (mark?: (t: string) => string) => {
  const shop = couponShop(mark);
  const s = await writeSetup({ tools, store: shop.store });
  return Object.assign(s, shop);
};
type Setup = Awaited<ReturnType<typeof setup>>;
const question = (s: Setup) => s.asked[0] as Setup['asked'][number];
const boxes = (s: Setup) => Object.keys(question(s).requestedSchema?.properties ?? {});
const outside = (text: string) =>
  text.replace(/<untrusted-data id="([0-9a-f]{16})"[^>]*>[\s\S]*?<\/untrusted-data id="\1">/g, '');

describe('create_coupon', () => {
  it('shows what the code gives, and adds it beside the code of the rule', async () => {
    const s = await setup();
    const r = await s.call({ rule_id: 4, code: 'SUMMER' }, 'create_coupon');
    expect(r.structured['status'], r.text).toBe('done');
    expect(s.writes()[0]?.body).toEqual({
      coupon: { rule_id: 4, code: 'SUMMER', is_primary: false, type: 0 },
    });
    const { message } = question(s);
    for (const line of [
      '- Name of the rule: "Welcome"',
      '- Discount: "10 percent off each item it applies to"',
      '- Websites: "base (1)"',
      '- Rule is active: true',
      '- Last day: "2026-12-31"',
      '- Uses of each code (from the rule): 100',
      'may not show it',
    ])
      expect(message).toContain(line);
    // Planned twice, written once, read back.
    expect(s.requests.length).toBeLessThanOrEqual(cost('create_coupon') + 4);
    expect(r.text).toContain('Uses per customer');
  });

  it('makes it the code of a rule that has none', async () => {
    const s = await setup();
    s.coupons.length = 0;
    await s.call({ rule_id: 4, code: 'FIRST' }, 'create_coupon');
    expect(s.writes()[0]?.body).toMatchObject({ coupon: { is_primary: true } });
  });

  it.each([
    [1, 'A', /takes no coupon/],
    [6, 'A', /generate_coupons/],
    [4, 'welcome', /exists already/],
    [4, ' A', /code/],
  ])('refuses rule %i with code %j', async (rule_id, code, message) => {
    const s = await setup();
    const r = await s.call({ rule_id, code }, 'create_coupon');
    expect(r.text).toMatch(/^SAB_INPUT_INVALID/);
    expect(r.text).toMatch(message);
    expect(s.writes()).toEqual([]);
  });

  it('does not know a rule that is not there', async () => {
    expect((await (await setup()).call({ rule_id: 9, code: 'A' }, 'create_coupon')).text).toMatch(
      /^SAB_NOT_FOUND/,
    );
  });

  it('takes no limits of use and no expiry date, which the store would not apply', async () => {
    for (const extra of [{ usage_limit: 1 }, { expiration_date: '2027-01-01' }])
      expect((await (await setup()).call({ rule_id: 4, code: 'A', ...extra }, 'create_coupon')).isError).toBe(
        true,
      );
  });
});

describe('generate_coupons', () => {
  it('asks in a box of its own and answers with the codes, inside the envelope', async () => {
    const s = await setup((t) => `CANARY${t}`);
    const r = await s.call({ rule_id: 6, quantity: 3, prefix: 'P-' }, 'generate_coupons');
    expect(r.structured['status'], r.text).toBe('done');
    expect(boxes(s)).toEqual(['approve', 'codes']);
    expect(question(s).requestedSchema?.properties['codes']).toMatchObject({
      title: 'Make 3 new codes that each give this discount',
    });
    expect(question(s).message).toContain('"5 off the whole cart"');
    expect(s.writes()[0]?.body).toEqual({
      couponSpec: { rule_id: 6, quantity: 3, length: 12, format: 'alphanum', prefix: 'P-' },
    });
    expect(r.text).toContain('P-CANARYAB000002');
    expect(outside(r.text)).not.toContain('CANARY');
    expect(s.requests.length).toBeLessThanOrEqual(cost('generate_coupons') + 2);
    // The log names what was done, never a code.
    expect(s.logs.join()).not.toContain('CANARY');
  });

  it('does not say that nothing changed when the store stops half way', async () => {
    const shop = couponShop();
    const s = await writeSetup({
      tools,
      store: (r) => (r.path.endsWith('/coupons/generate') ? [400, { message: 'Stopped.' }] : shop.store(r)),
    });
    const r = await s.call({ rule_id: 6, quantity: 3 }, 'generate_coupons');
    expect(r.text).toMatch(/^SAB_WRITE_OUTCOME_UNKNOWN/);
    expect(r.text).not.toContain('Nothing changed');
    expect(s.writes()).toHaveLength(1);
  });

  it.each([
    [{ rule_id: 4, quantity: 1 }, /create_coupon/],
    [{ rule_id: 1, quantity: 1 }, /takes no coupon/],
    [{ rule_id: 6, quantity: 101 }, /quantity/],
    [{ rule_id: 6, quantity: 1, length: 4 }, /length/],
    [{ rule_id: 6, quantity: 1, prefix: 'a b' }, /prefix/],
  ])('refuses %j', async (args, message) => {
    const s = await setup();
    const r = await s.call(args, 'generate_coupons');
    expect(r.text).toMatch(/^SAB_INPUT_INVALID/);
    expect(r.text).toMatch(message);
    expect(s.writes()).toEqual([]);
  });
});
