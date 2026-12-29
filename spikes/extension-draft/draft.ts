// SPDX-License-Identifier: Apache-2.0
// Spike P0-05: drafts an extension manifest from what a store says about itself (its REST schema). What the schema
// does not say is written as TODO.

interface Def {
  type?: string;
  $ref?: string;
  items?: Def;
  properties?: Record<string, Def>;
}
interface Operation {
  parameters?: Array<{ name: string; in: string }>;
  responses?: Record<string, { schema?: Def }>;
}
export interface Schema {
  paths: Record<string, Record<string, Operation>>;
  definitions: Record<string, Def>;
}
export interface DraftTool {
  title: string;
  description: string;
  operation: string;
  fields: string[];
  personalData?: string[];
  storeScope: 'hidden' | 'global' | { filter: string } | { check: string };
}
export interface Manifest {
  apiVersion: string;
  id: string;
  version: string;
  title: string;
  requires: { modules: string[] };
  operations: Record<string, { rest: string; search?: Record<string, string[]> | string; sort?: string[] }>;
  lookups?: Record<string, { operation: string; key: string; label: string }>;
  tools: Record<string, DraftTool>;
}

const PERSONAL_RE =
  /(^|_)(email|name|firstname|lastname|phone|telephone|street|address|comment|message|ip|dob)(_|$)/;
const TODO = 'TODO';

const resolve = (s: Schema, d: Def | undefined): Def =>
  d?.$ref === undefined ? (d ?? {}) : (s.definitions[d.$ref.split('/').pop() ?? ''] ?? {});

/** The fields of a row: of `items` for a search result or an array, else of the object. Nested objects are left out. */
export function rowFields(s: Schema, response: Def | undefined): { list: boolean; fields: string[] } {
  let d = resolve(s, response);
  let list = false;
  const items = d.type === 'array' ? d.items : d.properties?.['items']?.items;
  if (items !== undefined && (d.type === 'array' || 'search_criteria' in (d.properties ?? {}))) {
    list = true;
    d = resolve(s, items);
  }
  const fields = Object.entries(d.properties ?? {})
    .filter(([, v]) => v.$ref === undefined && v.type !== 'array')
    .map(([k]) => k);
  return { list, fields };
}

/** `/V1/rma/{rmaId}/items` becomes `rma_items`. */
const nameOf = (path: string): string =>
  path
    .replace(/^\/V\d+\//, '')
    .split('/')
    .map((p) => (p.startsWith('{') ? (path.endsWith(p) ? `by_${p.slice(1, -1)}` : '') : p))
    .filter((p) => p !== '')
    .join('_')
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();

export function draft(s: Schema, id: string, module: string, prefix: string): Manifest {
  const out: Manifest = {
    apiVersion: 'storeadmin-bridge/v1alpha1',
    id,
    version: '0.1.0',
    title: `${TODO} (unofficial)`,
    requires: { modules: [module] },
    operations: {},
    tools: {},
  };
  for (const [path, methods] of Object.entries(s.paths)) {
    const op = methods['get'];
    if (op === undefined || !(path === prefix || path.startsWith(`${prefix}/`))) continue;
    const name = nameOf(path);
    const { fields } = rowFields(s, op.responses?.['200']?.schema);
    const searchable = (op.parameters ?? []).some((p) => p.name.startsWith('searchCriteria'));
    out.operations[name] = {
      rest: `GET ${path}`,
      ...(searchable ? { search: `${TODO}: the schema does not say which fields can be searched` } : {}),
    };
    const personalData = fields.filter((f) => PERSONAL_RE.test(f));
    out.tools[name] = {
      title: TODO,
      description: TODO,
      operation: name,
      fields,
      ...(personalData.length === 0 ? {} : { personalData }),
      storeScope: fields.includes('store_id')
        ? searchable
          ? { filter: 'store_id' }
          : { check: 'store_id' }
        : 'hidden',
    };
  }
  return out;
}
