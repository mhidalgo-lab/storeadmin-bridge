// SPDX-License-Identifier: Apache-2.0
// What a connected store is and which endpoints this credential may read (ADR-0013). Built from the store's own
// answers. Each source may fail alone: what is not known never hides a tool.

import { z } from 'zod';
import type { ToolContext, UpstreamGate } from '../context.ts';
import { ErrorCode, isSabError, SabError } from '../errors.ts';
import type { Operation } from '../extensions/manifest.ts';
import { readCapped } from '../http/read.ts';
import { together } from '../together.ts';
import { statusError } from './admin-login.ts';
import { at } from './answer.ts';
import { type Connection, connectionKey } from './connection.ts';
import { NO_VIEW_GRAPHQL_RE } from './run.ts';
import type { StoreSession } from './session.ts';
import type { WriteOperation } from './write-operation.ts';

export const PRODUCTS = [
  'Adobe Commerce',
  'Magento Open Source',
  'Mage-OS',
  'Adobe Commerce as a Cloud Service',
] as const;
const SOURCES = ['version', 'modules', 'endpoints', 'graphql'] as const;
export type ProfileSource = (typeof SOURCES)[number];

const LIST = z.array(z.string().max(300)).max(20_000);
const profileSchema = z.strictObject({
  v: z.literal(1),
  /** When the store was last asked, epoch ms. */
  checkedAt: z.number(),
  /** When the endpoints were last read. */
  endpointsAt: z.number().optional(),
  product: z.enum(PRODUCTS).optional(),
  /** Major and minor only: stores do not say more. */
  version: z
    .string()
    .regex(/^\d{1,3}\.\d{1,3}$/)
    .optional(),
  modules: LIST.optional(),
  /** GET paths this credential may use, with `{}` for each parameter. */
  reads: LIST.optional(),
  /** The same for changes: `POST /V1/orders/{}/comments`. Absent in a profile of an older version. */
  writes: LIST.optional(),
  graphql: z.enum(['open', 'closed']).optional(),
  /** Sources that failed at the last look, with our error code. */
  problems: z.partialRecord(z.enum(SOURCES), z.string().max(60)),
  /** The last difference seen. Counts only: names would tell what the store runs. */
  changed: z
    .strictObject({
      at: z.number(),
      fromVersion: z.string().max(10).optional(),
      modulesAdded: z.number(),
      modulesRemoved: z.number(),
      endpointsAdded: z.number(),
      endpointsRemoved: z.number(),
    })
    .optional(),
});

type Opt<T> = T | undefined;
export interface StoreProfile {
  v: 1;
  checkedAt: number;
  endpointsAt?: Opt<number>;
  product?: Opt<(typeof PRODUCTS)[number]>;
  version?: Opt<string>;
  modules?: Opt<string[]>;
  reads?: Opt<string[]>;
  writes?: Opt<string[]>;
  graphql?: Opt<'open' | 'closed'>;
  problems: Partial<Record<ProfileSource, string>>;
  changed?: Opt<{
    at: number;
    fromVersion?: Opt<string>;
    modulesAdded: number;
    modulesRemoved: number;
    endpointsAdded: number;
    endpointsRemoved: number;
  }>;
}

/** Reads a kept profile; anything that is not one is ignored. */
export function parseProfile(value: unknown): StoreProfile | undefined {
  const r = profileSchema.safeParse(value);
  return r.success ? (r.data as StoreProfile) : undefined;
}

/** `/V1/orders/{id}` and `/V1/orders/{orderId}` are the same endpoint. */
const shape = (path: string): string => path.replace(/\{\w+\}/g, '{}');

/** Whether the store has what an operation needs, as far as is known. */
export function hasOperation(profile: StoreProfile | undefined, op: Operation | WriteOperation): boolean {
  if ('write' in op) {
    const wanted = shape(op.write);
    return (
      profile?.writes === undefined ||
      profile.writes.includes(wanted) ||
      profile.writes.includes(`${wanted}/`)
    );
  }
  if (!('rest' in op)) return profile?.graphql !== 'closed';
  const path = shape(op.rest.slice(4));
  // Some modules declare their path with a slash at the end. The store answers with or without it.
  return profile?.reads === undefined || profile.reads.includes(path) || profile.reads.includes(`${path}/`);
}

export function hasModule(profile: StoreProfile | undefined, module: string): boolean | undefined {
  return profile?.modules?.includes(module);
}

function productOf(
  name: string | undefined,
  edition: string | undefined,
  modules: Opt<string[]>,
): StoreProfile['product'] {
  if (name === 'Mage-OS') return 'Mage-OS';
  if (edition !== undefined) return edition === 'Community' ? 'Magento Open Source' : 'Adobe Commerce';
  if (modules === undefined) return undefined;
  if (modules.includes('Magento_Enterprise') || modules.includes('Magento_AdminGws')) return 'Adobe Commerce';
  return modules.some((m) => m.startsWith('MageOS_')) ? 'Mage-OS' : 'Magento Open Source';
}

