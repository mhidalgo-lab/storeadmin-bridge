// SPDX-License-Identifier: Apache-2.0
// The team server's side of the write pipeline (ADR-0023): the storage-backed `WriteApprovals` that one MCP request
// hands to core, and what the approval page shares with it (limits, the link, audit rows). The audit rows of a write
// hold names, ids and counts, never a value.
import {
  DEFAULT_PRICE_CHANGE_PCT,
  DEFAULT_WRITE_LIMIT,
  ErrorCode,
  MAX_OPEN_PROPOSALS,
  PENDING_TTL_MS,
  type PendingWrite,
  SabError,
  stoppedError,
  type WriteApprovals,
  type WriteOutcome,
  writesOff,
} from '@storeadmin-bridge/core';
import {
  type ApprovedVia,
  type NewAuditRecord,
  type PendingWriteRecord,
  type PendingWriteScope,
  type Storage,
  StorageError,
  type WriteApprovalPolicy,
  type WriteLimits,
} from '@storeadmin-bridge/storage';
import { type AppConfig, DEFAULT_WRITE_LIMIT_SERVER } from './deps.ts';

/** The two daily allowances of this deployment, for one grant. */
export function writeLimits(config: AppConfig, grantId: string): WriteLimits {
  return {
    grantId,
    perGrant: config.writes?.perGrant ?? DEFAULT_WRITE_LIMIT,
    perServer: config.writes?.perServer ?? DEFAULT_WRITE_LIMIT_SERVER,
  };
}

/** The page of a pending write: always on the public origin of the server. */
export const approvalLink = (config: AppConfig, id: string): string =>
  `${new URL(config.publicUrl).origin}/account/approvals/${id}`;

export type WriteEvent =
  | 'write.proposed'
  | 'write.approved'
  | 'write.declined'
  | 'write.intent'
  | 'write.outcome';

type AuditedWrite = Pick<
  PendingWriteRecord,
  'id' | 'tool' | 'operation' | 'targets' | 'extension' | 'userId' | 'tokenId' | 'workspaceId'
>;

/** The audit row of one step of a write. */
export function writeAuditRow(
  event: WriteEvent,
  p: AuditedWrite,
  at: number,
  extra: {
    via?: ApprovedVia;
    outcome?: WriteOutcome;
    errorCode?: string | null;
    requestId?: string;
  } = {},
): NewAuditRecord {
  // What is unknown stays unknown in the trail, whatever made it so.
  const errorCode = extra.outcome === 'unknown' ? ErrorCode.WriteOutcomeUnknown : extra.errorCode;
  return {
    at,
    kind: 'tool',
    action: event,
    outcome:
      event === 'write.declined'
        ? 'refused'
        : extra.outcome === undefined || extra.outcome === 'ok'
          ? 'ok'
          : 'error',
    userId: p.userId,
    tokenId: p.tokenId,
    workspaceId: p.workspaceId,
    targetId: p.id,
    ...(p.extension === undefined
      ? {}
      : { extensionId: p.extension.id, extensionDigest: p.extension.digest }),
    argNames: [
      `tool=${p.tool}`,
      `op=${p.operation}`,
      `targets=${p.targets.length}`,
      ...(extra.via === undefined ? [] : [`via=${extra.via}`]),
    ],
    ...(errorCode === undefined || errorCode === null ? {} : { errorCode }),
    ...(extra.requestId === undefined ? {} : { requestId: extra.requestId }),
  };
}

const toPendingWrite = (r: PendingWriteRecord): PendingWrite => ({
  id: r.id,
  tool: r.tool,
  connection: r.connection,
  operation: r.operation,
  fingerprint: r.fingerprint,
  summary: r.summary,
  changes: r.changes as PendingWrite['changes'],
  confirmations: r.confirmations as PendingWrite['confirmations'],
  notes: r.notes,
  targets: r.targets,
  status: r.status,
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  ...(r.approvedVia === undefined ? {} : { approvedVia: r.approvedVia }),
  ...(r.outcome === undefined ? {} : { outcome: r.outcome }),
});

export interface StorageApprovalsOptions {
  readonly storage: Storage;
  readonly config: AppConfig;
  readonly clock: { now(): number };
  readonly random: { bytes(n: number): Uint8Array };
  /** Whose writes these are: the person, the token and workspace of the connection, and the grant that allows it. */
  readonly caller: {
    readonly userId: string;
    readonly tokenId: string;
    readonly workspaceId: string;
    readonly grantId: string;
  };
  readonly policy: WriteApprovalPolicy;
  /** The store is on the Cloud Service. */
  readonly experimental: boolean;
  /** The pack of a write tool offered to this request, and the version of its extension when it has one. */
  readonly source: (tool: string) => Pick<PendingWriteRecord, 'pack' | 'extension'>;
  /** There is a page to approve on: people can sign in to this server. */
  readonly page: boolean;
}

