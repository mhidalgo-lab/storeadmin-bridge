// SPDX-License-Identifier: Apache-2.0
// The values of a new row, in the order of its columns (`rows.ts`): for the single writes and for a configuration import.

import { bit } from './sql.ts';
import type { ExtensionVersionRecord, GrantRecord, SqlValue, WorkspaceRecord } from './types.ts';

export const quotaColumn = (quotas: object | undefined): string | null =>
  quotas === undefined || Object.keys(quotas).length === 0 ? null : JSON.stringify(quotas);

export const workspaceValues = (
  w: Omit<WorkspaceRecord, 'id' | 'createdAt'>,
  id: string,
  now: number,
): SqlValue[] => [
  id,
  w.slug,
  w.name,
  w.storeId,
  w.mode,
  w.credentialId ?? null,
  w.storeView ?? null,
  JSON.stringify(w.packs),
  bit(w.customerData),
  now,
  bit(w.writes === true),
  bit(w.writesExperimental === true),
  w.writeApproval ?? 'panel',
  quotaColumn(w.quotas),
  w.storeAdminUrl ?? null,
];

/** In the order of `VERSION_COLS`. */
export const versionValues = (
  v: Omit<ExtensionVersionRecord, 'installedAt' | 'kind'>,
  now: number,
  kind: 'manifest' | 'code',
): SqlValue[] => [v.digest, v.extensionId, v.version, v.title, now, v.installedBy ?? null, kind, v.manifest];

/** Without the extensions, which have rows of their own. */
export const grantValues = (
  g: Omit<GrantRecord, 'id' | 'createdAt' | 'extensions'>,
  id: string,
  now: number,
): SqlValue[] => [
  id,
  g.workspaceId,
  g.userId,
  JSON.stringify(g.packs),
  bit(g.customerData),
  g.storeLimit ? JSON.stringify(g.storeLimit.websites) : null,
  g.storeLimit ? JSON.stringify(g.storeLimit.storeViews) : null,
  now,
  bit(g.writes === true),
  quotaColumn(g.quotas),
];
