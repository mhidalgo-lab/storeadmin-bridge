// SPDX-License-Identifier: Apache-2.0
// The query cache (ADR-0025): completed answers to the reads whose operation declares `cache`, per credential. Answers
// are kept as JSON text, so every reader parses its own copy and none can change another's. The memory tier is bounded
// in entries and bytes; a host may add a shared tier (the Cache API on Workers). Only completed answers are stored,
// never something in flight, which another request cannot await on Workers (L-201).
import { TtlCache } from './cache.ts';
import type { Connection, Credential } from './commerce/connection.ts';
import type { Clock } from './context.ts';
import { VERSION } from './version.ts';

/** What an operation declares to be cached. Only built-in ones can: a manifest has no such key. */
export interface CachePolicy {
  readonly ttlMs: number;
}

/** No operation may declare a longer lifetime. */
export const MAX_CACHE_TTL_MS: number = 10 * 60_000;

/** The shape of the store and of its catalogue. As long as the lists of the store are kept for limits. */
export const CACHE_MODEL: CachePolicy = Object.freeze({ ttlMs: 5 * 60_000 });
/** Names behind ids. */
export const CACHE_LABELS: CachePolicy = Object.freeze({ ttlMs: MAX_CACHE_TTL_MS });

export const QUERY_CACHE_LIMITS: {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
} = Object.freeze({ maxEntries: 200, maxBytes: 8 * 1024 * 1024, maxEntryBytes: 1024 * 1024 });

/** A store shared between the processes of a deployment. Its failures are the cache's to ignore. */
export interface SharedCacheTier {
  /** Most reads and writes one tool call may make (on Workers each is a subrequest). */
  readonly maxCallsPerToolCall: number;
  /** `key` is a hex digest: it names nothing and reveals nothing. */
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface CachedAnswer {
  /** The answer as JSON text. */
  readonly json: string;
  /** When the store answered, epoch ms. */
  readonly storedAt: number;
}

/** Where an answer is filed. `digest` covers the credential itself, the address and the whole request. */
export interface CacheKey {
  readonly connection: string;
  readonly operation: string;
  readonly digest: string;
}

/**
 * The cache state of ONE tool call: what it got from the cache, which the result reports, and the reads in flight, so
 * that the same read asked twice inside the call is made once. Never shared between calls. A context without it reads
 * the store: that is how everything but a read tool behaves.
 */
export interface CacheUse {
  hits: number;
  /** When the oldest cached answer used was read from the store. */
  oldestStoredAt: number | undefined;
  sharedCalls: number;
  /** Reads that were missed in the shared tier and still hold the call that stores their answer there. */
  readonly reserved: Set<string>;
  readonly inflight: Map<string, Promise<unknown>>;
}

export function createCacheUse(): CacheUse {
  return { hits: 0, oldestStoredAt: undefined, sharedCalls: 0, reserved: new Set(), inflight: new Map() };
}

/** Records that part of this call's answer is data read at `storedAt`. */
export function noteCacheHit(use: CacheUse, storedAt: number): void {
  use.hits += 1;
  use.oldestStoredAt = Math.min(use.oldestStoredAt ?? storedAt, storedAt);
}

const secretsOf = (c: Credential): readonly (string | undefined)[] => {
  switch (c.kind) {
    case 'oauth':
      return [c.consumerKey, c.consumerSecret, c.accessToken, c.accessTokenSecret].map((s) => s.reveal());
    case 'bearer':
      return [c.token.reveal()];
    case 'admin':
      return [c.username, c.password?.reveal(), c.token?.reveal()];
    case 'ims':
      return [c.clientId, c.orgId, c.clientSecret?.reveal(), c.token?.reveal()];
  }
};

/**
 * The key of one read of one connection that has a credential. Another secret, address or request is another key, so a
 * caller is only ever answered what their own credential was answered to the very same request.
 */
export async function cacheKey(
  connection: Connection & { readonly credential: Credential },
  connectionKey: string,
  operation: string,
  request: unknown,
): Promise<CacheKey> {
  const { credential, url, platform } = connection;
  const material = JSON.stringify([
    VERSION,
    connectionKey,
    credential.kind,
    secretsOf(credential),
    url,
    platform,
    operation,
    request,
  ]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  const digest = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  return { connection: connectionKey, operation, digest };
}

interface Entry extends CachedAnswer {
  readonly expiresAt: number;
}

const SHARED_HEADER_RE = /^(\d{1,15}) (\d{1,15})$/;
/** JSON keeps a name with a line break from reaching into another's entries. */
const prefixOf = (connection: string, operation?: string): string =>
  `${JSON.stringify(connection)}\n${operation === undefined ? '' : `${JSON.stringify(operation)}\n`}`;
const memoryKey = (k: CacheKey): string => `${prefixOf(k.connection, k.operation)}${k.digest}`;
const bytesOf = (s: string): number => new TextEncoder().encode(s).byteLength;

export class QueryCache {
  readonly #clock: Clock;
  readonly #memory: TtlCache<Entry>;
  /** Entries stored at or before these times are refused: the shared tier cannot be emptied by prefix. */
  readonly #revoked: TtlCache<number>;
  readonly #shared: SharedCacheTier | undefined;
  readonly #maxEntryBytes: number;

  constructor(options: {
    clock: Clock;
    shared?: SharedCacheTier;
    maxEntries?: number;
    maxBytes?: number;
    maxEntryBytes?: number;
  }) {
    this.#clock = options.clock;
    this.#shared = options.shared;
    this.#maxEntryBytes = options.maxEntryBytes ?? QUERY_CACHE_LIMITS.maxEntryBytes;
    this.#memory = new TtlCache<Entry>({
      max: options.maxEntries ?? QUERY_CACHE_LIMITS.maxEntries,
      maxBytes: options.maxBytes ?? QUERY_CACHE_LIMITS.maxBytes,
      sizeOf: (e) => bytesOf(e.json),
      ttlMs: MAX_CACHE_TTL_MS,
      clock: options.clock,
    });
    this.#revoked = new TtlCache<number>({ max: 1_000, ttlMs: MAX_CACHE_TTL_MS, clock: options.clock });
  }

