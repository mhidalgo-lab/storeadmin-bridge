// SPDX-License-Identifier: Apache-2.0
// The usage view of quotas (ADR-0028): for a page of a workspace's grants, the quota that applies to each and what it
// used in the current UTC day and month. For the admin API and the panel. Four queries whatever the size of the page.
import {
  effectiveQuotas,
  type GrantRecord,
  NO_USAGE,
  type QuotaCounts,
  type QuotaSettings,
  quotaPeriods,
} from '@storeadmin-bridge/storage';
import { pageRequest, type Req } from './frame.ts';
import { PageQuery } from './schemas.ts';
import { workspaceOf } from './workspaces.ts';

export interface GrantUsage {
  readonly grantId: string;
  readonly userId: string;
  /** Absent for a person outside the first page of people: a page of usage reads them once, not one by one. */
  readonly email?: string;
  /** The quotas that apply to this grant (its own over the workspace's). Empty: none, and nothing is counted. */
  readonly quotas: QuotaSettings;
  /** Absent when no quota applies. */
  readonly usage?: QuotaCounts;
}

export interface WorkspaceUsage {
  readonly items: readonly GrantUsage[];
  readonly next?: string;
  readonly dayResetsAt: number;
  readonly monthResetsAt: number;
}

export async function workspaceUsage(q: Req): Promise<WorkspaceUsage> {
  const { storage } = q.deps;
  const workspace = await workspaceOf(q);
  const grants = await storage.grants.list({
    ...pageRequest(q.query(PageQuery)),
    workspaceId: workspace.id,
  });
  const rows = grants.items.map((grant: GrantRecord) => ({
    grant,
    quotas: effectiveQuotas(workspace.quotas, grant.quotas),
  }));
  const counted = rows.filter((r) => Object.keys(r.quotas).length > 0);
  const counts = await storage.quotas.usage(
    counted.map((r) => r.grant.id),
    q.now,
  );
  const people = new Map((await storage.users.list({ limit: 100 })).items.map((u) => [u.id, u.email]));
  const periods = quotaPeriods(q.now);
  return {
    items: rows.map(({ grant, quotas }) => {
      const email = people.get(grant.userId);
      return {
        grantId: grant.id,
        userId: grant.userId,
        ...(email === undefined ? {} : { email }),
        quotas,
        ...(Object.keys(quotas).length === 0 ? {} : { usage: counts.get(grant.id) ?? NO_USAGE }),
      };
    }),
    ...(grants.next === undefined ? {} : { next: grants.next }),
    dayResetsAt: periods.nextDay,
    monthResetsAt: periods.nextMonth,
  };
}