type CallContext = Pick<ToolContext, 'budget' | 'clock' | 'random' | 'limits' | 'signal'>;

async function textOf(res: Response, ctx: CallContext): Promise<string> {
  const text = new TextDecoder().decode(await readCapped(res, ctx.limits.maxResponseBytes));
  if (res.status !== 200) throw statusError(res.status);
  return text;
}
const unreadable = () =>
  new SabError(ErrorCode.UpstreamError, 'The store answered with something unexpected.');
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable();
  }
}

async function readVersion(session: StoreSession, ctx: CallContext) {
  const text = await textOf(await session.version(ctx), ctx);
  const m = /^(Magento|Mage-OS)\/(\d{1,3}\.\d{1,3})(?: \((\w{1,20})\))?\s*$/.exec(text);
  if (m === null) throw unreadable();
  return { name: m[1], version: m[2], edition: m[3] };
}

async function readModules(session: StoreSession, ctx: CallContext): Promise<string[]> {
  const body = json(await textOf(await session.get({ path: '/V1/modules' }, ctx), ctx));
  if (!Array.isArray(body)) throw unreadable();
  return body.filter((m): m is string => typeof m === 'string' && /^\w{1,100}$/.test(m)).sort();
}

async function readEndpoints(
  session: StoreSession,
  ctx: CallContext,
): Promise<{ reads: string[]; writes: string[] }> {
  const body = json(await textOf(await session.get('schema', ctx), ctx)) as { paths?: unknown } | null;
  const paths = body?.paths;
  if (paths === null || typeof paths !== 'object') throw unreadable();
  const found = Object.entries(paths as Record<string, unknown>).filter(
    (e): e is [string, object] => e[1] !== null && typeof e[1] === 'object',
  );
  const reads = found.filter(([, methods]) => 'get' in methods).map(([path]) => shape(path));
  const writes = found.flatMap(([path, methods]) =>
    ['post', 'put'].filter((m) => m in methods).map((m) => `${m.toUpperCase()} ${shape(path)}`),
  );
  // A schema without a single readable endpoint says that it is wrong, not that the store is empty.
  if (reads.length === 0) throw unreadable();
  return { reads: [...new Set(reads)].sort(), writes: [...new Set(writes)].sort() };
}

async function readGraphql(session: StoreSession, ctx: CallContext): Promise<'open' | 'closed'> {
  const res = await session.graphql({ query: 'query { __typename }', variables: {} }, ctx);
  const { status } = res;
  if (status === 401 || status === 403 || status === 404) {
    res.body?.cancel().catch(() => undefined);
    return 'closed';
  }
  const body = json(await textOf(res, ctx)) as { data?: unknown } | null;
  // A wrong store view in the configuration says nothing about GraphQL.
  if (NO_VIEW_GRAPHQL_RE.test(String(at(body, 'errors.0.message') ?? ''))) throw unreadable();
  if (body?.data === undefined || body.data === null) return 'closed';
  return 'open';
}

const minus = (a: readonly string[], b: readonly string[]): number => {
  const other = new Set(b);
  return a.filter((x) => !other.has(x)).length;
};
const same = (a: Opt<readonly string[]>, b: Opt<readonly string[]>): boolean => a?.join() === b?.join();

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Looks at the store. The list of endpoints is large, so it is read only when the version or the modules changed, when
 * it is missing or a week old, or when `full` asks for it. A source that fails keeps its last value while the rest of
 * the store looks the same.
 */
