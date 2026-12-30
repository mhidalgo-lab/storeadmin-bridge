// SPDX-License-Identifier: Apache-2.0
// The team server as one Hono app: `/healthz`, `/w/<slug>/mcp` and `/admin/api/v1`, nothing else (ADR-0016). Built from
// `AppDeps` only; the host serves `app.fetch`.
import { Hono } from 'hono';
import { ADMIN_PATH, adminApi } from './admin/index.ts';
import type { AppDeps } from './deps.ts';
import { errorResponse, payloadTooLarge, tookTooLong } from './http.ts';
import { type AppVariables, mcpRoute } from './mcp.ts';
import { checkHostAndOrigin, parsePublicUrl, plainHttpRefusal, withSecurityHeaders } from './security.ts';
import { type AppServices, createAppServices } from './services.ts';

class RequestTimeout extends Error {}

export function createApp(
  deps: AppDeps,
  services: AppServices = createAppServices(deps),
): Hono<{ Variables: AppVariables }> {
  const pub = parsePublicUrl(deps.config.publicUrl);
  const { security } = services;
  const app = new Hono<{ Variables: AppVariables }>();

  // Outermost: security headers on every response, errors included.
  app.use('*', async (c, next) => {
    await next();
    c.res = withSecurityHeaders(c.res, pub);
  });

  // DNS rebinding, then plain http. /healthz is exempt: it says nothing and load balancers call it by address.
  app.use('*', async (c, next) => {
    if (new URL(c.req.url).pathname !== '/healthz') {
      const refusal = checkHostAndOrigin(
        pub,
        c.req.header('host') ?? new URL(c.req.url).host,
        c.req.header('origin') ?? null,
      );
      if (refusal !== undefined) {
        // Nothing of the request goes into the line: both headers are the caller's text.
        if (refusal.status === 421)
          security.anonymous('host', 'request refused: the Host header is not the host of the public URL');
        else security.anonymous('origin', 'request refused: the Origin header is not the public origin');
        return refusal;
      }
      if (pub.protocol === 'https:' && deps.reportsPlainHttp?.(c.req.raw, c.env) === true) {
        security.anonymous(
          'plain-http',
          'request refused: a trusted proxy sent X-Forwarded-Proto: http. If clients do use https, make the proxy send the scheme the client used. A token sent over http must be revoked.',
        );
        return plainHttpRefusal();
      }
    }
    await next();
  });

  // Time limit of one request, with an abort signal that the MCP calls receive.
  app.use('*', async (c, next) => {
    const controller = new AbortController();
    c.set('signal', controller.signal);
    // The client went away, or the host is closing.
    const { signal: gone } = c.req.raw;
    const stop = () => controller.abort();
    if (gone.aborted) stop();
    else gone.addEventListener('abort', stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new RequestTimeout());
      }, deps.config.requestTimeoutMs);
    });
    const run = next();
    run.catch(() => undefined);
    // On Workers, work still running after the answer (giving a lease back, audit rows of a call that timed out) is
    // cancelled unless registered. On Node the host waits for it before it closes the database.
    try {
      c.executionCtx.waitUntil(run.catch(() => undefined));
    } catch {
      // no execution context
    }
    try {
      await Promise.race([run, timeout]);
    } finally {
      clearTimeout(timer);
      void run.then(
        () => gone.removeEventListener('abort', stop),
        () => gone.removeEventListener('abort', stop),
      );
    }
  });

  // Only what the client says: a route reads the body after the sign-in, and stops at the same size.
  app.use('*', async (c, next) => {
    if (Number(c.req.header('content-length') ?? 0) > deps.config.maxRequestBytes) return payloadTooLarge();
    return next();
  });

  app.get('/healthz', (c) => c.text('ok'));
  app.all('/w/:slug/mcp', mcpRoute(deps, services));
  app.route(ADMIN_PATH, adminApi(deps, services));

  app.notFound(() => errorResponse(404, 'SAB_NOT_FOUND', 'Not found.'));
  app.onError((error) => {
    if (error instanceof RequestTimeout) return tookTooLong();
    // Never the error's own text: it may hold a value of the request or of a store.
    deps.logger.error('unhandled error', { error });
    return errorResponse(500, 'SAB_INTERNAL', 'The server could not complete the request.');
  });
  return app;
}
