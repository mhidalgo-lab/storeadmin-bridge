// SPDX-License-Identifier: Apache-2.0
// `/w/<slug>/mcp`: sign-in, limits, the MCP server of this one request and its audit rows. Every request builds its
// own from its own access: nothing is shared between requests except `services`.

import { createMcpHandler } from '@modelcontextprotocol/server';
import {
  bearerToken,
  hashToken,
  isLive,
  oauthSecretKind,
  type ResolvedAccess,
  ResolveError,
  resolveAccess,
  timingSafeEqualHex,
  tokenKind,
  wwwAuthenticate,
} from '@storeadmin-bridge/auth';
import {
  buildMcpServer,
  createBudget,
  ErrorCode,
  newRequestId,
  offeredPrompts,
  redact,
  type ToolCallEvent,
  type ToolDefinition,
  type ToolRegistry,
  Toolset,
  TtlCache,
} from '@storeadmin-bridge/core';
import type { AccessRow } from '@storeadmin-bridge/storage';
import type { Context } from 'hono';
import { storeUrlProblems } from './addresses.ts';
import {
  appendAudit,
  badPromptCall,
  promptAuditRow,
  toolAuditRow,
  unofferedPrompt,
  unofferedToolCall,
  unofferedToolRow,
} from './audit.ts';
import { HttpCode } from './codes.ts';
import type { AppDeps } from './deps.ts';
import {
  busy,
  errorResponse,
  payloadTooLarge,
  rateLimited,
  readBody,
  retryAfterSeconds,
  tookTooLong,
  unauthorized,
} from './http.ts';
import { createLineThrottle, suppressedField } from './line-throttle.ts';
import { issuedHere } from './oauth/issued.ts';
import { oauthServed } from './oauth/settings.ts';
import { auditQuotaRefusal, openQuota, type QuotaGate } from './quotas.ts';
import { type Composed, LEFT_OUT } from './registries.ts';
import { capResponse, failureBucket, parsePublicUrl } from './security.ts';
import { type AppServices, WINDOW_MS } from './services.ts';
import { taskAuditRow, taskView } from './tasks.ts';
import { storageWriteApprovals } from './writes.ts';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export type AppVariables = { signal: AbortSignal };

/** An SDK error can quote a header or the body of the request: printable ASCII only, and short. */
function sdkError(error: Error): { name: string; message: string } {
  return {
    name: error.name,
    message: redact(error.message)
      .replace(/[^\x20-\x7e]/g, '?')
      .slice(0, 300),
  };
}

/** The JSON-RPC answer to a body that is not JSON, as the SDK words it. */
function parseError(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: the request body is not valid JSON' },
    }),
    { status: 400, headers: { 'content-type': 'application/json; charset=utf-8' } },
  );
}

const unavailable = (): Response =>
  errorResponse(503, HttpCode.WorkspaceUnavailable, 'This workspace is not available right now.', {
    hint: 'Tell the administrator of this server.',
  });

/**
 * The tools that the server of this message needs. One message is one request, so a call builds one tool and not the
 * whole list. `whoami` names every tool the person holds, and the list is the list.
 */
function needed(body: unknown, offered: readonly ToolDefinition[]): readonly ToolDefinition[] {
  const msg = body as { method?: unknown; params?: { name?: unknown } | null } | null | undefined;
  if (msg?.method === 'tools/list') return offered;
  if (msg?.method !== 'tools/call') return offered.slice(0, 1);
  const called = offered.find((t) => t.name === msg.params?.name);
  if (called === undefined) return offered.slice(0, 1);
  return called.name === 'whoami' ? offered : [called];
}

/** The offered tool that this message calls, if it is a call of one. */
function calledTool(body: unknown, offered: readonly ToolDefinition[]): ToolDefinition | undefined {
  const msg = body as { method?: unknown; params?: { name?: unknown } | null } | null | undefined;
  return msg?.method === 'tools/call' ? offered.find((t) => t.name === msg.params?.name) : undefined;
}

/** A call and the list of tools need no prompts and resources: every other message may ask what there is. */
const needsGuides = (body: unknown): boolean => {
  const method = (body as { method?: unknown } | null | undefined)?.method;
  return method !== 'tools/call' && method !== 'tools/list';
};

