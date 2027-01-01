// SPDX-License-Identifier: Apache-2.0
// What the host hands the app. The app keeps no module state: everything a request needs comes from here or from
// storage (AGENTS.md rule 4).
import type { IdentityConfig, Keyring, OAuthConfig } from '@storeadmin-bridge/auth';
import type {
  Clock,
  CodeExtension,
  ExtensionInfo,
  FetchLike,
  GatePolicy,
  Limits,
  Logger,
  Random,
  SharedCacheTier,
  TaskHost,
  TelemetrySource,
} from '@storeadmin-bridge/core';
import type { Storage } from '@storeadmin-bridge/storage';
import type { StoreUrlPolicy } from './addresses.ts';

/** Requests per minute (ADR-0016). */
export interface RateLimits {
  readonly perUserPerMinute: number;
  readonly perDevicePerMinute: number;
  readonly perAdminPerMinute: number;
  /** Refused sign-ins of one client address before further tries are refused. */
  readonly authFailuresPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = Object.freeze({
  perUserPerMinute: 300,
  perDevicePerMinute: 120,
  perAdminPerMinute: 120,
  authFailuresPerMinute: 30,
});

/** Approved changes a day, for all grants of a server together (ADR-0023). */
export const DEFAULT_WRITE_LIMIT_SERVER = 200;

/** Changes that a person approves (ADR-0023). The numbers not given take their defaults. */
export interface WritesConfig {
  /** Also to stores on the Cloud Service, where no change was ever checked. */
  readonly experimental?: boolean;
  /** Approved changes a day, per grant. */
  readonly perGrant?: number;
  readonly perServer?: number;
  /** A price that changes by more than this many percent needs a box of its own. */
  readonly priceChangePct?: number;
  /** The most store requests a write tool may declare, for hosts that count what one request sends. */
  readonly maxToolCost?: number;
}

export const DEFAULT_MAX_REQUEST_BYTES = 1_048_576;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export interface AppConfig extends StoreUrlPolicy {
  /** The origin clients use. Drives the Host and Origin checks and HSTS. */
  readonly publicUrl: string;
  /** Per-call limits handed to core. */
  readonly limits: Limits;
  /** Store requests in flight per credential, across processes. */
  readonly concurrency: number;
  readonly maxRequestBytes: number;
  readonly requestTimeoutMs: number;
  readonly rateLimits: RateLimits;
  readonly auditRetentionDays: number;
  /** `SAB_CACHE` (ADR-0025): the query cache. Absent: off. */
  readonly cache?: boolean;
  /** Absent: no change can be made, whatever the workspaces say. */
  readonly writes?: WritesConfig;
  /** Sign-in of the panel (ADR-0019): the enabled providers, who may sign in and the session limits. */
  readonly identity?: IdentityConfig;
  /** OAuth for MCP clients (ADR-0020). Served only when enabled and `identity` has a provider. */
  readonly oauth?: OAuthConfig;
  /** How a store is looked at. Default: everything, in answers of up to 16 MiB. */
  readonly look?: {
    readonly endpoints?: boolean;
    readonly maxResponseBytes?: number;
    /** False: none begins beside a tool call, for hosts that count what one request sends. Default true. */
    readonly besideCalls?: boolean;
  };
}

export interface AppDeps {
  readonly storage: Storage;
  readonly keyring: Keyring;
  readonly config: AppConfig;
  /** Outbound fetch to stores; redirects are never followed. */
  readonly fetch: FetchLike;
  /** Reaches the identity providers. Default: the platform's, never following redirects. */
  readonly identityFetch?: FetchLike;
  /** Fetches the descriptions of apps, at addresses they name. Default: the platform's, never following redirects. */
  readonly clientMetadataFetch?: FetchLike;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  /** The extensions that come with the package: the only ones `whoami` may suggest. */
  readonly bundledExtensions: readonly ExtensionInfo[];
  /** The code extensions of this deployment (ADR-0024), already recorded. Their state is shared by every request. */
  readonly codeExtensions?: readonly CodeExtension[];
  /**
   * True beside the database, as `admin` is there: what the server has deployed is not known here, so the record of a
   * code extension is not removed and none is written.
   */
  readonly deploymentUnknown?: boolean;
  /** Whether a host name resolves to a private address (the Node host asks DNS; core has none). */
  readonly resolvesToPrivate?: (hostname: string) => Promise<boolean>;
  /**
   * The address of the real client, for the failed sign-in limit: the socket's, or what a trusted proxy reports.
   * `undefined` when there is none that tells clients apart, such as a proxy the host does not trust: nothing is then
   * blocked, because a shared address would let one client lock everybody out.
   */
  readonly clientAddress?: (request: Request, env: unknown) => string | undefined;
  /**
   * False where a request cannot wait for a promise of another one (Workers): then only the requests of one call queue in memory, and each
   * request signs in and looks at a store by itself. Default true.
   */
  readonly awaitsAcrossRequests?: boolean;
  /** How a request waits for a slot of its store. Default: as in ADR-0016. */
  readonly gate?: Pick<GatePolicy, 'pollMs' | 'maxWaitMs' | 'leaseTtlMs' | 'maxRefusals'>;
  /**
   * Most failed sign-ins written to the database, for each process: `burst` at once and then `perMinute`. For hosts
   * where writes are counted, so that somebody without a token cannot use them up. The others are refused all the same.
   * Default: all of them.
   */
  readonly failureWrites?: { readonly burst: number; readonly perMinute: number };
  /** A tier of the query cache that the processes of a deployment share. Default: none. */
  readonly sharedCache?: SharedCacheTier;
  /** The host is closing: stops looks at a store that no request waits for. */
  readonly stopping?: AbortSignal;
  /**
   * MCP Tasks (ADR-0030, experimental): only for a host whose process outlives a request (`serve` with `SAB_TASKS`).
   * The host closes it. Absent: tasks are not offered.
   */
  readonly tasks?: TaskHost;
  /** Self-monitoring of the host (ADR-0029). Absent: nothing is recorded. */
  readonly telemetry?: TelemetrySource;
  /** A trusted proxy says the client used plain http. */
  readonly reportsPlainHttp?: (request: Request, env: unknown) => boolean;
}
