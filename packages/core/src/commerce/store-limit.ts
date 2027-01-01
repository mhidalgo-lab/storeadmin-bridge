// SPDX-License-Identifier: Apache-2.0
// What a person limited to some websites or store views may see (ADR-0017). A store does not narrow a credential by
// website, so the limit is ours: codes become ids here, and whatever cannot be worked out refuses the call.

import type { ToolContext } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { CACHE_MODEL } from '../query-cache.ts';
import { together } from '../together.ts';
import type { Row } from './answer.ts';
import { type Connection, connectionKey, STORE_VIEW_RE, type StoreLimit } from './connection.ts';
import type { OperationInput } from './request.ts';
import type { OperationResult } from './run.ts';

export const storeViews: Operation = defineOperation(
  'store.views',
  { rest: 'GET /V1/store/storeViews' },
  undefined,
  CACHE_MODEL,
);
export const websites: Operation = defineOperation(
  'store.websites',
  { rest: 'GET /V1/store/websites' },
  undefined,
  CACHE_MODEL,
);
export const storeGroups: Operation = defineOperation(
  'store.groups',
  { rest: 'GET /V1/store/storeGroups' },
  undefined,
  CACHE_MODEL,
);

/** How long the lists of a store are kept, per credential. */
export const STRUCTURE_TTL_MS = 300_000;
/** More of them than this would not fit into the filter of a search, so such a limit is refused. */
const MAX_VISIBLE = 500;

/** The store views, websites and groups of a store. The same for everybody who uses the credential. */
export interface StoreStructure {
  readonly views: ReadonlyArray<{
    readonly id: number;
    readonly code: string;
    readonly name: unknown;
    readonly active: boolean;
    readonly websiteId: number;
    readonly groupId: number;
  }>;
  readonly websites: ReadonlyArray<{ readonly id: number; readonly code: string }>;
  readonly groups: ReadonlyArray<{
    readonly id: number;
    readonly name: unknown;
    readonly websiteId: number | undefined;
    readonly rootCategoryId: number | undefined;
  }>;
}

export interface VisibleView {
  readonly id: number;
  readonly code: string;
  readonly name: unknown;
  readonly active: boolean;
  readonly websiteId: number;
  readonly websiteCode: string;
  readonly groupId: number;
  readonly storeName: unknown;
  readonly rootCategoryId: number | undefined;
}

/** A limit as ids of one store. Every list holds only what the person may see. */
export interface Visible {
  readonly views: readonly VisibleView[];
  readonly viewIds: readonly number[];
  readonly websiteIds: readonly number[];
  readonly websiteCodes: readonly string[];
  readonly rootCategoryIds: readonly number[];
}

const unreadable = () =>
  new SabError(
    ErrorCode.UpstreamError,
    'The websites and store views of the store could not be read, so the limit to some of them cannot be applied.',
  );

/** A positive whole number, or nothing. 0 is the administration, which nobody sees. */
const idOf = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};
const codeOf = (v: unknown): string | undefined =>
  typeof v === 'string' && STORE_VIEW_RE.test(v) && v !== 'admin' ? v : undefined;

type Run = (op: Operation, input: OperationInput) => Promise<OperationResult>;

