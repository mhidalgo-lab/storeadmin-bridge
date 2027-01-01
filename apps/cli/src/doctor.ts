// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge doctor [connection]`: tries each store the way the tools would and says what to fix, and why a tool
// is not offered. It only reads, and shows no data of the store.
import {
  ACCESS,
  type Access,
  type Connection,
  createLogger,
  ErrorCode,
  type FetchLike,
  hasModule,
  hasOperation,
  isSabError,
  onPlatform,
  runOperation,
  type StoreProfile,
  signInOf,
  WRITE_ACCESS,
  writesTo,
} from '@storeadmin-bridge/core';
import { type Config, ConfigError, DEPRECATED_SETTINGS, type Env, loadConfig } from './config.ts';
import { type LoadedExtensions, loadExtensions } from './extension/load.ts';
import { probeExtension } from './extension/probe.ts';
import type { Io } from './main.ts';
import { createHost, type Host } from './stdio.ts';

type Mark = 'ok' | 'note' | 'problem';
export type Say = (mark: Mark, text: string) => void;

/** What `doctor` adds to the text of an error, where people usually get stuck. */
const EXTRA: Partial<Record<string, string>> = {
  [ErrorCode.UpstreamError]:
    'Usually a web page came instead of an answer: a firewall or a maintenance page, or the address is not the storefront.',
};

/** Errors that would be the same for every other question. */
const HOPELESS: ReadonlySet<string> = new Set([
  ErrorCode.ConfigMissing,
  ErrorCode.SignInRequired,
  ErrorCode.UpstreamAuth,
  // The store view of the configuration.
  ErrorCode.InputInvalid,
]);

export interface DoctorDeps {
  readonly env: Env;
  readonly io: Io;
  readonly fetch?: FetchLike;
  /** The version of Node that runs this. */
  readonly node?: string;
}

/** The oldest Node that the package supports (`engines` in its package.json). */
export const MIN_NODE = 24;

/** What is about the whole configuration, not about one store. */
function general(config: Config, extensions: LoadedExtensions, env: Env, node: string, say: Say): void {
  if (Number(node.split('.')[0]) < MIN_NODE)
    say('note', `This is Node ${node}, and the package needs ${MIN_NODE} or newer.`);
  for (const d of DEPRECATED_SETTINGS)
    if (env[d.name] !== undefined) say('note', `${d.name} is deprecated: use ${d.instead}.`);
  const empty = Object.keys(env).filter((k) => k.startsWith('SAB_') && env[k]?.trim() === '');
  if (empty.length > 0) say('note', `Set but empty, so they count as not set: ${empty.join(', ')}.`);
  if (!config.connections.some((c) => c.writes !== undefined)) {
    const idle = ['SAB_WRITE_LIMIT', 'SAB_WRITE_PRICE_CHANGE_PCT'].filter((k) => env[k]?.trim());
    if (idle.length > 0) say('note', `Without effect while changes are off: ${idle.join(', ')}.`);
  }
  for (const { where, name } of config.fromKeychain)
    say('ok', `${where} comes from the keychain item "${name}".`);
  const unused = extensions.loaded
    .map((e) => e.manifest.id)
    .filter((id) => !extensions.switched.connections.some((c) => c.extensions?.includes(id)));
  if (unused.length > 0)
    say(
      'note',
      `Extensions that no connection turns on, so their tools are not offered: ${unused.join(', ')}.`,
    );
}

const line =
  (out: (text: string) => void): Say =>
  (mark, text) =>
    out(`  ${mark.padEnd(8)}${text}`);

