// SPDX-License-Identifier: Apache-2.0
// The start of one isolate (ADR-0018): settings, key, migrations, app, made once and kept. Only finished values are
// kept, never a pending promise, which another request cannot await on Workers. A request that arrives while another one
// is starting the isolate looks at a plain field for a while, on its own timers, and then starts by itself. A failed
// start is remembered with a growing pause, so a broken configuration costs one try a pause and not one a request.
//
// Unlike `serve`, the start does not open every secret or check every store address: a wrong key shows at the first
// call, and addresses are checked at each request.
import { assuranceWarnings, KeyError, type Keyring, loadKeyring } from '@storeadmin-bridge/auth';
import {
  createLogger,
  createOtlpExporter,
  type Logger,
  newTelemetryTally,
  noRedirects,
  redact,
  systemClock,
  type TelemetrySettings,
  type TelemetrySource,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import { type AppDeps, createApp } from '@storeadmin-bridge/http-app';
import { type D1DriverOptions, openD1Storage } from '@storeadmin-bridge/storage-d1';
import { BUNDLED_EXTENSIONS } from './bundled-extensions.ts';
import { cacheApiTier } from './cache.ts';
import { type CodeModule, deployCode } from './code.ts';
import { parseWorkerEnv, type WorkerConfig, WorkerConfigError, type WorkerEnv } from './env.ts';
import { D1_COST, gateOptions, optionalShares, sharedCacheCalls } from './plans.ts';

export interface WorkerRuntime {
  readonly config: WorkerConfig;
  readonly deps: AppDeps;
  readonly app: ReturnType<typeof createApp>;
}

export interface BootOptions {
  /** The modules of code extensions that were compiled in. */
  readonly codeModules?: readonly CodeModule[];
  // The rest are test hooks; production passes none.
  /** Requests to stores; the platform's `fetch` by default. */
  readonly fetch?: AppDeps['fetch'];
  readonly identityFetch?: AppDeps['identityFetch'];
  readonly clientMetadataFetch?: AppDeps['clientMetadataFetch'];
  readonly onUsage?: D1DriverOptions['onUsage'];
  readonly logger?: Logger;
  readonly clock?: AppDeps['clock'];
  /** Reaches the OTLP endpoint. */
  readonly telemetryFetch?: AppDeps['fetch'];
}

/**
 * Self-monitoring on Workers (ADR-0029): a new exporter for each call, so nothing recorded outlives its request; the
 * isolate keeps only counters (what was dropped). Delta temporality, sent with `waitUntil`.
 */
function requestTelemetry(
  settings: TelemetrySettings,
  host: { fetch: AppDeps['fetch']; clock: AppDeps['clock']; logger: Logger },
): TelemetrySource {
  const tally = newTelemetryTally();
  return {
    scope() {
      const exporter = createOtlpExporter({
        ...host,
        settings,
        tally,
        random: webCryptoRandom,
        host: 'worker',
        temporality: 'delta',
      });
      return { observer: exporter.observer, done: () => exporter.flush() };
    },
  };
}

/** The settings with the signals this plan has room for; says which are not sent. */
function fitted(config: WorkerConfig, logger: Logger): TelemetrySettings | undefined {
  const settings = config.telemetry;
  if (settings === undefined) return undefined;
  const { telemetrySignals } = optionalShares(config.plan, settings.signals);
  const unsent = settings.signals.filter((s) => !telemetrySignals.includes(s));
  if (unsent.length > 0)
    logger.warn(
      `SAB_PLAN=${config.plan.name} has room for ${telemetrySignals.length} telemetry exports per request: ${unsent.join(', ')} not sent`,
    );
  return { ...settings, signals: telemetrySignals };
}

export async function bootRuntime(env: WorkerEnv, options: BootOptions = {}): Promise<WorkerRuntime> {
  const config = parseWorkerEnv(env);
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  if (env.DB === undefined)
    throw new WorkerConfigError('The D1 binding "DB" is missing. Bind a D1 database as DB.');
  let keyring: Keyring;
  try {
    keyring = await loadKeyring({
      ...(config.masterKey === undefined ? {} : { current: config.masterKey }),
      ...(config.masterKeyPrevious === undefined ? {} : { previous: config.masterKeyPrevious }),
    });
  } catch (error) {
    // The hint names variables; neither text holds key material.
    if (error instanceof KeyError) throw new WorkerConfigError(`${error.message} ${error.hint}`);
    throw error;
  }
  const storage = openD1Storage(env.DB, options.onUsage === undefined ? {} : { onUsage: options.onUsage });
  await storage.migrate();

  const code = await deployCode(options.codeModules ?? [], storage, (options.clock ?? systemClock).now());
  // A start that wrote used the calls that the shared cache draws on: this isolate goes on without it.
  const written = code.wrote ? D1_COST.perNewDeclaration : 0;
  const sharedCalls = sharedCacheCalls(config.plan, config.telemetry?.signals, written);
  const sharedCache = config.app.cache === true ? cacheApiTier(config.app.publicUrl, sharedCalls) : undefined;
  if (config.app.cache === true && sharedCalls === 0 && written === 0)
    logger.warn(
      `SAB_PLAN=${config.plan.name} leaves no room for the Cache API beside telemetry: answers are kept in each isolate only`,
    );
  if (sharedCache !== undefined && new URL(config.app.publicUrl).hostname.endsWith('.workers.dev'))
    logger.warn(
      'SAB_CACHE is on: the Cache API does nothing on a workers.dev address, so answers are kept in each isolate only',
    );

  let warnedNoAddress = false;
  const telemetry = fitted(config, logger);
  const clock = options.clock ?? systemClock;
  const deps: AppDeps = {
    storage,
    keyring,
    config: config.app,
    // The platform's `fetch` is handed over to the wrapper that never follows a redirect (core outbound.ts).
    fetch: options.fetch ?? noRedirects(fetch),
    ...(options.identityFetch === undefined ? {} : { identityFetch: options.identityFetch }),
    ...(options.clientMetadataFetch === undefined
      ? {}
      : { clientMetadataFetch: options.clientMetadataFetch }),
    clock,
    ...(telemetry === undefined
      ? {}
      : {
          telemetry: requestTelemetry(telemetry, {
            fetch: options.telemetryFetch ?? noRedirects(fetch),
            clock,
            logger,
          }),
        }),
    random: webCryptoRandom,
    logger,
    bundledExtensions: BUNDLED_EXTENSIONS,
    codeExtensions: code.extensions,
    // Cloudflare sets this on every request through its edge and overwrites a client's own. A Worker that calls this
    // one through a service binding chooses its headers, and then the failed sign-in limit blocks nobody.
    clientAddress: (request) => {
      const address = request.headers.get('cf-connecting-ip')?.trim();
      if (address) return address;
      if (!warnedNoAddress) {
        warnedNoAddress = true;
        logger.warn(
          'a request arrived without CF-Connecting-IP: failed sign-ins cannot be limited by address',
        );
      }
      return undefined;
    },
    reportsPlainHttp: (request) => new URL(request.url).protocol === 'http:',
    awaitsAcrossRequests: false,
    // Free may write 100,000 rows a day. Enough to block an address (30 failures a minute) three times over.
    failureWrites: { burst: 100, perMinute: 10 },
    gate: gateOptions(config.plan, config.app.limits),
    ...(sharedCache === undefined ? {} : { sharedCache }),
  };
  if (config.app.testMode)
    logger.warn('SAB_TEST_MODE is on: loopback stores are allowed. Never use this in production.');
  if (config.app.identity !== undefined)
    for (const warning of assuranceWarnings(config.app.identity)) logger.warn(warning);
  return { config, deps, app: createApp(deps) };
}

/** First pause after a failed start, and the longest one. */
export const BOOT_BACKOFF_MS = 1_000;
export const BOOT_BACKOFF_MAX_MS = 60_000;
/** How long a request waits for another request's start before starting by itself, and how often it looks. */
export const BOOT_WAIT_MS = 2_000;
const BOOT_POLL_MS = 25;

type State =
  | { readonly kind: 'idle' }
  | { readonly kind: 'booting' }
  | { readonly kind: 'ready'; readonly runtime: WorkerRuntime }
  | { readonly kind: 'failed'; readonly until: number };

export type BootResult =
  | { readonly ok: true; readonly runtime: WorkerRuntime }
  | { readonly ok: false; readonly retryAfterMs: number };

export interface BootClock {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string) => void;
}

