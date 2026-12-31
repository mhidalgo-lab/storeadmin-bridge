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
  /** Whether it may leave a cart or a product alone: by a condition, a number of items, or because the customer had it before. */
  readonly conditional: boolean;
}

/** No store has this many websites or groups. A broken one could send lists that take minutes to compare. */
const MAX_IDS = 1_000;
const ids = (v: unknown): number[] =>
  Array.isArray(v)
    ? [...new Set(v.slice(0, MAX_IDS).filter((x) => /^\d+$/.test(String(x))))].map(Number)
    : [];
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
    conditional:
      conditions.length > 0 ||
      r['simple_action'] === 'buy_x_get_y' ||
      num(r['discount_step']) > 1 ||
      num(r['uses_per_customer']) > 0,
  };
}

/** Sets of ids as bits: rules are compared by threes, and this takes no time however long the lists are. */
function bitsOf(lists: ReadonlyArray<readonly number[]>): bigint[] {
  const bit = new Map<number, bigint>();
  for (const id of lists.flat()) if (!bit.has(id)) bit.set(id, 1n << BigInt(bit.size));
  return lists.map((l) => l.reduce((n, id) => n | (bit.get(id) as bigint), 0n));
}
const latest = (...days: Array<string | undefined>): string | undefined =>
  days
    .filter((d) => d !== undefined)
    .sort()
    .at(-1);
const earliest = (...days: Array<string | undefined>): string | undefined =>
  days.filter((d) => d !== undefined).sort()[0];

/** Where and when two rules meet. */
interface Meeting {
  readonly websites: bigint;
  readonly groups: bigint;
  readonly from: string;
  readonly to: string | undefined;
}

type Compared = Omit<ActiveRule, 'websites' | 'groups'> & Pick<Meeting, 'websites' | 'groups'>;
/** How often a third rule is looked at. Beyond it nothing is called certain. */
const MOST_LOOKS = 500_000;

function meeting(a: Meeting | Compared, b: Compared, today: string): Meeting | undefined {
  const from = latest(a.from, b.from, today) as string;
  const to = earliest(a.to, b.to);
  if (to !== undefined && from > to) return undefined;
  const websites = a.websites & b.websites;
  const groups = a.groups & b.groups;
  return websites === 0n || groups === 0n ? undefined : { websites, groups, from, to };
}

/** What a rule that stops the others does to `later` where that one meets another: nothing, perhaps, or always. */
function blocks(stopper: Compared, later: Compared, at: Meeting, today: string): 'no' | 'perhaps' | 'always' {
  if (stopper.priority > later.priority) return 'no';
  const m = meeting(at, stopper, today);
  if (m === undefined) return 'no';
  const everywhere =
    m.websites === at.websites && m.groups === at.groups && m.from === at.from && m.to === at.to;
  return everywhere && stopper.priority < later.priority && !stopper.conditional && !stopper.coupon
    ? 'always'
    : 'perhaps';
}

export function ruleConflicts(rules: readonly ActiveRule[], today: string): Row[] {
  const found: Row[] = [];
  const websites = bitsOf(rules.map((r) => r.websites));
  const groups = bitsOf(rules.map((r) => r.groups));
  const alive = rules
    .map((r, i): Compared => ({ ...r, websites: websites[i] as bigint, groups: groups[i] as bigint }))
    .filter((r) => r.to === undefined || r.to >= today);
  let looks = 0;
  // The store takes the lowest number first.
  const inOrder = [...alive].sort((a, b) => a.priority - b.priority || a.id - b.id);
  const stoppers = inOrder.filter((r) => r.stops);
  inOrder.forEach((a, i) => {
    for (const b of inOrder.slice(i + 1)) {
      // Most stores take one coupon for each cart. The report says that these pairs are not compared.
      if (a.coupon && b.coupon) continue;
      const at = meeting(a, b, today);
      if (at === undefined) continue;
      // A third rule may stop the second one before it meets the first.
      let third: Compared | undefined;
      let never = false;
      for (const s of stoppers) {
        // In order: those after it take their turn too late.
        if (s.priority > b.priority) break;
        if (s === a || s === b) continue;
        // Where the first rule stops the others itself, one after it never has its turn.
        if (a.stops && s.priority > a.priority) break;
        // One that may is enough: from there only one that always does changes anything.
        if (third !== undefined && (s.conditional || s.coupon || s.priority === (a.stops ? a : b).priority))
          continue;
        if (++looks > MOST_LOOKS) break;
        const effect = blocks(s, a.stops ? a : b, at, today);
        if (effect === 'always') {
          never = true;
          break;
        }
        if (effect === 'perhaps') third ??= s;
      }
      if (never) continue;
      const certain =
        looks <= MOST_LOOKS &&
        third === undefined &&
        !a.conditional &&
        !b.conditional &&
        !a.coupon &&
        !b.coupon;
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
          ...(at.from > today ? { from: at.from } : {}),
          ...(at.to === undefined ? {} : { until: at.to }),
          explanation: `${at.from > today ? `Not yet, only from ${at.from}. ` : ''}${explanation}${
            third === undefined ? '' : ` Unless rule ${third.id} stops them first.`
          }`,
        });
      if (a.priority === b.priority && (a.stops || b.stops))
        add(
          'undefined winner',
          `Both have priority ${a.priority} and one stops the others${when}: which of them applies is not defined.`,
        );
      else if (a.stops)
        add(
          'stopped',
          `The first rule stops the ones after it for every product it discounts${first}: there the second gives no discount${second}.`,
        );
      else add('adds up', `Both apply to the same cart${when}: their discounts add up.`);
    }
  });
  // What is certain first; a sort keeps the order of the rest.
  found.sort((x, y) => Number(y['certain']) - Number(x['certain']));
  // Days here are in UTC. A day later the last day is over in every time zone.
  const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  for (const r of rules)
    if (r.to !== undefined && r.to < yesterday)
      found.push({
        kind: 'ended',
        certain: true,
        rule_id: r.id,
        rule: r.name,
        explanation: `It is still active, but its last day was ${r.to}: it does nothing and can be switched off.`,
      });
  return found;
}
