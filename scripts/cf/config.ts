// SPDX-License-Identifier: Apache-2.0
// The deployment configuration, apps/worker/wrangler.deploy.jsonc: what the release says, what the operator added and
// what setup knows.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { CRONS } from '../../apps/worker/src/crons.ts';

export type Json = Record<string, unknown>;

export class SetupError extends Error {
  override readonly name = 'SetupError';
}

/** Outbound requests may only reach the public internet (ADR-0018). */
const PUBLIC_FETCH = 'global_fetch_strictly_public';

/** JSON with comments and trailing commas, as wrangler.jsonc is written. */
export function parseJsonc(text: string): Json {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      // What is before a closing bracket is outside every string.
      if (c === '}' || c === ']') out = out.replace(/,\s*$/, '');
      out += c;
      i++;
    }
  }
  return JSON.parse(out) as Json;
}

export function readJsonc(path: string): Json | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return parseJsonc(readFileSync(path, 'utf8'));
  } catch {
    throw new SetupError(`${path} is not valid JSON. Fix it, or delete it and setup writes it again.`);
  }
}

export interface Database {
  readonly binding: string;
  readonly database_name: string;
  readonly database_id: string;
}

export const databasesOf = (config: Json | undefined): Database[] =>
  (config?.['d1_databases'] as Database[] | undefined) ?? [];

export const varsOf = (config: Json | undefined): Record<string, string | undefined> =>
  (config?.['vars'] as Record<string, string> | undefined) ?? {};

/** Secrets of the Worker: setup rewrites the file, and none may be in it. */
const SECRET_VAR = /^SAB_(?:[A-Z]+_CLIENT_SECRET|MASTER_KEY(?:_PREVIOUS)?|OTEL_HEADERS)$/;

export function refuseSecretVars(config: Json | undefined): void {
  // Names only, never a value.
  const found = Object.keys(varsOf(config)).filter((name) => SECRET_VAR.test(name));
  if (found.length > 0)
    throw new SetupError(
      `${found.join(', ')} must not be in "vars": it is a secret. Remove it from the file and store it with \`wrangler secret put <name>\` (docs/guide/cloudflare.md).`,
    );
}

export interface ConfigInput {
  readonly base: Json;
  /** The configuration of an earlier run, with whatever the operator added. */
  readonly existing: Json | undefined;
  readonly name: string;
  readonly database: string;
  readonly databaseId: string;
  readonly plan: string;
  /** Unknown until the first deploy has told the workers.dev address. */
  readonly publicUrl: string | undefined;
}

/** What an operator may change in the file, besides `vars`. Everything else comes from the release each time. */
const OPERATOR_KEYS = [
  'account_id',
  'limits',
  'logpush',
  'observability',
  'placement',
  'ratelimits',
  'tail_consumers',
];

/** Requests a minute from one address, in each location of Cloudflare: room for an office behind one address. */
const EDGE_LIMIT = 600;

/**
 * The limit that keeps a flood away from the database. Limits with the same number share their counters in the whole
 * account, so the number comes from the name of the Worker, which is unique there, and stays the same in every run.
 */
function edgeLimit(worker: string): Json {
  const hash = createHash('sha256').update(worker).digest().readUInt32BE(0);
  return {
    name: 'EDGE_RATE_LIMIT',
    namespace_id: String(100_000 + (hash % 900_000)),
    simple: { limit: EDGE_LIMIT, period: 60 },
  };
}

export function buildConfig(i: ConfigInput): Json {
  const config: Json = { ...i.base };
  delete config['$schema'];
  for (const key of OPERATOR_KEYS) {
    const kept = i.existing?.[key];
    // What releases before 0.8 wrote was nobody's choice, and it logs sign-in codes and tokens.
    if (kept === undefined || (key === 'observability' && JSON.stringify(kept) === '{"enabled":true}'))
      continue;
    config[key] = kept;
  }
  const flags = (i.base['compatibility_flags'] as string[] | undefined) ?? [];
  config['compatibility_flags'] = [...new Set([...flags, PUBLIC_FETCH])];
  config['name'] = i.name;
  config['d1_databases'] = [
    ...databasesOf(config).filter((d) => d.binding !== 'DB'),
    { binding: 'DB', database_name: i.database, database_id: i.databaseId },
  ];
  config['triggers'] = { crons: [...CRONS] };
  // A call makes several trips to the database and the store: running near them saves more than it costs.
  config['placement'] ??= { mode: 'smart' };
  // An empty list of the operator stays empty: that turns the limit off.
  config['ratelimits'] ??= [edgeLimit(i.name)];
  const vars: Record<string, string | undefined> = {
    ...varsOf(i.base),
    ...varsOf(i.existing),
    SAB_PLAN: i.plan,
  };
  delete vars['SAB_PUBLIC_URL'];
  config['vars'] = vars;
  if (i.publicUrl === undefined) return config;
  vars['SAB_PUBLIC_URL'] = i.publicUrl;
  const host = new URL(i.publicUrl).hostname;
  config['workers_dev'] = host.endsWith('.workers.dev');
  if (config['workers_dev']) delete config['routes'];
  else config['routes'] = [{ pattern: host, custom_domain: true }];
  return config;
}