async function readStructure(run: Run): Promise<StoreStructure> {
  const all = async (op: Operation, fields: string[]): Promise<readonly Row[]> => {
    // These endpoints have no pages: every row is taken, or a store with many views would lose some.
    const got = await run(op, { fields, all: true });
    if (got.kind !== 'list' || got.rows.length === 0) throw unreadable();
    return got.rows;
  };
  const [views, sites, groups] = await together([
    all(storeViews, ['id', 'code', 'name', 'website_id', 'store_group_id', 'is_active']),
    all(websites, ['id', 'code']),
    all(storeGroups, ['id', 'name', 'website_id', 'root_category_id']),
  ]);
  return {
    views: views.flatMap((v) => {
      const [id, code, websiteId] = [idOf(v['id']), codeOf(v['code']), idOf(v['website_id'])];
      const groupId = idOf(v['store_group_id']) ?? 0;
      const active = v['is_active'] === true || Number(v['is_active']) === 1;
      return id === undefined || code === undefined || websiteId === undefined
        ? []
        : [{ id, code, name: v['name'], active, websiteId, groupId }];
    }),
    websites: sites.flatMap((w) => {
      const [id, code] = [idOf(w['id']), codeOf(w['code'])];
      return id === undefined || code === undefined ? [] : [{ id, code }];
    }),
    groups: groups.flatMap((g) => {
      const id = idOf(g['id']);
      return id === undefined
        ? []
        : [
            {
              id,
              name: g['name'],
              websiteId: idOf(g['website_id']),
              rootCategoryId: idOf(g['root_category_id']),
            },
          ];
    }),
  };
}

/** The lists of the store, from the cache of the host or with three requests. */
export async function storeStructure(
  ctx: ToolContext,
  connection: Connection,
  run: Run,
): Promise<StoreStructure> {
  const key = connectionKey(connection);
  const kept = ctx.structures?.get(key);
  if (kept !== undefined) return kept;
  const read = await readStructure(run);
  ctx.structures?.set(key, read, STRUCTURE_TTL_MS);
  return read;
}

/** A view is visible when it or its website is listed. Nothing visible refuses: there is no way to "everything". */
export function visibleIn(structure: StoreStructure, limit: StoreLimit): Visible {
  const listed = structure.websites.filter((w) => limit.websites.includes(w.code));
  const views = structure.views.flatMap((v): VisibleView[] => {
    const site = structure.websites.find((w) => w.id === v.websiteId);
    if (site === undefined || !(limit.storeViews.includes(v.code) || limit.websites.includes(site.code)))
      return [];
    const group = structure.groups.find((g) => g.id === v.groupId);
    return [{ ...v, websiteCode: site.code, storeName: group?.name, rootCategoryId: group?.rootCategoryId }];
  });
  const websiteIds = [...new Set([...listed.map((w) => w.id), ...views.map((v) => v.websiteId)])];
  if (views.length === 0)
    throw new SabError(
      ErrorCode.StoreNotGranted,
      'This store has none of the websites and store views that you may see.',
      { hint: 'Ask the person who manages this server to check the codes of your limit.' },
    );
  if (views.length > MAX_VISIBLE || websiteIds.length > MAX_VISIBLE)
    throw new SabError(
      ErrorCode.NotSupported,
      'Your limit holds more store views than this server can filter.',
      {
        hint: `A limit may cover at most ${MAX_VISIBLE} store views and websites.`,
      },
    );
  const roots = [
    ...views.map((v) => v.rootCategoryId),
    ...structure.groups.filter((g) => listed.some((w) => w.id === g.websiteId)).map((g) => g.rootCategoryId),
  ];
  return {
    views,
    viewIds: views.map((v) => v.id),
    websiteIds,
    websiteCodes: structure.websites.filter((w) => websiteIds.includes(w.id)).map((w) => w.code),
    rootCategoryIds: [...new Set(roots.filter((r): r is number => r !== undefined))],
  };
}

export const notGranted = (): SabError =>
  new SabError(ErrorCode.StoreNotGranted, 'You may not see a store view with this code.', {
    hint: 'list_stores shows the store views you may see.',
  });

/** Ends the call: `attempt` does not take it for a part that is not known. */
export class OutsideLimitError extends SabError {}

/** A row outside the limit: the store did not keep to the filter, so nothing of the answer can be trusted. */
export const outsideLimit = (): SabError =>
  new OutsideLimitError(
    ErrorCode.UpstreamError,
    'The store returned records outside your limit, although they were filtered out. Nothing is shown.',
    { hint: 'A module of the store may ignore the filter. Tell the person who manages this server.' },
  );
