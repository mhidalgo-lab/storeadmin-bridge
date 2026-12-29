// SPDX-License-Identifier: Apache-2.0
// Reading an answer: where its rows are, and only the declared fields of each (ADR-0014).

export type Row = Record<string, unknown>;

const isObject = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The value at a dotted path, own properties only. */
export function at(value: unknown, path: string): unknown {
  let v = value;
  for (const key of path.split('.')) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, key)) return undefined;
    v = (v as Row)[key];
  }
  return v;
}

const MAX_NESTED_LISTS = 8;

interface Tree extends Map<string, Tree> {}

function treeOf(fields: readonly string[]): Tree {
  const root: Tree = new Map();
  for (const field of fields) {
    let node = root;
    for (const key of field.split('.')) {
      let next = node.get(key);
      if (next === undefined) {
        next = new Map();
        node.set(key, next);
      }
      node = next;
    }
  }
  return root;
}

/** `['id', 'items.sku', 'items.qty']` as Magento's `fields` parameter: `id,items[sku,qty]`. */
export function fieldsParam(fields: readonly string[]): string {
  const write = (t: Tree): string =>
    [...t].map(([k, v]) => (v.size === 0 ? k : `${k}[${write(v)}]`)).join(',');
  return write(treeOf(fields));
}

/** Only these fields of a record. A dot also goes through a list: `items.sku` is the sku of every item. */
export function pickFields(row: unknown, fields: readonly string[]): Row {
  const pick = (v: unknown, t: Tree, lists = 0): unknown => {
    if (t.size === 0) return v;
    // Lists in lists without end would overflow the stack, and no real answer has them.
    if (Array.isArray(v)) return lists < MAX_NESTED_LISTS ? v.map((x) => pick(x, t, lists + 1)) : undefined;
    if (!isObject(v)) return undefined;
    const out: Row = {};
    for (const [k, sub] of t) {
      const x = Object.hasOwn(v, k) ? pick(v[k], sub) : undefined;
      if (x !== undefined) Object.defineProperty(out, k, { value: x, enumerable: true, writable: true });
    }
    return out;
  };
  const picked = pick(isObject(row) ? row : {}, treeOf(fields));
  return isObject(picked) ? picked : {};
}

/** The rows of a list, or undefined when there is no list there. A page past the end is `null`: no rows. */
export function rowsOf(value: unknown, keyed: boolean): unknown[] | undefined {
  if (value === null || value === undefined) return [];
  if (!keyed) return Array.isArray(value) ? value : undefined;
  // Some answers are a list of such objects, one for each group: the rows of all of them.
  // PHP writes an empty one as `[]`.
  const groups = (Array.isArray(value) ? value : [value]).filter((g) => !Array.isArray(g) || g.length > 0);
  return groups.every(isObject) ? groups.flatMap((g) => Object.values(g)) : undefined;
}
