// SPDX-License-Identifier: Apache-2.0
// The two targets of `admin`. Both speak the JSON of the admin API, so the commands are written once.
//
// Local (SAB_DATABASE and the master key; whoever can read both is trusted): the admin API itself runs in this process,
// with a short-lived admin token of the first owner that is revoked when the command ends. Every request passes the
// same checks as a remote one, and every change leaves its audit row.
//
// Remote (SAB_ADMIN_URL and SAB_ADMIN_TOKEN): the same requests over https, without following redirects.
import { hashToken, newToken } from '@storeadmin-bridge/auth';
import { ErrorCode, type FetchLike, isSabError, outboundFetch, readCapped } from '@storeadmin-bridge/core';
import { adminApi, createAppServices } from '@storeadmin-bridge/http-app';
import { ConfigError, type Env, present } from '../config.ts';
import { proxied } from '../proxy.ts';
import type { Runtime } from '../serve/boot.ts';

/** What says where a remote server is. */
export const ADMIN_ENV_KEYS = ['SAB_ADMIN_URL', 'SAB_ADMIN_TOKEN'] as const;

export interface ApiReply {
  readonly status: number;
  readonly json: unknown;
}

export interface Transport {
  request(method: string, path: string, body?: unknown): Promise<ApiReply>;
  close(): Promise<void>;
}

/** An error answer of the admin API, or of the way to it. */
export class ApiFailure extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  /** More of the error body: the findings of a refused manifest. */
  readonly details: readonly string[];
  constructor(code: string, message: string, hint?: string, details: readonly string[] = []) {
    super(message);
    this.name = 'ApiFailure';
    this.code = code;
    this.hint = hint;
    this.details = details;
  }
}

export const LOCAL_TOKEN_NAME = 'local-cli';
const LOCAL_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

async function firstOwner(runtime: Runtime) {
  let after: string | undefined;
  do {
    const page = await runtime.deps.storage.users.list({
      limit: 100,
      ...(after === undefined ? {} : { after }),
    });
    const owner = page.items.find((u) => u.role === 'owner' && u.disabledAt === undefined);
    if (owner !== undefined) return owner;
    after = page.next;
  } while (after !== undefined);
  return undefined;
}

/** Takes over the runtime: it is closed with the transport, and at once when there is none. */
export async function openLocal(runtime: Runtime): Promise<Transport> {
  try {
    return await signInLocally(runtime);
  } catch (error) {
    await runtime.close().catch(() => undefined);
    throw error;
  }
}

async function signInLocally(runtime: Runtime): Promise<Transport> {
  const { deps } = runtime;
  const owner = await firstOwner(runtime);
  if (owner === undefined)
    throw new ConfigError('This database has no owner yet. Run "storeadmin-bridge admin init" first.');
  const now = deps.clock.now();
  const text = newToken('admin', deps.random);
  const record = await deps.storage.tokens.create(
    {
      kind: 'admin',
      userId: owner.id,
      name: LOCAL_TOKEN_NAME,
      hash: await hashToken(text),
      expiresAt: now + LOCAL_TOKEN_TTL_MS,
    },
    now,
    { audit: { at: now, kind: 'admin', action: 'cli.local-session', outcome: 'ok', userId: owner.id } },
  );
  // Each command has its own token, so the limit per token never stops a local command.
  const config = { ...deps.config, rateLimits: { ...deps.config.rateLimits, perAdminPerMinute: 100_000 } };
  const local = { ...deps, config };
  const app = adminApi(local, createAppServices(local));
  return {
    async request(method, path, body) {
      const res = await app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${text}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const raw = await res.text();
      return { status: res.status, json: raw === '' ? undefined : JSON.parse(raw) };
    },
    async close() {
      await deps.storage.tokens.revoke(record.id, deps.clock.now()).catch(() => undefined);
      await runtime.close();
    },
  };
}

/** Exactly these: a name under `.localhost` may resolve to anything. */
const isThisComputer = (host: string): boolean => /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(host);

export function openRemote(env: Env, send: FetchLike = outboundFetch): Transport {
  const url = env['SAB_ADMIN_URL'];
  const token = env['SAB_ADMIN_TOKEN']?.trim();
  if (!present(url) || !present(token))
    throw new ConfigError(
      'A remote server needs SAB_ADMIN_URL (its address) and SAB_ADMIN_TOKEN (an admin token).',
    );
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new ConfigError('SAB_ADMIN_URL must be an absolute URL.');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isThisComputer(parsed.hostname)))
    throw new ConfigError('SAB_ADMIN_URL must use https (http only for localhost, 127.0.0.0/8 and ::1).');
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '')
    throw new ConfigError('SAB_ADMIN_URL must not contain credentials, a query or a fragment.');
  if (!/^saba_[A-Za-z0-9_-]{43}$/.test(token))
    throw new ConfigError('SAB_ADMIN_TOKEN is not an admin token (saba_...).');
  if (proxied(parsed.origin, env))
    throw new ConfigError(
      'SAB_ADMIN_URL uses http, and a proxy of the environment would get the admin token in clear text. Name this host in NO_PROXY.',
    );
  if (parsed.protocol === 'https:' && env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0')
    throw new ConfigError(
      'The admin token is not sent while NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checks off. Remove it; for a certificate of your own, use NODE_EXTRA_CA_CERTS.',
    );
  return {
    async request(method, path, body) {
      let res: Response;
      let raw: string;
      try {
        res = await send(`${parsed.origin}/admin/api/v1${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'manual',
          signal: AbortSignal.timeout(150_000),
        });
        raw = new TextDecoder().decode(await readCapped(res, MAX_ANSWER_BYTES));
      } catch (error) {
        if (isSabError(error) && error.code === ErrorCode.LimitResponseTooLarge)
          throw new ApiFailure(
            error.code,
            `The answer of the server is larger than this command reads (${MAX_ANSWER_BYTES / 1024 / 1024} MiB).`,
            'The server was reached, so a change that was asked for may have been made. Run the command on the server itself.',
          );
        throw new ApiFailure('SAB_UNREACHABLE', 'The server could not be reached (SAB_ADMIN_URL).');
      }
      if (res.status >= 300 && res.status < 400)
        throw new ApiFailure(
          'SAB_REDIRECT',
          'The server answered with a redirect, which is not followed.',
          'Set SAB_ADMIN_URL to the exact https address of the server.',
        );
      try {
        return { status: res.status, json: raw === '' ? undefined : JSON.parse(raw) };
      } catch {
        throw new ApiFailure(
          'SAB_BAD_ANSWER',
          'The server did not answer with JSON. Is SAB_ADMIN_URL a storeadmin-bridge server?',
        );
      }
    },
    async close() {},
  };
}
