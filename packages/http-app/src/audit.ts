// SPDX-License-Identifier: Apache-2.0
// The audit trail of the MCP route: one row per tool call, one per refused sign-in. Rows hold names, ids and numbers:
// never an argument value, a text of a store, a token or a secret. A failed write is logged and never changes what the
// caller receives. Admin changes are different: they are written in the same batch as the change.
import {
  ErrorCode,
  type ExtensionInfo,
  type Logger,
  PROMPTS,
  type PromptEvent,
  type ToolCallEvent,
} from '@storeadmin-bridge/core';
import type { NewAuditRecord, Storage } from '@storeadmin-bridge/storage';

/** This server refusing the caller (its own limits and grants). */
const REFUSAL_CODES: ReadonlySet<string> = new Set([ErrorCode.RateLimited, ErrorCode.StoreNotGranted]);

export interface ToolAuditContext {
  readonly userId: string;
  readonly tokenId: string;
  readonly workspaceId: string;
}

/** The row of one finished tool call; `extension` when the tool is one of an extension. */
export function toolAuditRow(
  event: ToolCallEvent,
  who: ToolAuditContext,
  at: number,
  extension?: ExtensionInfo,
): NewAuditRecord {
  const outcome =
    event.status === 'ok'
      ? 'ok'
      : event.errorCode !== null && REFUSAL_CODES.has(event.errorCode)
        ? 'refused'
        : 'error';
  return {
    at,
    kind: 'tool',
    action: event.tool,
    outcome,
    userId: who.userId,
    tokenId: who.tokenId,
    workspaceId: who.workspaceId,
    ...(extension === undefined
      ? {}
      : {
          extensionId: extension.id,
          extensionVersion: extension.version,
          extensionDigest: extension.digest,
        }),
    argNames: [...event.argNames],
    ...(event.errorCode === null ? {} : { errorCode: event.errorCode }),
    upstreamRequests: event.upstreamRequests,
    durationMs: event.durationMs,
    requestId: event.requestId,
  };
}

/** A dot is in no tool name, so a prompt is never taken for one. */
const promptAction = (id: string): string => `prompts.get.${id}`;

/** The row of one prompt that was given: listed with the calls, because a person asks this server for it. */
export function promptAuditRow(
  event: PromptEvent,
  who: ToolAuditContext,
  at: number,
  requestId: string,
): NewAuditRecord {
  return {
    at,
    kind: 'tool',
    action: promptAction(event.prompt),
    outcome: 'ok',
    userId: who.userId,
    tokenId: who.tokenId,
    workspaceId: who.workspaceId,
    argNames: [...event.argNames],
    upstreamRequests: 0,
    requestId,
  };
}

/** What to write down for a message that asks for a prompt the person is not offered. The SDK refuses it. */
export function unofferedPrompt(body: unknown, offered: ReadonlySet<string>): string | undefined {
  const msg = body as { method?: unknown; params?: { name?: unknown } | null } | null | undefined;
  if (msg?.method !== 'prompts/get') return undefined;
  const name = msg.params?.name;
  if (typeof name === 'string' && offered.has(name)) return undefined;
  return promptAction(PROMPTS.find((p) => p.id === name)?.id ?? '(unknown)');
}

/** The same for a prompt that is offered, asked for with arguments that do not fit. The SDK refuses that too. */
export function badPromptCall(body: unknown, offered: ReadonlySet<string>): string | undefined {
  const msg = body as
    | { method?: unknown; params?: { name?: unknown; arguments?: unknown } | null }
    | null
    | undefined;
  if (msg?.method !== 'prompts/get') return undefined;
  const prompt = PROMPTS.find((p) => p.id === msg.params?.name);
  if (prompt === undefined || !offered.has(prompt.id)) return undefined;
  return prompt.arguments.safeParse(msg.params?.arguments ?? {}).success
    ? undefined
    : promptAction(prompt.id);
}

const TOOL_NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/**
 * The tool a message calls when it is not offered. The SDK answers that before any handler runs, so the route audits it.
 * A name that is not shaped like a tool name is recorded as `(unknown)`: a caller cannot write text into the log.
 */
export function unofferedToolCall(body: unknown, offered: ReadonlySet<string>): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const msg = body as { method?: unknown; params?: unknown };
  if (msg.method !== 'tools/call') return undefined;
  const name = (msg.params as { name?: unknown } | null | undefined)?.name;
  if (typeof name !== 'string') return '(unknown)';
  if (offered.has(name)) return undefined;
  return name.length <= 64 && TOOL_NAME_RE.test(name) ? name : '(unknown)';
}

export function unofferedToolRow(
  tool: string,
  who: ToolAuditContext,
  at: number,
  requestId: string,
): NewAuditRecord {
  return {
    at,
    kind: 'tool',
    action: tool,
    outcome: 'refused',
    userId: who.userId,
    tokenId: who.tokenId,
    workspaceId: who.workspaceId,
    errorCode: ErrorCode.NotSupported,
    upstreamRequests: 0,
    requestId,
  };
}

/** Appends a row; a failure is logged and swallowed. */
export async function appendAudit(storage: Storage, logger: Logger, row: NewAuditRecord): Promise<void> {
  try {
    await storage.audit.append(row);
  } catch (error) {
    logger.error('audit write failed', { action: row.action, kind: row.kind, error });
  }
}

/** As `appendAudit`, for a row that a failed batch may or may not have written: never a second one. */
export async function appendAuditOnce(storage: Storage, logger: Logger, row: NewAuditRecord): Promise<void> {
  try {
    await storage.audit.appendOnce(row);
  } catch (error) {
    logger.error('audit write failed', { action: row.action, kind: row.kind, error });
  }
}

const DAY_MS = 86_400_000;
/** The most `SAB_SESSION_IDLE_MINUTES` can be: a session that rested longer is over whatever the setting. */
export const LONGEST_IDLE_MS = DAY_MS;

/**
 * Deletes audit rows older than `retentionDays`, tokens and codes that ended before then, apps that nobody approved for a
 * day, and expired sessions and rows of the
 * shared limits (they only grow otherwise), `batch` at a time so no statement runs long. Returns how many audit rows went.
 */
export async function purgeAudit(
  storage: Pick<Storage, 'audit' | 'limits' | 'oauth' | 'pendingWrites' | 'sessions' | 'tokens'>,
  retentionDays: number,
  now: number,
  batch = 1000,
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays < 1)
    throw new RangeError('Audit retention must be at least 1 day.');
  if (!Number.isInteger(batch) || batch < 1)
    throw new RangeError('The purge batch must be a positive whole number.');
  const before = now - Math.floor(retentionDays) * DAY_MS;
  let total = 0;
  for (let pass = 0; pass < 100_000; pass++) {
    const deleted = await storage.audit.purge(before, batch);
    total += deleted;
    if (deleted < batch) break;
  }
  for (const purge of [
    // Before the tokens: a device goes after what belongs to it.
    () => storage.oauth.purge(now, before, now - DAY_MS, batch),
    () => storage.tokens.purge(before, batch),
    () => storage.sessions.purge(now, now - LONGEST_IDLE_MS, batch),
    () => storage.limits.purge(now, batch),
    () => storage.pendingWrites.purge(now, batch),
  ])
    for (let pass = 0; pass < 100_000; pass++) if ((await purge()) < batch) break;
  return total;
}