/** The start of one isolate: `get()` never hands a request a promise that another request made. */
export class IsolateBoot {
  #state: State = { kind: 'idle' };
  /** The pause after the last failure; it grows until a start succeeds. */
  #pause = 0;
  readonly #boot: (env: WorkerEnv) => Promise<WorkerRuntime>;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (message: string) => void;

  constructor(boot: (env: WorkerEnv) => Promise<WorkerRuntime>, options: BootClock = {}) {
    this.#boot = boot;
    this.#now = options.now ?? (() => Date.now());
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#log = options.log ?? ((message) => console.error(message));
  }

  async get(env: WorkerEnv): Promise<BootResult> {
    // Each request waits for one fixed time, whoever else begins meanwhile: the start it waits for may be lost with its
    // request.
    const deadline = this.#now() + BOOT_WAIT_MS;
    while (this.#state.kind === 'booting' && this.#now() < deadline) await this.#sleep(BOOT_POLL_MS);
    const state = this.#state;
    if (state.kind === 'ready') return { ok: true, runtime: state.runtime };
    const now = this.#now();
    if (state.kind === 'failed' && now < state.until) return { ok: false, retryAfterMs: state.until - now };
    this.#state = { kind: 'booting' };
    try {
      const runtime = await this.#boot(env);
      // The first one that is done serves everybody, however slow it was.
      const kept = this.#ready();
      if (kept !== undefined) return { ok: true, runtime: kept };
      this.#state = { kind: 'ready', runtime };
      return { ok: true, runtime };
    } catch (error) {
      // A configuration message names settings only. Any other goes through the log redaction, cut short.
      const why =
        error instanceof WorkerConfigError
          ? error.message
          : `the Worker could not start (${error instanceof Error ? redact(error.message).slice(0, 300) : 'error'}); check the D1 binding and the deployment`;
      // Another start may have succeeded, or failed a moment ago: one failure of several side by side makes the pause longer.
      const kept = this.#ready();
      const failedAt = this.#now();
      const known = this.#state as State;
      if (kept === undefined && !(known.kind === 'failed' && failedAt < known.until)) {
        this.#pause = Math.min(Math.max(this.#pause * 2, BOOT_BACKOFF_MS), BOOT_BACKOFF_MAX_MS);
        this.#state = { kind: 'failed', until: failedAt + this.#pause };
      }
      this.#log(
        JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: `start failed: ${why}` }),
      );
      return kept === undefined ? { ok: false, retryAfterMs: this.#pause } : { ok: true, runtime: kept };
    }
  }

  /** Asked again after a wait: the state may have changed meanwhile. */
  #ready(): WorkerRuntime | undefined {
    return this.#state.kind === 'ready' ? this.#state.runtime : undefined;
  }
}
