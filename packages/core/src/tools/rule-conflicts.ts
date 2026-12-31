// SPDX-License-Identifier: Apache-2.0
// Which active cart price rules get in each other's way. Plain values in, findings in our words out.
import type { Row } from '../commerce/answer.ts';
import { list, num, oneOf, yes } from './shared.ts';

export interface ActiveRule {
  readonly id: number;
  readonly name: unknown;
  readonly websites: readonly number[];
  readonly groups: readonly number[];
  /** Days, `2026-01-31`. */
  readonly from: string | undefined;
  readonly to: string | undefined;
  readonly priority: number;
  readonly stops: boolean;
  readonly coupon: boolean;
  /** Whether it has any condition on the cart or its products. */
  readonly conditional: boolean;
}

const ids = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((x) => /^\d+$/.test(String(x))).map(Number) : [];
const dayOf = (v: unknown): string | undefined => /^\d{4}-\d{2}-\d{2}/.exec(String(v ?? ''))?.[0];
/** REST gives words, the database numbers. */
const withoutCoupon = (v: unknown): boolean => v === 'NO_COUPON' || String(v) === '1';

/** A rule as this file needs it, only with these websites. Undefined when it is for none of them. */
export function activeRule(r: Row, sites: readonly number[] | undefined): ActiveRule | undefined {
  const websites = ids(r['website_ids']).filter((id) => sites === undefined || oneOf(sites, id));
  if (sites !== undefined && websites.length === 0) return undefined;
  const conditions = ['condition', 'action_condition'].flatMap((k) =>
    list((r[k] as Row | undefined)?.['conditions']),
  );
  return {
    id: num(r['rule_id']),
    name: r['name'],
    websites,
    groups: ids(r['customer_group_ids']),
    from: dayOf(r['from_date']),
    to: dayOf(r['to_date']),
    priority: num(r['sort_order']),
    stops: yes(r['stop_rules_processing']),
    coupon: !withoutCoupon(r['coupon_type']),
    conditional: conditions.length > 0,
  };
}

const share = (a: readonly number[], b: readonly number[]): boolean => a.some((x) => b.includes(x));
/** Both have days in common that are not over yet. */
const meet = (a: ActiveRule, b: ActiveRule, today: string): boolean => {
  const from = [a.from, b.from, today]
    .filter((d) => d !== undefined)
    .sort()
    .at(-1) as string;
  const to = [a.to, b.to].filter((d) => d !== undefined).sort()[0];
  return to === undefined || from <= to;
};

export function ruleConflicts(rules: readonly ActiveRule[], today: string): Row[] {
  const found: Row[] = [];
  const alive = rules.filter((r) => r.to === undefined || r.to >= today);
  // The store takes the lowest number first.
  const inOrder = [...alive].sort((a, b) => a.priority - b.priority || a.id - b.id);
  inOrder.forEach((a, i) => {
    for (const b of inOrder.slice(i + 1)) {
      if (!share(a.websites, b.websites) || !share(a.groups, b.groups) || !meet(a, b, today)) continue;
      // Most stores take one coupon for each cart. The report says that these pairs are not compared.
      if (a.coupon && b.coupon) continue;
      const certain = !a.conditional && !b.conditional && !a.coupon && !b.coupon;
      const when = a.coupon || b.coupon ? ' when the coupon is used' : '';
      const first = a.coupon ? ' when its coupon is used' : '';
      const second = b.coupon ? ', even with its coupon' : '';
      const add = (kind: string, explanation: string) =>
        found.push({
          kind,
          certain,
          rule_id: a.id,
          rule: a.name,
          other_rule_id: b.id,
          other_rule: b.name,
          explanation,
        });
      if (a.priority === b.priority && (a.stops || b.stops))
        add(
          'undefined winner',
          `Both have priority ${a.priority} and one stops the others${when}: which of them applies is not defined.`,
        );
      else if (a.stops)
        add(
          'stopped',
          `The first rule stops the ones after it${first}, so the second gives no discount${second}.`,
        );
      else add('adds up', `Both apply to the same cart${when}: their discounts add up.`);
    }
  });
  // What is certain first; a sort keeps the order of the rest.
  found.sort((x, y) => Number(y['certain']) - Number(x['certain']));
  for (const r of rules)
    if (r.to !== undefined && r.to < today)
      found.push({
        kind: 'ended',
        certain: true,
        rule_id: r.id,
        rule: r.name,
        explanation: `It is still active, but its last day was ${r.to}: it does nothing and can be switched off.`,
      });
  return found;
}
