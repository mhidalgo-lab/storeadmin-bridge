// SPDX-License-Identifier: Apache-2.0
// What the team server adds to MCP Tasks (ADR-0030): what a task is bound to, and the audit rows of its start and of a
// cancel. The tasks themselves are kept in the memory of the process by core.

import { hashToken, type ResolvedAccess } from '@storeadmin-bridge/auth';
import { isTaskCapable, type TaskView, type Toolset } from '@storeadmin-bridge/core';
import type { AccessRow, NewAuditRecord } from '@storeadmin-bridge/storage';
import type { ToolAuditContext } from './audit.ts';
import type { Composed } from './registries.ts';

const sorted = (list: readonly string[] = []): string[] => [...list].sort();

/**
 * What a result depends on in the extensions of a workspace: for each one that is in use, the version that is pinned and
 * whether this server runs it, or why not (paused, not deployed, and so on). Anything else that changes what an
 * extension does for a workspace goes here.
 */
const extensionState = (
  row: AccessRow,
  { connection }: ResolvedAccess,
  leftOut: Composed['leftOut'],
): string[] =>
  row.extensions
    .filter((e) => connection.extensions?.includes(e.extensionId))
    .map((e) => `${e.extensionId}@${e.digest}:${leftOut.get(e.extensionId) ?? 'runs'}`)
    .sort();

/**
 * Everything of an access that decides what a task may have read. A result is only given to a request that computes the
 * same, so any change of it, wider or narrower, loses the result.
 */
export async function taskView(
  row: AccessRow,
  access: ResolvedAccess,
  { leftOut }: Composed,
  toolset: Toolset,
): Promise<TaskView> {
  const { connection } = access;
  const limit = connection.storeLimit;
  const scope = await hashToken(
    JSON.stringify([
      // The credential and its revision.
      connection.key,
      connection.url,
      connection.platform,
      connection.storeView ?? null,
      sorted(connection.packs),
      extensionState(row, access, leftOut),
      connection.customerData === true,
      limit === undefined ? null : [sorted(limit.websites), sorted(limit.storeViews)],
    ]),
  );
  // Not what the store is seen to offer, which a look in the background can change at any time.
  const tools = new Set(
    toolset
      .possible()
      .filter(isTaskCapable)
      .map((t) => t.name),
  );
  return { scope, tools };
}

/** The row of the start or the cancel of a task. The row of the call itself is written when its work ends. */
export function taskAuditRow(
  action: 'create' | 'cancel',
  tool: string,
  who: ToolAuditContext,
  at: number,
  requestId: string,
  argNames: readonly string[] = [],
): NewAuditRecord {
  return {
    at,
    kind: 'tool',
    action: `tasks.${action}.${tool}`,
    outcome: 'ok',
    userId: who.userId,
    tokenId: who.tokenId,
    workspaceId: who.workspaceId,
    argNames: [...argNames],
    requestId,
  };
}
