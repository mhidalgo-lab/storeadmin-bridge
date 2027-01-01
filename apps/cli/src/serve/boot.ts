// SPDX-License-Identifier: Apache-2.0
// Opens what a team server needs and fails closed: the master key, the database, every stored secret and every store
// address. Messages name settings and records, never values.
import {
  assuranceWarnings,
  KeyError,
  type Keyring,
  loadKeyring,
  openCredential,
  openImsApp,
  openPersonal,
} from '@storeadmin-bridge/auth';
import {
  type CodeExtension,
  type FetchLike,
  type Logger,
  systemClock,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import {
  type AppDeps,
  checkCodeExtensions,
  checkStores,
  DeploymentError,
  isLoopbackHost,
  isPrivateAddress,
  recordCodeExtensions,
} from '@storeadmin-bridge/http-app';
import type { Storage } from '@storeadmin-bridge/storage';
import { looseFileModes, openSqliteStorage } from '@storeadmin-bridge/storage-sqlite';
import { ConfigError } from '../config.ts';
import { loadCodeExtension } from '../extension/code.ts';
import { bundledExtensionInfos } from '../extension/load.ts';
import { clientAddress, looksLikeUnknownProxy, proxyReportsHttp } from './client-address.ts';
import { dnsCheckedFetch, type Resolver, resolveAll } from './dns-fetch.ts';
import type { ServeConfig } from './env.ts';
import { publicFetch } from './public-fetch.ts';

export interface Runtime {
  readonly deps: AppDeps;
  /**
   * Records what is deployed; a `ConfigError` when that must not start. A server calls it once its port is its own,
   * and serves nothing before it is done.
   */
  recordDeployment(): Promise<void>;
  close(): Promise<void>;
}

export interface OpenOptions {
  readonly logger: Logger;
  /** Test hooks: DNS and the request to a store. */
  readonly resolve?: Resolver;
  readonly fetch?: FetchLike;
  /**
   * `false`: what is stored is not checked, so that `admin` can open a database in order to repair it, and nothing is
   * recorded: only a server says what is deployed.
   */
  readonly verify?: boolean;
  /** `false`: no code extension is loaded, for what has no use for them. */
  readonly loadCode?: boolean;
}

/** Evaluates each module, which runs it. One that cannot be used stops the start. */
async function loadCode(files: readonly string[]): Promise<CodeExtension[]> {
  const loaded: CodeExtension[] = [];
  // One after the other: the message is of the first that is wrong, in the order of the setting.
  for (const file of files) loaded.push(await loadCodeExtension(file, '/'));
  return loaded;
}

const asSetting = (error: unknown): unknown =>
  error instanceof DeploymentError ? new ConfigError(error.message) : error;

export async function loadKeys(config: ServeConfig): Promise<Keyring> {
  try {
    return await loadKeyring({
      ...(config.masterKey === undefined ? {} : { current: config.masterKey }),
      ...(config.masterKeyPrevious === undefined ? {} : { previous: config.masterKeyPrevious }),
    });
  } catch (error) {
    // The hint names variables; neither text holds key material.
    if (error instanceof KeyError) throw new ConfigError(`${error.message} ${error.hint}`);
    throw error;
  }
}

/** Test mode against a loopback store: nothing leaves the machine. */
const staysLocal = (config: ServeConfig, host: string): boolean =>
  config.app.testMode && isLoopbackHost(host);

/** Whether any address of the host is private. */
export function privateAddressCheck(
  config: ServeConfig,
  resolve: Resolver = resolveAll,
): (hostname: string) => Promise<boolean> {
  return async (hostname) => {
    const host = hostname.replace(/^\[|\]$/g, '');
    if (staysLocal(config, host)) return false;
    if (/^[\d.]+$/.test(host) || host.includes(':')) return isPrivateAddress(host);
    return (await resolve(host)).some((address) => isPrivateAddress(address));
  };
}

/** A wrong key is found at start, not at the first tool call. */
async function secretProblems(storage: Storage, keyring: Keyring): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  do {
    const page = await storage.credentials.list({ limit: 100, ...(after === undefined ? {} : { after }) });
    for (const credential of page.items)
      try {
        const store = await storage.stores.get(credential.storeId);
        // An Adobe app opens in its own way: it signs in no connection.
        const open = credential.authKind === 'ims-app' ? openImsApp : openCredential;
        await open(keyring, credential, store?.url ?? '');
      } catch (error) {
        if (!(error instanceof KeyError)) throw error;
        out.push(`credential "${credential.name}": ${error.message} ${error.hint}`);
      }
    after = page.next;
  } while (after !== undefined);
  do {
    const page = await storage.personalCredentials.list({
      limit: 100,
      ...(after === undefined ? {} : { after }),
    });
    for (const login of page.items)
      try {
        const store = await storage.stores.get(login.storeId);
        await openPersonal(keyring, login, store?.url ?? '');
      } catch (error) {
        if (!(error instanceof KeyError)) throw error;
        out.push(
          `personal login ${login.id}: ${error.message} ${error.hint} To remove it: storeadmin-bridge admin personal-login delete ${login.id}`,
        );
      }
    after = page.next;
  } while (after !== undefined);
  return out;
}