export function mcpRoute(deps: AppDeps, services: AppServices) {
  const { storage, config, clock, logger } = deps;
  const touched = new TtlCache<true>({ max: 5_000, ttlMs: WINDOW_MS, clock });
  const sayRefused = createLineThrottle(clock);

  // While OAuth is served every 401 names where an app starts (RFC 9728).
  const served = oauthServed(config);
  const origin = parsePublicUrl(config.publicUrl).origin;

  interface Refused {
    readonly address: string | undefined;
    readonly slug: string;
    /** The token as it came; undefined when there was none. */
    readonly token: string | undefined;
  }

  const refuse = async (
    reason: string,
    { address, slug, token }: Refused,
    row?: AccessRow,
    counts = true,
  ): Promise<Response> => {
    // The reason is for the log, never for the client. The slug is the caller's text and may be anything, a token
    // pasted into the address included: only a well-formed workspace name is written.
    const held = sayRefused(`${reason}|${failureBucket(address) ?? 'route'}`);
    if (held !== undefined)
      logger.info('request refused', {
        reason,
        workspace: SLUG_RE.test(slug) ? slug : '(invalid)',
        ...(address === undefined ? {} : { address }),
        ...suppressedField(held),
      });
    const answer = () =>
      unauthorized(served ? wwwAuthenticate(origin, slug, { invalidToken: token !== undefined }) : undefined);
    // Without credentials nothing was guessed, and any web page can make a browser send that.
    if (!counts) return answer();
    try {
      const record = (who: { userId?: string; tokenId?: string; workspaceId?: string }) =>
        appendAudit(storage, logger, {
          at: clock.now(),
          kind: 'auth',
          action: 'token.refused',
          outcome: 'refused',
          errorCode: HttpCode.Unauthenticated,
          ...who,
        });
      if (served && token !== undefined && (await issuedHere(storage, token))) {
        // A token of ours that no longer works is not a failed sign-in (ADR-0020). An access token ends every hour, so
        // only a personal one leaves a row.
        const known =
          tokenKind(token) === undefined ? undefined : await storage.tokens.byHash(await hashToken(token));
        if (known !== undefined && (await services.failures.once(`ar:t:${known.id}`)))
          await record({
            userId: known.userId,
            tokenId: known.id,
            ...(known.workspaceId === undefined ? {} : { workspaceId: known.workspaceId }),
          });
      } else if (await services.failures.failed(address))
        await record(
          row === undefined
            ? {}
            : { userId: row.user.id, tokenId: row.token.id, workspaceId: row.workspace.id },
        );
    } catch (error) {
      logger.error('could not record a refusal', { error });
    }
    return answer();
  };

  /** Per device, then per person, before anything is built. Undefined: within both. */
  const overLimit = async (row: AccessRow, now: number): Promise<Response | undefined> => {
    for (const [limit, key, max, message] of [
      [
        'device',
        `d:${row.token.id}`,
        config.rateLimits.perDevicePerMinute,
        'This device made too many requests this minute.',
      ],
      [
        'person',
        `u:${row.user.id}`,
        config.rateLimits.perUserPerMinute,
        'You made too many requests this minute, across all your devices.',
      ],
    ] as const) {
      const hit = await storage.limits.hit(key, max, WINDOW_MS, now);
      if (hit.allowed) continue;
      // One row per token and minute, so a client that keeps hammering cannot flood the log.
      if ((await storage.limits.hit(`ra:${row.token.id}`, 1, WINDOW_MS, now)).allowed)
        await appendAudit(storage, logger, {
          at: now,
          kind: 'auth',
          action: 'rate.refused',
          outcome: 'refused',
          userId: row.user.id,
          tokenId: row.token.id,
          workspaceId: row.workspace.id,
          errorCode: ErrorCode.RateLimited,
        });
      return rateLimited(message, limit, retryAfterSeconds(hit.resetAt, now));
    }
    return undefined;
  };

  const writeSettings =
    config.writes === undefined ? undefined : { experimental: config.writes.experimental === true };

  /** The ids that `viewAgain` needs. */
  const idsOf = (row: AccessRow) => ({
    tokenHash: row.token.hash,
    tokenId: row.token.id,
    grantId: row.grant.id,
  });

  /**
   * The access behind a task, read again as a request of its person would read it (ADR-0030). Undefined: it ended. Throws
   * when it cannot be read.
   */
  const viewAgain = async (first: ReturnType<typeof idsOf>, slug: string, caller: string) => {
    const at = clock.now();
    // By the token's own record: the access token of an app changes while its device stays.
    const row = await storage.access(first.tokenHash, slug, at);
    if (row === undefined || row.token.id !== first.tokenId || row.grant.id !== first.grantId)
      return undefined;
    let access: ResolvedAccess;
    try {
      access = await resolveAccess(row, deps.keyring, at, writeSettings);
    } catch (error) {
      if (error instanceof ResolveError) return undefined;
      throw error;
    }
    const { connection } = access;
    if (storeUrlProblems(connection.url, config).length > 0) return undefined;
    const composed = await services.registries.compose(
      row.extensions.filter((e) => connection.extensions?.includes(e.extensionId)),
    );
    const toolset = new Toolset({
      registry: composed.registry,
      stores: services.access.storesFor(connection, caller),
      maxCost: config.limits.callBudget,
    });
    return taskView(row, access, composed, toolset);
  };

  /**
   * The `recheck` of one task, which is kept as long as its result. It is made here, out of reach of any request: a
   * closure made inside the handler would keep the whole of it alive, the body and the opened credential included.
   */
  const recheckFor = (row: AccessRow, slug: string, caller: string) => {
    const ids = idsOf(row);
    return () => viewAgain(ids, slug, caller);
  };

  return async (c: Context<{ Variables: AppVariables }>): Promise<Response> => {
    const req = c.req.raw;
    const slug = c.req.param('slug') ?? '';
    const address = deps.clientAddress?.(req, c.env);
    const signal = c.get('signal');

    try {
      const blocked = await services.failures.blocked(address);
      if (blocked !== undefined) return blocked;
    } catch (error) {
      logger.error('limit store unavailable', { error });
      return busy();
    }

    const token = bearerToken(req.headers.get('authorization'));
    const from: Refused = { address, slug, token };
    // The access token of an approved app (ADR-0020).
    const ofApp = served && token !== undefined && oauthSecretKind(token) === 'access';
    if (token === undefined || (tokenKind(token) !== 'device' && !ofApp) || !SLUG_RE.test(slug))
      return refuse(
        'malformed credentials or workspace name',
        from,
        undefined,
        req.headers.has('authorization'),
      );
    const hash = await hashToken(token);
    const signIn = async (): Promise<AccessRow | Response> => {
      const at = clock.now();
      let found: AccessRow | undefined;
      try {
        found = ofApp ? await storage.oauth.access(hash, slug, at) : await storage.access(hash, slug, at);
      } catch (error) {
        logger.error('access lookup failed', { error });
        return busy();
      }
      if (found === undefined)
        return refuse('no live token, enabled user and grant for this workspace', from);
      if (
        found.token.kind !== 'device' ||
        !isLive(found.token, at) ||
        // The row of an app is its device, found by the access token; nobody has the text of its own hash.
        (ofApp
          ? found.token.oauthClientId === undefined
          : found.token.oauthClientId !== undefined || !timingSafeEqualHex(found.token.hash, hash)) ||
        found.workspace.slug !== slug ||
        found.user.disabledAt !== undefined
      )
        return refuse('inconsistent access row', from, found);
      return found;
    };
    let row = await signIn();
    if (row instanceof Response) return row;
    let rawBody: string | undefined;
    if (req.method === 'POST') {
      const body = await readBody(req, config.maxRequestBytes);
      // The client has its answer already: nothing may happen after it.
      if (signal.aborted) return tookTooLong();
      if ('problem' in body) return body.problem === 'size' ? payloadTooLarge() : parseError();
      rawBody = body.text;
      // Again: a client that held the body back would keep access it has lost by now.
      row = await signIn();
      if (row instanceof Response) return row;
    }
    const now = clock.now();

    try {
      const over = await overLimit(row, now);
      if (over !== undefined) return over;
    } catch (error) {
      // Fail closed: a request whose limits cannot be checked is not served.
      logger.error('limit store unavailable', { error });
      return busy();
    }

    // One JSON-RPC message per request: a batch would make one request worth many calls and walk around the limits.
    // The body is read and parsed here, once; the SDK gets the value.
    let parsedBody: unknown;
    if (rawBody !== undefined) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        // Never handed on: the SDK would read it again, more leniently, and past the checks here.
        return parseError();
      }
      if (Array.isArray(parsedBody))
        return errorResponse(
          400,
          ErrorCode.InputInvalid,
          'Send one JSON-RPC message per request: batches are not accepted.',
          { hint: 'Send each message in its own POST.' },
        );
    }

    if (touched.get(row.token.id) === undefined) {
      touched.set(row.token.id, true);
      try {
        await storage.tokens.touch(row.token.id, now);
      } catch (error) {
        logger.warn('could not record token use', { error });
      }
    }

    let access: ResolvedAccess;
    let registry: ToolRegistry;
    let composed: Composed;
    let leftOut: Array<{ id: string; reason: string }>;
    try {
      access = await resolveAccess(row, deps.keyring, now, writeSettings);
      if (storeUrlProblems(access.connection.url, config).length > 0)
        throw new ResolveError('invalid-connection', 'The store is outside this server’s policy.');
      composed = await services.registries.compose(
        row.extensions.filter((e) => access.connection.extensions?.includes(e.extensionId)),
      );
      registry = composed.registry;
      leftOut = [...composed.leftOut].map(([id, why]) => ({ id, reason: LEFT_OUT[why] }));
    } catch (error) {
      logger.error('workspace cannot be served', {
        workspace: slug,
        code: error instanceof ResolveError ? error.code : 'unreadable',
        ...(error instanceof ResolveError ? { problem: error.message } : { error }),
      });
      return unavailable();
    }

    const { connection } = access;
    const { profiles, labels } = await services.workspaces.for(
      row,
      connection,
      (parsedBody as { method?: unknown } | undefined)?.method === 'tools/call',
    );
    const callerKey = `u:${access.userId}`;
    const stores = services.access.storesFor(connection, callerKey);
    const toolset = new Toolset({
      registry,
      stores,
      profiles,
      // Never the other installed ones: one project must not learn what another has.
      available: deps.bundledExtensions,
      maxCost: config.limits.callBudget,
      leftOut,
    });
    // Without the tools that cannot keep to a store limit, for a person who has one.
    const most = config.writes?.maxToolCost;
    const offered = toolset
      .offered()
      .filter((t) => t.write === undefined || most === undefined || t.cost <= most);
    const names = new Set(offered.map((t) => t.name));
    const requestId = newRequestId(deps.random);
    // The quota of the grant (ADR-0028): counted before the tool runs, for both calls of an approved change.
    const called = calledTool(parsedBody, offered);
    let quota: QuotaGate | undefined;
    if (called !== undefined) {
      // A person with a store limit: the store's structure may be read too.
      const cost = connection.storeLimit === undefined ? called.cost : (called.limitedCost ?? called.cost);
      try {
        quota = await openQuota(storage, logger, { row, cost }, clock.now());
      } catch (error) {
        // Fail closed: a call that cannot be counted is not made.
        logger.error('quota store unavailable', { error });
        return busy();
      }
    }
    // Only for a connection that may change something.
    const writes =
      connection.writes === undefined
        ? undefined
        : storageWriteApprovals({
            storage,
            config,
            clock,
            random: deps.random,
            caller: {
              userId: access.userId,
              tokenId: access.tokenId,
              workspaceId: access.workspaceId,
              grantId: row.grant.id,
            },
            policy: row.workspace.writeApproval ?? 'panel',
            experimental: connection.platform === 'saas',
            page: (config.identity?.providers.length ?? 0) > 0,
            source: (name) => {
              const pack = offered.find((t) => t.name === name)?.pack;
              if (pack === undefined) throw new Error('write approvals: a tool that was not offered');
              const id = registry.pack(pack)?.extension?.id;
              const on = row.extensions.find((e) => e.extensionId === id);
              return on === undefined
                ? { pack }
                : { pack, extension: { id: on.extensionId, digest: on.digest } };
            },
          });
    const pending: Promise<void>[] = [];
    if (called !== undefined && quota?.allowed === false)
      pending.push(
        auditQuotaRefusal(
          storage,
          logger,
          { who: access, grantId: row.grant.id, tool: called.name, requestId },
          clock.now(),
        ),
      );
    /** What is written when the call ends: its audit row, and what it made against the quota. */
    const endOfCall = (event: ToolCallEvent): Promise<void> => {
      const tool = offered.find((t) => t.name === event.tool);
      const extension = tool === undefined ? undefined : registry.pack(tool.pack)?.extension;
      const audit = toolAuditRow(event, access, clock.now(), extension);
      return quota?.allowed === true
        ? quota.settle(event.upstreamRequests, audit)
        : appendAudit(storage, logger, audit);
    };
    const telemetry = called === undefined ? undefined : deps.telemetry?.scope();
    /** After the calls of this request: an export never delays one. A host that must wait for it is told so. */
    const exportTelemetry = (): void => {
      const exporting = telemetry?.done();
      if (exporting === undefined) return;
      try {
        c.executionCtx.waitUntil(exporting);
      } catch {
        // no execution context
      }
    };
    // Tasks (ADR-0030): bound to this person, token, grant, workspace and what they can reach now. What the work of one
    // records is written when it ends, after this request.
    let taskEnded: ToolCallEvent | undefined;
    const tasks = deps.tasks?.forRequest({
      person: access.userId,
      key: JSON.stringify([access.userId, access.tokenId, access.workspaceId, row.grant.id]),
      ...(await taskView(row, access, composed, toolset)),
      workspace: access.workspaceId,
      recheck: recheckFor(row, slug, callerKey),
      onCreate: (work) =>
        appendAudit(
          storage,
          logger,
          taskAuditRow('create', work.tool, access, clock.now(), work.requestId, work.argNames),
        ),
      onCancel: (tool) =>
        appendAudit(storage, logger, taskAuditRow('cancel', tool, access, clock.now(), requestId)),
      onEnd: async () => {
        if (taskEnded !== undefined) await endOfCall(taskEnded);
        exportTelemetry();
      },
    });
    const handler = createMcpHandler(
      // The Tasks extension exists for clients of 2026-07-28 only, so only they are told of it.
      ({ era }) =>
        buildMcpServer({
          tools: needed(parsedBody, offered),
          writes: offered.some((t) => t.kind !== 'read'),
          guides: needsGuides(parsedBody) ? names : false,
          onPrompt: (event) => {
            pending.push(appendAudit(storage, logger, promptAuditRow(event, access, clock.now(), requestId)));
          },
          contextFor: () => ({
            requestId: newRequestId(deps.random),
            clock,
            random: deps.random,
            logger,
            // Some may have to sign in first, and that is not a request of the tool.
            budget: createBudget(
              config.limits.callBudget +
                (row.credential?.authKind === 'admin' || row.credential?.authKind === 'ims' ? 1 : 0),
            ),
            limits: config.limits,
            stores,
            toolset,
            labels,
            callerKey,
            grantedTools: [],
            signal,
            ...(writes === undefined ? {} : { writes }),
            ...(quota?.allowed === true ? { quota: quota.status } : {}),
            ...services.access.callExtras(),
          }),
          ...(tasks === undefined || era !== 'modern' ? {} : { tasks: tasks.hosting }),
          onToolCall: (event) => {
            // A task answers before its work ends: the event is written then, and not with this request.
            if (tasks?.started() === true) taskEnded = event;
            else pending.push(endOfCall(event));
          },
          ...(telemetry === undefined ? {} : { telemetry: telemetry.observer }),
          ...(quota?.allowed === false ? { callRefusal: { error: quota.error, requestId } } : {}),
        }),
      {
        onerror: (error) => logger.warn('mcp handler error', { requestId, error: sdkError(error) }),
        maxRequestBodySize: config.maxRequestBytes,
      },
    );

    const unoffered = unofferedToolCall(parsedBody, names);
    if (unoffered !== undefined)
      pending.push(appendAudit(storage, logger, unofferedToolRow(unoffered, access, clock.now(), requestId)));

    const prompts = new Set(offeredPrompts(names).map((p) => p.id));
    const noPrompt = unofferedPrompt(parsedBody, prompts);
    if (noPrompt !== undefined)
      pending.push(appendAudit(storage, logger, unofferedToolRow(noPrompt, access, clock.now(), requestId)));
    const badPrompt = badPromptCall(parsedBody, prompts);
    if (badPrompt !== undefined)
      pending.push(
        appendAudit(storage, logger, {
          ...unofferedToolRow(badPrompt, access, clock.now(), requestId),
          outcome: 'error',
          errorCode: ErrorCode.InputInvalid,
        }),
      );

    // The SDK needs no token: it never sees it.
    const headers = new Headers(req.headers);
    headers.delete('authorization');
    headers.delete('content-length'); // the body below is the text read above, which may re-encode differently
    const forwarded = new Request(req.url, {
      method: req.method,
      headers,
      // Without the signal: the SDK would stop waiting at once and the audit row of the call would come too late. The call
      // has the signal in its context and ends by itself.
      ...(rawBody === undefined ? {} : { body: rawBody }),
    });
    let res: Response;
    try {
      res = await capResponse(
        await handler.fetch(forwarded, parsedBody === undefined ? undefined : { parsedBody }),
        config.limits.maxResponseBytes,
      );
    } finally {
      // Every call has finished by now (its answer is read to the end): wait for its audit rows.
      await Promise.allSettled(pending);
      // A task keeps its reservation and its telemetry until its work ends.
      if (tasks?.started() !== true) {
        // A message the SDK answered without running the tool reserved requests that nobody will make.
        if (quota?.allowed === true) await quota.release();
        exportTelemetry();
      }
    }
    // A look at the store may go on after the answer.
    try {
      c.executionCtx.waitUntil(profiles.settled());
    } catch {
      // no execution context
    }
    return res;
  };
}