/** The write pipeline of one MCP request, bound to its person, token, workspace and grant. */
export function storageWriteApprovals(o: StorageApprovalsOptions): WriteApprovals {
  const { storage, config, clock, caller } = o;
  const scope: PendingWriteScope = {
    userId: caller.userId,
    tokenId: caller.tokenId,
    workspaceId: caller.workspaceId,
  };
  const limits = writeLimits(config, caller.grantId);
  // What the audit rows name never changes, so one request reads a record once: a host that counts its queries does.
  let seen: PendingWriteRecord | undefined;
  const find = async (id: string): Promise<PendingWriteRecord | undefined> => {
    if (seen?.id !== id) seen = await storage.pendingWrites.get(id, scope);
    return seen;
  };

  return {
    policy: o.policy,
    priceChangePct: config.writes?.priceChangePct ?? DEFAULT_PRICE_CHANGE_PCT,
    ...(o.page ? { approvalUrl: (id: string) => approvalLink(config, id) } : {}),

    async propose(p, ctx) {
      const now = clock.now();
      const id = Array.from(o.random.bytes(16), (b) => b.toString(16).padStart(2, '0')).join('');
      const expiresAt = now + PENDING_TTL_MS;
      const record = {
        ...p,
        ...caller,
        ...o.source(p.tool),
        id,
        experimental: o.experimental,
        expiresAt,
      };
      try {
        seen = await storage.pendingWrites.create(record, now, {
          maxPending: MAX_OPEN_PROPOSALS,
          audit: writeAuditRow('write.proposed', record, now, { requestId: ctx.requestId }),
        });
      } catch (error) {
        if (!(error instanceof StorageError) || error.code !== 'conflict') throw error;
        if (error.message === 'writes-off') throw writesOff(p.connection);
        throw new SabError(
          ErrorCode.WriteLimit,
          `${MAX_OPEN_PROPOSALS} changes are already waiting for an answer; nothing was proposed.`,
          { hint: 'Ask the person to approve or decline them on the page /account/approvals, or wait.' },
        );
      }
      return { id, expiresAt };
    },

    async get(id) {
      // Read again each time: a person may have answered on the page.
      seen = await storage.pendingWrites.get(id, scope);
      return seen === undefined ? undefined : toPendingWrite(seen);
    },

    async decide(id, decision, ctx) {
      const p = await find(id);
      if (p === undefined) return 'not_pending';
      if (decision === 'approve' && o.policy !== 'client') return 'policy';
      const now = clock.now();
      const event = decision === 'approve' ? 'write.approved' : 'write.declined';
      return storage.pendingWrites.decide(id, scope, decision, 'client', now, limits, {
        audit: writeAuditRow(event, p, now, { via: 'client', requestId: ctx.requestId }),
      });
    },

    async claim(id, fingerprint, ctx) {
      const p = await find(id);
      if (p === undefined) return 'not_approved';
      // Nothing can be sent once the time of this call is over, so the approval is not used up.
      if (ctx.signal?.aborted)
        throw new SabError(
          stoppedError(ctx.signal).code,
          'This server stopped the call before anything was sent: its time limit was reached.',
          { hint: 'Call the same tool again with the same arguments and approval_id.' },
        );
      const now = clock.now();
      // The intent row is part of the claim: when it cannot be written, nothing is claimed and nothing is sent.
      return storage.pendingWrites.claim(id, scope, fingerprint, now, {
        audit: writeAuditRow('write.intent', p, now, { requestId: ctx.requestId }),
      });
    },

    async finish(id, outcome, errorCode, ctx) {
      // The record as it was: deleting the grant or the token while the store answered has removed only its text.
      const p = await find(id);
      if (p === undefined) return;
      const now = clock.now();
      await storage.pendingWrites.finish(id, scope, outcome, errorCode, now, {
        audit: writeAuditRow('write.outcome', p, now, { outcome, errorCode, requestId: ctx.requestId }),
      });
    },

    remaining: async () => {
      const left = await storage.pendingWrites.remaining(limits, clock.now());
      return { own: left.grant, server: left.server };
    },
  };
}