export async function doctor(
  name: string | undefined,
  { env, io, fetch, node = process.versions.node }: DoctorDeps,
): Promise<number> {
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    io.err(error.message);
    return 2;
  }
  const wanted = config.connections.filter((c) => name === undefined || c.name === name);
  if (wanted.length === 0) {
    const names = config.connections.map((c) => c.name).join(', ');
    io.err(
      names === ''
        ? 'No store is configured: see docs/guide/getting-started.md.'
        : `There is no such connection. Connections: ${names}.`,
    );
    return 2;
  }
  let extensions: LoadedExtensions;
  try {
    extensions = await loadExtensions(config);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    io.err(error.message);
    return 2;
  }
  const host = createHost(config, env, createLogger({ level: 'error' }), {
    extensions,
    ...(fetch ? { fetch } : {}),
  });
  let problems = 0;
  general(config, extensions, env, node, line(io.out));
  // With the extensions that the environment turns on for all of them.
  const switched = extensions.switched.connections.filter((c) => wanted.some((w) => w.name === c.name));
  for (const connection of switched) {
    io.out(`${connection.name}: ${connection.url}, ${signInOf(connection)}`);
    const say: Say = (mark, text) => {
      if (mark === 'problem') problems++;
      line(io.out)(mark, text);
    };
    if (!(await examine(host, connection, say))) continue;
    const costly = extensions.registry
      .select()
      .filter((t) => t.cost > config.limits.callBudget && host.toolset.packOn(t.pack, connection))
      .map((t) => t.name);
    if (costly.length > 0)
      say(
        'note',
        `Tools not offered because one call of them may need more than SAB_CALL_BUDGET (${config.limits.callBudget}) requests: ${costly.join(', ')}.`,
      );
    for (const e of extensions.loaded)
      if (connection.extensions?.includes(e.manifest.id)) await probeExtension(host, connection, e, say);
    for (const e of extensions.code) {
      const { id, version } = e.declaration;
      if (!connection.extensions?.includes(id)) continue;
      say('note', `${id} ${version} is a code extension: it runs in this server, with all its rights.`);
      await probeExtension(host, connection, e, say);
    }
  }
  // Loading ran it, whether or not a connection turns it on.
  for (const { declaration: d } of extensions.code)
    if (extensions.switched.connections.every((c) => !c.extensions?.includes(d.id)))
      io.out(
        `note: ${d.id} ${d.version} is a code extension: it was loaded and runs in this server, though no connection turns it on.`,
      );
  io.out(problems === 0 ? 'Everything works.' : `${problems} problem(s) found.`);
  return problems === 0 ? 0 : 1;
}

export const explain = (error: unknown): string => {
  if (!isSabError(error)) throw error;
  return [`${error.message} (${error.code})`, error.hint, EXTRA[error.code]].filter(Boolean).join(' ');
};

/** False when nothing else is worth asking. */
async function examine(host: Host, connection: Connection, say: Say): Promise<boolean> {
  const session = host.contextFor().stores.session(connection.name);
  const run = (a: Access) => {
    // A budget of its own for each question. In the store view of the connection, as the tools ask.
    const view = connection.storeView === undefined ? {} : { storeView: connection.storeView };
    return runOperation(host.contextFor(), session, a.op, { ...view, ...a.input });
  };

  const profile = await host.profiles.refresh(connection.name);
  const saas = connection.platform === 'saas';
  if (saas)
    say(
      'note',
      'Adobe Commerce as a Cloud Service: support is experimental, built from the documentation of Adobe.',
    );
  if (profile !== undefined) about(profile, say, saas);

  // A tool that changes something also reads, with permissions of packs that may be off.
  const changing = new Set(
    writesTo(connection)
      ? WRITE_ACCESS.filter((w) => host.toolset.packOn(w.pack, connection)).flatMap((w) => w.tools)
      : [],
  );
  for (const access of ACCESS) {
    const wanted = access.pack === 'core' || host.toolset.packOn(access.pack, connection);
    if (!wanted && !access.tools.some((t) => changing.has(t))) continue;
    if (!onPlatform(access.op, connection.platform)) continue;
    const without = `Affects ${access.tools.join(', ')}.`;
    try {
      await run(access);
      say('ok', access.permission);
    } catch (error) {
      if (!isSabError(error)) throw error;
      if (error.code === ErrorCode.NotFound) say('ok', access.permission);
      else if (HOPELESS.has(error.code)) {
        say('problem', explain(error));
        return false;
      } else if (
        error.code === ErrorCode.UpstreamForbidden &&
        error.details?.['status'] === undefined &&
        !saas
      )
        say(access.optional ? 'note' : 'problem', `${access.permission}: no permission. ${without}`);
      else if (access.optional && error.code === ErrorCode.NotSupported)
        say('note', `${access.permission}: this store does not have it. ${without}`);
      else say(access.optional ? 'note' : 'problem', `${access.permission}: ${explain(error)} ${without}`);
    }
  }
  if (writesTo(connection)) aboutWrites(host, connection, profile, say);
  else
    say(
      'note',
      'Changes are off, so no tool that changes something is offered. To allow them, set SAB_WRITES (or writes of the connection) and name the packs.',
    );
  for (const e of host.toolset.extensions(connection)) {
    if (e.unavailable.length > 0)
      say('note', `${e.id}: not offered for this store: ${e.unavailable.join(', ')}. ${e.reason ?? ''}`);
    if (e.writes === 'off' && writesTo(connection))
      say(
        'note',
        `${e.id}: its tools that change something are off. Name it in SAB_WRITE_EXTENSIONS or in write_extensions of the connection.`,
      );
  }
  const ofExtensions = new Set(host.toolset.extensions(connection).flatMap((e) => e.unavailable));
  const off = host.toolset.unavailable(connection).filter((t) => !ofExtensions.has(t));
  if (off.length > 0) say('note', `Tools not offered for this store: ${off.join(', ')}.`);
  const packsOff = host.toolset.packsOff(connection);
  if (packsOff.length > 0)
    say(
      'note',
      `Packs that are off and that this store could use: ${packsOff.map((p) => `${p.id} (${p.title})`).join(', ')}. To turn one on, name it in SAB_PACKS or in the packs of the connection, together with those that are on now: ${host.toolset.packsOn(connection).join(', ')}.`,
    );
  for (const e of host.toolset.suggested(connection))
    say('note', `The store has ${e.found.join(' and ')}: the extension "${e.id}" can read it. It is off.`);
  return true;
}

