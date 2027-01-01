// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge serve`: the team server on Node (ADR-0016). Hono's `app.fetch` is served by a small `node:http`
// adapter that hands the socket to the app, so the client address comes from the connection. Logs go to stderr. TLS is
// the job of a reverse proxy.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLogger, createTaskHost, type Logger } from '@storeadmin-bridge/core';
import { createApp, isLoopbackHost, purgeAudit } from '@storeadmin-bridge/http-app';
import { ConfigError, type Env } from '../config.ts';
import type { Io } from '../main.ts';
import { startProcessTelemetry } from '../telemetry.ts';
import { type OpenOptions, openRuntime } from './boot.ts';
import { parseServeEnv } from './env.ts';
import { createNodeServer } from './node-http.ts';

const PURGE_EVERY_MS = 60 * 60 * 1000;
/** All of the stop: less than the 10 s that Docker gives a container. The last export gets what the others leave. */
const STOP_MS = 9_000;
const LAST_EXPORT_MIN_MS = 500;
const SHUTDOWN_GRACE_MS = 5_000;
const ABORTED_GRACE_MS = 3_000;

export interface ServeHandle {
  readonly port: number;
  readonly publicUrl: string;
  close(): Promise<void>;
}

/** Starts the server; throws `ConfigError` (a message safe to print) when it must not start. */
export async function startServe(env: Env, options: Partial<OpenOptions> = {}): Promise<ServeHandle> {
  const config = parseServeEnv(env);
  const logger: Logger = options.logger ?? createLogger({ level: config.logLevel });
  const runtime = await openRuntime(config, { ...options, logger });
  const stopping = new AbortController();
  const telemetry =
    config.telemetry === undefined
      ? undefined
      : startProcessTelemetry(config.telemetry, { host: 'serve', logger });
  const tasks = config.tasks === true ? createTaskHost({ logger, clock: runtime.deps.clock }) : undefined;
  const deps = {
    ...runtime.deps,
    stopping: stopping.signal,
    ...(tasks === undefined ? {} : { tasks }),
    ...(telemetry === undefined ? {} : { telemetry }),
  };
  let server: Server | undefined;
  try {
    const app = createApp(deps);
    if (tasks !== undefined)
      logger.warn(
        'SAB_TASKS is on: reports and code extensions may run as MCP Tasks for clients that ask (experimental). They are kept in the memory of this process.',
      );
    const publicUrl = new URL(config.app.publicUrl);
    if (publicUrl.protocol === 'http:' && !isLoopbackHost(publicUrl.hostname))
      logger.warn(
        'SAB_PUBLIC_URL is http, not https: tokens travel in clear text. Put TLS in front of this server and set SAB_PUBLIC_URL to the https address.',
      );
    if (config.app.testMode)
      logger.warn('SAB_TEST_MODE is on: loopback stores are allowed. Never use this in production.');

    // Work of requests, also what goes on after their answer: audit rows and slots of the shared limits.
    const pending = new Set<Promise<unknown>>();
    const context = {
      waitUntil(work: Promise<unknown>) {
        const done: Promise<unknown> = work.then(
          (): boolean => pending.delete(done),
          (): boolean => pending.delete(done),
        );
        pending.add(done);
      },
      passThroughOnException() {},
      props: {},
    };
    // The port comes first: a second server on it must not record anything. Nothing is answered before the record.
    let recorded = (): void => {};
    const ready = new Promise<void>((resolve) => {
      recorded = resolve;
    });
    const http = createNodeServer(
      async (request, nodeEnv) => {
        await ready;
        return app.fetch(request, nodeEnv, context);
      },
      (error) => logger.error('request handler failed', { error }),
    );
    server = http;
    await new Promise<void>((resolve, reject) => {
      http.once('listening', resolve);
      http.once('error', (error: NodeJS.ErrnoException) =>
        reject(
          new ConfigError(
            `Cannot listen on ${config.listen.host}:${config.listen.port} (${error.code ?? 'error'}). Check SAB_LISTEN: the port may be in use or the address not available.`,
          ),
        ),
      );
      http.listen(config.listen.port, config.listen.host);
    });
    const { port } = http.address() as AddressInfo;
    await runtime.recordDeployment();
    recorded();

    const purge = async (): Promise<void> => {
      try {
        const deleted = await purgeAudit(deps.storage, config.app.auditRetentionDays, deps.clock.now());
        if (deleted > 0)
          logger.info('audit purge', { deleted, retentionDays: config.app.auditRetentionDays });
      } catch (error) {
        logger.error('audit purge failed', { error });
      }
    };
    await purge();
    const timer = setInterval(() => void purge(), PURGE_EVERY_MS);
    timer.unref();

    logger.info('serving', { listen: `${config.listen.host}:${port}`, publicUrl: config.app.publicUrl });

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        const started = performance.now();
        clearInterval(timer);
        // At once: results are lost with the process, so there is nothing to wait for. Each task records what it did.
        if (tasks !== undefined) context.waitUntil(tasks.close());
        const stopped = new Promise<void>((resolve) => http.close(() => resolve()));
        http.closeIdleConnections();
        const force = setTimeout(() => http.closeAllConnections(), SHUTDOWN_GRACE_MS);
        force.unref();
        await stopped;
        clearTimeout(force);
        // What no request waits for, such as a look at a store.
        stopping.abort();
        // Cutting the connections aborted what was running: it still gives back its slots and writes its audit row.
        let late: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          (async () => {
            // What ends may leave more to wait for.
            while (pending.size > 0) await Promise.allSettled(pending);
          })(),
          new Promise<void>((resolve) => {
            late = setTimeout(resolve, ABORTED_GRACE_MS);
          }),
        ]);
        clearTimeout(late);
        // Last: what the calls above made is then in it.
        await telemetry?.shutdown(Math.max(LAST_EXPORT_MIN_MS, STOP_MS - (performance.now() - started)));
        await runtime.close();
      })();
      return closing;
    };
    return { port, publicUrl: config.app.publicUrl, close };
  } catch (error) {
    server?.closeAllConnections();
    server?.close();
    await telemetry?.shutdown();
    await runtime.close().catch(() => undefined);
    throw error;
  }
}

/** The command: 2 when it must not start; otherwise it serves until SIGINT or SIGTERM. */
export async function serveCommand(env: Env, io: Io): Promise<number | 'serving'> {
  let handle: ServeHandle;
  try {
    handle = await startServe(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    io.err(`storeadmin-bridge: ${error.message}`);
    return 2;
  }
  const stop = (): void => {
    handle.close().then(
      () => {
        process.exitCode = 0;
      },
      () => {
        process.exitCode = 1;
      },
    );
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return 'serving';
}
