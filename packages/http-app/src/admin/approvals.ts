// SPDX-License-Identifier: Apache-2.0
// A person's own pending changes (ADR-0023): what the approval page reads and decides. Only in the panel, only by the
// signed-in person who asked for the change: there is no admin API and no token that does this.
import type { PendingWriteRecord } from '@storeadmin-bridge/storage';
import { deployedCode } from '../code.ts';
import { writeAuditRow, writeLimits } from '../writes.ts';
import { ApiError, forbidden, notFound } from './errors.ts';
import type { Req, Route } from './frame.ts';
import { ApprovalDecision } from './schemas.ts';

const PENDING_ID_RE = /^[0-9a-f]{32}$/;

/** What the page shows of one change. */
export interface ApprovalView {
  readonly id: string;
  readonly status: PendingWriteRecord['status'] | 'expired';
  readonly outcome?: PendingWriteRecord['outcome'];
  readonly tool: string;
  readonly operation: string;
  readonly summary: string;
  readonly changes: ReadonlyArray<{ label: string; before?: unknown; after?: unknown }>;
  readonly confirmations: ReadonlyArray<{ key: string; title: string }>;
  readonly notes: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly workspace?: { readonly name: string; readonly slug: string };
  readonly store?: { readonly name: string; readonly url: string };
  /** The device or app that asked. */
  readonly device?: string;
  /** False: it cannot be approved. */
  readonly possible: boolean;
  /** Why not, when it is not a switch of this server: the code extension that proposed it is paused. */
  readonly paused?: boolean;
}

const mine = (q: Req): string => q.actor.user.id;

/** A change of this person. Any other id, and one that does not exist, answer alike. */
async function own(q: Req): Promise<PendingWriteRecord> {
  const id = q.param('id');
  const found = PENDING_ID_RE.test(id)
    ? await q.deps.storage.pendingWrites.get(id, { userId: mine(q) })
    : undefined;
  if (found === undefined) throw notFound('pending change');
  return found;
}

/** The code extension of this change is not deployed as it was when the change was proposed. */
async function isPaused(q: Req, p: PendingWriteRecord): Promise<boolean> {
  if (p.extension === undefined) return false;
  const record = await q.deps.storage.extensions.byDigest(p.extension.digest);
  return record?.kind === 'code' && deployedCode(q.deps, p.extension.id)?.digest !== p.extension.digest;
}

/** Whether a switch of this server is off for it. */
function switchedOff(q: Req, p: PendingWriteRecord): boolean {
  const { writes } = q.deps.config;
  return writes === undefined || (p.experimental && writes.experimental !== true);
}

async function view(q: Req, p: PendingWriteRecord): Promise<ApprovalView> {
  const { storage } = q.deps;
  const workspace = await storage.workspaces.get(p.workspaceId);
  const store = workspace === undefined ? undefined : await storage.stores.get(workspace.storeId);
  const token = await storage.tokens.get(p.tokenId);
  const open = p.status === 'pending' || p.status === 'approved';
  const paused = await isPaused(q, p);
  return {
    id: p.id,
    status: open && q.now >= p.expiresAt ? 'expired' : p.status,
    ...(p.outcome === undefined ? {} : { outcome: p.outcome }),
    tool: p.tool,
    operation: p.operation,
    summary: p.summary,
    changes: p.changes as ApprovalView['changes'],
    confirmations: p.confirmations as ApprovalView['confirmations'],
    notes: p.notes,
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
    ...(workspace === undefined ? {} : { workspace: { name: workspace.name, slug: workspace.slug } }),
    ...(store === undefined ? {} : { store: { name: store.name, url: store.url } }),
    ...(token === undefined ? {} : { device: token.name }),
    possible: !paused && !switchedOff(q, p),
    ...(paused ? { paused } : {}),
  };
}

function browser(q: Req): void {
  if (q.actor.session === undefined) throw forbidden('A change is decided by a person in a browser.');
}

const over = (): ApiError =>
  new ApiError(409, 'SAB_APPROVAL_INVALID', 'This change no longer waits for an answer.', {
    hint: 'Go back to the assistant and ask it to propose the change again.',
  });
const off = (): ApiError =>
  new ApiError(409, 'SAB_WRITES_OFF', 'Changes were switched off for this since it was proposed.', {
    hint: 'Nothing was sent. Ask an owner of this server.',
  });

export function approvalRoutes(route: Route): void {
  const signedIn = { own: true } as const;

  route('GET', '/own/approvals', signedIn, async (q) => {
    browser(q);
    const items = await q.deps.storage.pendingWrites.listPending(mine(q), q.now);
    const names = new Map<string, string>();
    for (const id of new Set(items.map((p) => p.workspaceId))) {
      const workspace = await q.deps.storage.workspaces.get(id);
      if (workspace !== undefined) names.set(id, workspace.name);
    }
    return {
      body: {
        enabled: q.deps.config.writes !== undefined,
        items: items.map((p) => ({
          id: p.id,
          summary: p.summary,
          workspaceName: names.get(p.workspaceId) ?? p.connection,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
        })),
      },
    };
  });

  route('GET', '/own/approvals/:id', signedIn, async (q) => {
    browser(q);
    return { body: await view(q, await own(q)) };
  });

  // Declining takes nothing away from anybody, so it needs no recent sign-in.
  route('POST', '/own/approvals/:id/decline', signedIn, async (q) => {
    browser(q);
    const p = await own(q);
    const done = await q.deps.storage.pendingWrites.decide(
      p.id,
      { userId: mine(q) },
      'decline',
      'panel',
      q.now,
      writeLimits(q.deps.config, p.grantId),
      { audit: writeAuditRow('write.declined', p, q.now, { via: 'panel', requestId: q.requestId }) },
    );
    if (done !== 'ok') throw over();
    return {};
  });

  route('POST', '/own/approvals/:id/approve', { ...signedIn, recent: true }, async (q) => {
    browser(q);
    const p = await own(q);
    const { confirmed } = await q.body(ApprovalDecision);
    if (switchedOff(q, p)) throw off();
    if (await isPaused(q, p))
      throw new ApiError(409, 'SAB_WRITES_OFF', 'The extension of this change is paused.', {
        hint: 'Nothing was sent. Its declaration changed or it is not deployed: ask an admin of this server.',
      });
    const boxes = p.confirmations as ApprovalView['confirmations'];
    if (boxes.some((c) => !confirmed.includes(c.key)))
      throw new ApiError(422, 'SAB_INPUT_INVALID', 'Tick every box to approve this change.', {
        hint: 'Nothing was approved. Read each line, or decline the change.',
      });
    const done = await q.deps.storage.pendingWrites.decide(
      p.id,
      { userId: mine(q) },
      'approve',
      'panel',
      q.now,
      writeLimits(q.deps.config, p.grantId),
      { audit: writeAuditRow('write.approved', p, q.now, { via: 'panel', requestId: q.requestId }) },
    );
    if (done === 'writes_off') throw off();
    if (done === 'limit')
      throw new ApiError(429, 'SAB_WRITE_LIMIT', 'The changes allowed for today are used up.', {
        hint: 'Nothing was approved. Try again tomorrow.',
      });
    if (done !== 'ok') throw over();
    return {};
  });
}