export async function readProfile(
  session: StoreSession,
  ctx: CallContext,
  previous?: StoreProfile,
  full = false,
  /** Takes a slot of the shared limits, for one request at a time. When it refuses, there was no look. */
  slot?: () => Promise<() => Promise<void>>,
  /** False: the list of endpoints is never read, and none is kept. */
  wantsEndpoints = true,
): Promise<StoreProfile> {
  // The Cloud Service documents neither a version nor a list of endpoints, and its GraphQL is another one.
  const saas = session.connection.platform === 'saas';
  const endpoints = wantsEndpoints && !saas;
  const now = ctx.clock.now();
  const problems: StoreProfile['problems'] = {};
  const ask = async <T>(source: ProfileSource, read: () => Promise<T>): Promise<T | undefined> => {
    const release = await slot?.();
    try {
      return await read();
    } catch (error) {
      problems[source] = isSabError(error) ? error.code : ErrorCode.UpstreamUnavailable;
      return undefined;
    } finally {
      await release?.();
    }
  };
  const readers = [
    async () => (saas ? undefined : ask('version', () => readVersion(session, ctx))),
    () => ask('modules', () => readModules(session, ctx)),
    async () => (saas ? undefined : ask('graphql', () => readGraphql(session, ctx))),
  ] as const;
  const [version, modules, graphql] =
    slot === undefined
      ? await together([readers[0](), readers[1](), readers[2]()])
      : [await readers[0](), await readers[1](), await readers[2]()];
  const looksSame =
    (version === undefined || version.version === previous?.version) &&
    (modules === undefined || same(modules, previous?.modules));
  const old = now - (previous?.endpointsAt ?? 0) > WEEK_MS;
  let reads = looksSame && endpoints ? previous?.reads : undefined;
  let writes = looksSame && endpoints ? previous?.writes : undefined;
  let endpointsAt = looksSame && endpoints ? previous?.endpointsAt : undefined;
  // With a refused credential every other answer would be the same refusal.
  if (!endpoints) {
    // Megabytes of JSON: too much for some hosts.
  } else if (problems.modules === ErrorCode.UpstreamAuth || problems.modules === ErrorCode.SignInRequired)
    problems.endpoints = problems.modules;
  else if (full || old || reads === undefined || writes === undefined) {
    const fresh = await ask('endpoints', () => readEndpoints(session, ctx));
    if (fresh !== undefined) {
      reads = fresh.reads;
      writes = fresh.writes;
      endpointsAt = now;
    }
  }
  const next: StoreProfile = {
    v: 1,
    checkedAt: now,
    endpointsAt,
    product: saas
      ? 'Adobe Commerce as a Cloud Service'
      : (productOf(version?.name, version?.edition, modules) ?? previous?.product),
    version: version?.version ?? previous?.version,
    modules: modules ?? previous?.modules,
    reads,
    writes,
    graphql: graphql ?? previous?.graphql,
    problems,
    changed: previous?.changed,
  };
  if (previous !== undefined) {
    const count = (a: Opt<string[]>, b: Opt<string[]>) =>
      a === undefined || b === undefined ? 0 : minus(a, b);
    const difference = {
      modulesAdded: count(next.modules, previous.modules),
      modulesRemoved: count(previous.modules, next.modules),
      endpointsAdded: count(next.reads, previous.reads),
      endpointsRemoved: count(previous.reads, next.reads),
    };
    const upgraded = previous.version !== undefined && next.version !== previous.version;
    if (upgraded || Object.values(difference).some((n) => n > 0))
      next.changed = { at: now, ...(upgraded ? { fromVersion: previous.version } : {}), ...difference };
  }
  return next;
}

/** Whether there is anything to ask with. */
export const canConnect = (c: Connection): boolean => c.credential !== undefined;

/** Keeps profiles between runs. It holds what the store runs, so only the user of the server may read it. */
export interface ProfileCache {
  read(connection: Connection): Promise<unknown>;
  write(connection: Connection, profile: StoreProfile): Promise<void>;
}

export interface ProfilesOptions {
  readonly sessions: () => readonly StoreSession[];
  /** A context of its own for each look: it never spends the budget of a tool call. */
  readonly contextFor: () => CallContext;
  readonly cache?: ProfileCache;
  /** Shared limits for one look: each of its requests takes a slot, and none is sent while the store wants a pause. */
  readonly gate?: () => UpstreamGate | undefined;
  /** False: the list of endpoints is not read. Default true. */
  readonly endpoints?: boolean;
  /** Between two looks that a person asks for. Default 30 s. */
  readonly askedMs?: number;
  /** The profile of a connection is new or different. */
  readonly onChange?: (name: string) => void;
}

/** After a failure, or an endpoint that turned out to be missing. */
const AGAIN_MS = 600_000;
/** Between two looks that a person asks for, on their own computer. */
const ASKED_MS = 30_000;

/** What several `Profiles` of one host share: finished values only. */
interface Seen {
  readonly known: Map<string, StoreProfile>;
  readonly lastFull: Map<string, number>;
  /** When one of them last began a look by itself. */
  readonly started: Map<string, number>;
}

/** The profiles of the connections of one host, by their key (the name where a connection has none). */
export class Profiles {
  readonly #o: ProfilesOptions;
  readonly #seen: Seen;
  readonly #known: Map<string, StoreProfile>;
  readonly #lastFull: Map<string, number>;
  readonly #running = new Map<string, Promise<StoreProfile | undefined>>();
  readonly #runningFull = new Set<string>();
  #alone = false;
  /** False: only looks that a person asks for. */
  #begins = true;

  constructor(options: ProfilesOptions, seen?: Seen) {
    this.#o = options;
    this.#seen = seen ?? { known: new Map(), lastFull: new Map(), started: new Map() };
    this.#known = this.#seen.known;
    this.#lastFull = this.#seen.lastFull;
  }