  get size(): number {
    return this.#memory.size;
  }

  get bytes(): number {
    return this.#memory.bytes;
  }

  /** The time by which a revocation is judged: taken before the store is asked. */
  now(): number {
    return this.#clock.now();
  }

  /**
   * `share`: whether this answer may be in the shared tier at all. A read there is only made where the call that would
   * store the answer after a miss is left too: else a few reads of one tool call would use up every call, and nothing
   * would ever be stored. A hit gives that call back.
   */
  async get(
    key: CacheKey,
    policy: CachePolicy,
    use: CacheUse,
    share: boolean,
  ): Promise<CachedAnswer | undefined> {
    const local = this.#memory.get(memoryKey(key));
    if (local !== undefined) return local;
    if (!share || !this.#spend(use, 2)) return undefined;
    const entry = await this.#readShared(key, policy);
    if (entry === undefined) {
      use.reserved.add(key.digest);
      return undefined;
    }
    use.sharedCalls -= 1;
    this.#memory.set(memoryKey(key), entry, entry.expiresAt - this.#clock.now());
    return entry;
  }

  /**
   * Stores a complete answer that was asked of the store at `askedAt`. One over the per-entry cap is not kept, nor one
   * whose connection or operation was revoked while it was read.
   */
  async set(
    key: CacheKey,
    json: string,
    policy: CachePolicy,
    use: CacheUse,
    share: boolean,
    askedAt: number = this.#clock.now(),
  ): Promise<void> {
    if (bytesOf(json) > this.#maxEntryBytes || this.#revokedSince(key, askedAt)) return;
    const entry = { json, storedAt: askedAt, expiresAt: askedAt + policy.ttlMs };
    const ttlMs = entry.expiresAt - this.#clock.now();
    if (ttlMs <= 0) return;
    this.#memory.set(memoryKey(key), entry, ttlMs);
    if (!share || this.#shared === undefined) return;
    if (!use.reserved.delete(key.digest) && !this.#spend(use, 1)) return;
    try {
      await this.#shared.put(
        key.digest,
        `${entry.storedAt} ${entry.expiresAt}\n${json}`,
        Math.ceil(ttlMs / 1000),
      );
    } catch {
      // The shared tier only saves requests: without it the next isolate asks the store.
    }
  }

  /** Drops what is kept for a connection, or only what one operation was answered. */
  revoke(connection: string, operation?: string): void {
    const prefix = prefixOf(connection, operation);
    this.#memory.deletePrefix(prefix);
    this.#revoked.set(prefix, this.#clock.now());
  }

  /** Counts calls to the shared tier, where this tool call has them left. */
  #spend(use: CacheUse, calls: number): boolean {
    if (this.#shared === undefined || use.sharedCalls + calls > this.#shared.maxCallsPerToolCall)
      return false;
    use.sharedCalls += calls;
    return true;
  }

  #revokedSince(key: CacheKey, at: number): boolean {
    const revokedAt = Math.max(
      this.#revoked.get(prefixOf(key.connection)) ?? Number.NEGATIVE_INFINITY,
      this.#revoked.get(prefixOf(key.connection, key.operation)) ?? Number.NEGATIVE_INFINITY,
    );
    return at <= revokedAt;
  }

  async #readShared(key: CacheKey, policy: CachePolicy): Promise<Entry | undefined> {
    let raw: string | undefined;
    try {
      raw = await this.#shared?.get(key.digest);
    } catch {
      return undefined;
    }
    if (raw === undefined) return undefined;
    const cut = raw.indexOf('\n');
    const header = SHARED_HEADER_RE.exec(raw.slice(0, Math.max(0, cut)));
    if (header === null) return undefined;
    const storedAt = Number(header[1]);
    // Never older than this build's own lifetime for the operation, whatever the entry claims.
    const expiresAt = Math.min(Number(header[2]), storedAt + policy.ttlMs);
    if (expiresAt <= this.#clock.now() || this.#revokedSince(key, storedAt)) return undefined;
    return { json: raw.slice(cut + 1), storedAt, expiresAt };
  }
}