/** What the store lets this credential change, by its list of endpoints: trying would change something. */
function aboutWrites(host: Host, connection: Connection, profile: StoreProfile | undefined, say: Say): void {
  say('note', 'Changes are on: a person approves each one before it is sent.');
  const wanted = WRITE_ACCESS.filter(
    (w) =>
      host.toolset.packOn(w.pack, connection) &&
      onPlatform(w.op, connection.platform) &&
      (w.module === undefined || (hasModule(profile, w.module.name) ?? true) === w.module.present),
  );
  if (wanted.length === 0) {
    say('note', 'No pack with changes is on: name order-writes or catalog-writes in the packs.');
    return;
  }
  if (profile?.writes === undefined) {
    say(
      'note',
      `The permissions for changes cannot be checked, because the store does not list its endpoints. Needed: ${[...new Set(wanted.map((w) => w.permission))].join('; ')}.`,
    );
    return;
  }
  for (const permission of new Set(wanted.map((w) => w.permission))) {
    const of = wanted.filter((w) => w.permission === permission);
    if (of.every((w) => hasOperation(profile, w.op))) say('ok', `${permission} (changes)`);
    else
      say(
        'problem',
        `${permission}: no permission to change. Affects ${[...new Set(of.flatMap((w) => w.tools))].join(', ')}.`,
      );
  }
}

function about(p: StoreProfile, say: Say, saas: boolean): void {
  if (p.modules !== undefined)
    say(
      'ok',
      `${p.product ?? 'Store'}${p.version === undefined ? '' : ` ${p.version}`}, ${p.modules.length} modules`,
    );
  // The rest is only asked of stores that document it.
  if (saas) return;
  if (p.problems.version !== undefined)
    say('note', 'The page with the version does not answer. Nothing needs it: the version is only shown.');
  if (p.reads !== undefined) say('ok', `${p.reads.length} endpoints this credential may read`);
  else if (p.modules !== undefined)
    say(
      'note',
      'The store does not list its endpoints, often because of one module that describes them wrongly. Tools still work, but one that the store cannot run is only noticed when it is used.',
    );
  if (p.graphql === 'open') say('ok', 'GraphQL answers');
  else
    say(
      'note',
      `GraphQL ${p.graphql === 'closed' ? 'is not open to this server' : 'does not answer'}: diagnose_product cannot say what a shopper sees.`,
    );
}