  /**
   * One for a single request, for hosts where a request cannot wait for a promise of another. It knows what this one
   * knows and the other way round, but its looks are its own. A look that somebody began lately is not begun again.
   * With `begins` false it looks only when a person asks.
   */
  forRequest(begins = true): Profiles {
    const own = new Profiles(this.#o, this.#seen);
    own.#alone = true;
    own.#begins = begins;
    return own;
  }

  get(name: string): StoreProfile | undefined {
    return this.#known.get(name);
  }

  /** Takes the profiles kept from the last run. Never fails. */
  async load(): Promise<void> {
    await Promise.all(
      this.#o.sessions().map(async ({ connection }) => {
        const kept = parseProfile(await this.#o.cache?.read(connection).catch(() => undefined));
        if (kept !== undefined) this.#known.set(connectionKey(connection), kept);
      }),
    );
  }

  /** At the start: a kept profile that is old may hide a tool that works by now, and then nothing would use it. */
  start(): void {
    for (const name of this.#known.keys()) this.touch(name);
  }

  /** On each use of a connection: looks in the background when nothing is known, or when it is a day old. */
  touch(name: string): void {
    if (!this.#begins) return;
    const p = this.#known.get(name);
    const age = p === undefined ? Number.POSITIVE_INFINITY : this.#o.contextFor().clock.now() - p.checkedAt;
    const complete = p?.modules !== undefined || p?.reads !== undefined;
    if (age <= (complete ? DAY_MS : AGAIN_MS)) return;
    if (this.#alone && !this.#running.has(name)) {
      const now = this.#o.contextFor().clock.now();
      if (now - (this.#seen.started.get(name) ?? Number.NEGATIVE_INFINITY) < AGAIN_MS) return;
      this.#seen.started.set(name, now);
    }
    void this.#look(name, false);
  }

  /** The store does not have an endpoint its profile lists: it was changed since. */
  routeMissing(name: string): void {
    if (this.#begins && this.#o.endpoints !== false && this.#known.get(name)?.reads !== undefined)
      void this.#askAgain(name, AGAIN_MS);
  }

  /** Looks now, because a person asked. Right after another look it answers with that one. */
  async refresh(name: string): Promise<StoreProfile | undefined> {
    return (await this.#askAgain(name, this.#o.askedMs ?? ASKED_MS)) ?? this.#known.get(name);
  }

  /** When every look that runs now has ended. Never fails. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#running.values()]);
  }

  #askAgain(name: string, atLeast: number): Promise<StoreProfile | undefined> {
    const now = this.#o.contextFor().clock.now();
    if (now - (this.#lastFull.get(name) ?? Number.NEGATIVE_INFINITY) < atLeast)
      return this.#running.get(name) ?? Promise.resolve(undefined);
    this.#lastFull.set(name, now);
    return this.#look(name, true);
  }

  #look(name: string, full: boolean): Promise<StoreProfile | undefined> {
    const running = this.#running.get(name);
    // A look that is running may not read the endpoints: one that must read them comes after it.
    if (running !== undefined && (!full || this.#runningFull.has(name))) return running;
    if (full) this.#runningFull.add(name);
    const look: Promise<StoreProfile | undefined> = (running ?? Promise.resolve(undefined))
      .then(() => this.#lookNow(name, full))
      .catch(() => undefined)
      .finally(() => {
        if (this.#running.get(name) === look) this.#running.delete(name);
        if (full) this.#runningFull.delete(name);
      });
    this.#running.set(name, look);
    return look;
  }

  async #lookNow(name: string, full: boolean): Promise<StoreProfile | undefined> {
    const session = this.#o.sessions().find((s) => connectionKey(s.connection) === name);
    if (session === undefined || !canConnect(session.connection)) return undefined;
    const before = this.#known.get(name);
    const gate = this.#o.gate?.();
    const ctx = this.#o.contextFor();
    let next: StoreProfile;
    try {
      next = await readProfile(
        session,
        ctx,
        before,
        full,
        gate === undefined ? undefined : () => gate.enter(name, undefined, ctx.signal),
        this.#o.endpoints,
      );
      // Cut off at the end of the process: what failed says nothing about the store.
      if (ctx.signal?.aborted) return undefined;
    } catch (error) {
      // Refused by the shared limits: nobody looked, so the next person who asks need not wait.
      if (full) this.#lastFull.delete(name);
      this.#seen.started.delete(name);
      throw error;
    }
    this.#known.set(name, next);
    await this.#o.cache?.write(session.connection, next).catch(() => undefined);
    // Everything that decides whether a tool is offered.
    if (
      before === undefined ||
      !same(before.reads, next.reads) ||
      !same(before.writes, next.writes) ||
      !same(before.modules, next.modules) ||
      before.graphql !== next.graphql
    )
      this.#o.onChange?.(name);
    return next;
  }
}