type Socket = { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
const socketAddress = (env: unknown): string | undefined => (env as Socket)?.incoming?.socket?.remoteAddress;

async function openStorage(path: string): Promise<Storage> {
  let storage: Storage;
  try {
    storage = openSqliteStorage(path);
  } catch {
    throw new ConfigError(
      'SAB_DATABASE cannot be opened. Check that the path is right, that its folder exists and that this user may read and write the file.',
    );
  }
  try {
    await storage.migrate();
  } catch {
    await storage.close().catch(() => undefined);
    throw new ConfigError(
      'The database could not be opened or migrated. Check that SAB_DATABASE is a database of this server, written by this version or an older one.',
    );
  }
  return storage;
}

export async function openRuntime(config: ServeConfig, options: OpenOptions): Promise<Runtime> {
  const { logger } = options;
  const keyring = await loadKeys(config);
  // Before the database is opened: a wrong one changes nothing.
  let codeExtensions: CodeExtension[] = [];
  try {
    if (options.loadCode !== false) codeExtensions = await loadCode(config.codeExtensions);
    checkCodeExtensions(codeExtensions);
  } catch (error) {
    throw asSetting(error);
  }
  const storage = await openStorage(config.database);
  try {
    const loose = looseFileModes(config.database);
    if (loose.length > 0)
      logger.warn('database files are open to other users of this host', {
        files: loose.map((f) => `${f.file} (${f.mode})`),
        hint: 'They hold sealed secrets and personal data: chmod 600 them, unless a group needs them on purpose.',
      });
    let proxyWarnAgainAt = 0;
    const deps: AppDeps = {
      storage,
      keyring,
      config: config.app,
      fetch: dnsCheckedFetch({
        allowPrivateAddresses: config.app.allowPrivateAddresses,
        skip: (host) => staysLocal(config, host),
        logger,
        ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
        ...(options.fetch === undefined ? {} : { inner: options.fetch }),
      }),
      clientMetadataFetch: publicFetch({ isAllowedLoopback: (host) => staysLocal(config, host) }),
      clock: systemClock,
      random: webCryptoRandom,
      logger,
      bundledExtensions: await bundledExtensionInfos(),
      codeExtensions,
      ...(options.verify === false ? { deploymentUnknown: true } : {}),
      ...(config.app.allowPrivateAddresses
        ? {}
        : { resolvesToPrivate: privateAddressCheck(config, options.resolve) }),
      // The socket's address; forwarding headers only from a configured reverse proxy.
      clientAddress: (request, env) => {
        const socket = socketAddress(env);
        const forwarded = request.headers.get('x-forwarded-for');
        // Seldom: anybody can send the header.
        if (
          Date.now() >= proxyWarnAgainAt &&
          looksLikeUnknownProxy(socket, forwarded, config.trustedProxies)
        ) {
          proxyWarnAgainAt = Date.now() + 60 * 60_000;
          logger.warn(
            'a request with X-Forwarded-For came from an address that is not in SAB_TRUSTED_PROXIES. If it is your proxy, add it: until then everybody behind it counts as one client, and wrong tokens of one lock out all',
            { address: socket },
          );
        }
        return clientAddress(socket, forwarded, config.trustedProxies);
      },
      reportsPlainHttp: (request, env) =>
        proxyReportsHttp(socketAddress(env), request.headers.get('x-forwarded-proto'), config.trustedProxies),
    };
    // Not for `admin`, which would repeat them with every command.
    if (options.verify !== false && config.app.identity !== undefined)
      for (const warning of assuranceWarnings(config.app.identity)) logger.warn(warning);
    const problems =
      options.verify === false
        ? []
        : [...(await secretProblems(storage, keyring)), ...(await checkStores(deps))];
    if (problems.length > 0)
      throw new ConfigError(
        `The server does not start: ${problems.length} problem(s) with what is stored.\n${problems.map((p) => `  - ${p}`).join('\n')}`,
      );
    const recordDeployment = (): Promise<void> =>
      recordCodeExtensions(storage, codeExtensions, deps.clock.now()).then(
        () => {},
        (error: unknown) => {
          throw asSetting(error);
        },
      );
    return { deps, recordDeployment, close: () => storage.close() };
  } catch (error) {
    await storage.close().catch(() => undefined);
    throw error;
  }
}
