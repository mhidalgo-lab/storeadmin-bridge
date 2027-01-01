// SPDX-License-Identifier: Apache-2.0
// The Cloudflare Worker (ADR-0018): the HTTP app of `serve`, on D1. `fetch` starts the isolate once (boot.ts) and hands
// the request to the app; `scheduled` runs the jobs. Unofficial: not affiliated with Adobe.
import { createLogger, systemClock } from '@storeadmin-bridge/core';
import { createLineThrottle, errorResponse, HttpCode, suppressedField } from '@storeadmin-bridge/http-app';
import { bootRuntime, IsolateBoot } from './boot.ts';
import type { CodeModule } from './code.ts';
import { edgeThrottle } from './edge.ts';
import type { WorkerEnv } from './env.ts';
import { OWN_ANSWER_HEADERS } from './headers.ts';
import { runScheduled } from './scheduled.ts';

/** The part of the platform's ExecutionContext the Worker uses. */
export interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  readonly props: unknown;
}

/** A time and a count: one line a minute, however many requests come over http. */
const plainHttpLine = createLineThrottle(systemClock);

/** Answer while the isolate cannot serve: no reason for the client, it is in the log. */
export function notReady(retryAfterMs: number): Response {
  return errorResponse(503, HttpCode.ServerBusy, 'The server is starting or is not configured correctly.', {
    hint: 'Try again shortly. If it keeps happening, the administrator should read the Worker logs.',
    headers: { ...OWN_ANSWER_HEADERS, 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
  });
}

/** Whether a request came over plain http to a server published over https: a token in it has crossed in clear. */
export function isPlainHttp(request: Request, env: WorkerEnv): boolean {
  const published = env['SAB_PUBLIC_URL'];
  return (
    typeof published === 'string' &&
    published.trim().toLowerCase().startsWith('https:') &&
    new URL(request.url).protocol === 'http:'
  );
}

/** Refused, never redirected: a redirect would hide a client that sends its token in clear. */
function refusePlainHttp(): Response {
  const held = plainHttpLine('plain-http');
  // Nothing of the request: no URL, header or address.
  if (held !== undefined)
    createLogger().warn(
      'request refused: plain http while SAB_PUBLIC_URL is https. Turn on Always Use HTTPS for the zone; a token sent over http must be revoked.',
      { event: 'plain-http', ...suppressedField(held) },
    );
  return errorResponse(421, HttpCode.HostRefused, 'This server only answers over https.', {
    hint: 'Use the https address. A token sent over http should be revoked and replaced.',
    headers: OWN_ANSWER_HEADERS,
  });
}

/**
 * The Worker with the code extensions that were compiled into it (ADR-0024). `pnpm cf:setup` writes the entry that
 * calls this with them.
 */
export function createWorker(codeModules: readonly CodeModule[] = []) {
  /** One per isolate. It holds the finished start only (boot.ts). */
  const isolate = new IsolateBoot((env) => bootRuntime(env, { codeModules }));
  return {
    async fetch(request: Request, env: WorkerEnv, ctx: WorkerContext): Promise<Response> {
      // Both before the start: a request refused here costs no database work.
      if (isPlainHttp(request, env)) return refusePlainHttp();
      const throttled = await edgeThrottle(request, env);
      if (throttled !== undefined) return throttled;
      const boot = await isolate.get(env);
      if (!boot.ok) return notReady(boot.retryAfterMs);
      return boot.runtime.app.fetch(request, env, ctx);
    },

    async scheduled(
      controller: { readonly cron: string; readonly scheduledTime: number },
      env: WorkerEnv,
    ): Promise<void> {
      const boot = await isolate.get(env);
      if (!boot.ok) throw new Error('scheduled job skipped: the Worker could not start (see the log)');
      await runScheduled(boot.runtime, controller);
    },
  };
}

export default createWorker();
