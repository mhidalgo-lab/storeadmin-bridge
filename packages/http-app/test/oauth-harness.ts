// SPDX-License-Identifier: Apache-2.0
// The OAuth authorization server under test (ADR-0020): the panel harness with OAuth on, fake client metadata documents
// and the steps a client and a person take (authorize, consent, token).
import type { FetchLike } from '@storeadmin-bridge/core';
import type { WorkspaceRecord } from '@storeadmin-bridge/storage';
import type { Handler } from '../../core/test/harness/fake-store.ts';
import type { AppConfig, AppDeps } from '../src/deps.ts';
import { listTools } from './helpers.ts';
import { ADA, type Client, type Panel, PUBLIC_URL, panelApp, type Step } from './panel-harness.ts';

export { ADA, listTools, PUBLIC_URL };

export const SLUG = 'harbor';
export const RESOURCE = `${PUBLIC_URL}/w/${SLUG}/mcp`;
export const CLIENT_ID = 'https://client.example.test/meta.json';
export const REDIRECT = 'https://app.example.test/cb';
export const DCR_ID = 'dcr_harborharborharborharb';
export const IP = '203.0.113.9';
export const OAUTH = { enabled: true, clientHosts: [] as string[] };

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
  return { verifier, challenge };
}

/** Client metadata documents by URL; every fetch is counted. */
export class FakeClients {
  readonly docs = new Map<string, { status: number; body: string; headers: Record<string, string> }>();
  readonly fetched: string[] = [];
  readonly fetch: FetchLike = async (url) => {
    this.fetched.push(String(url));
    const d = this.docs.get(String(url));
    if (d === undefined) return new Response('nope', { status: 404 });
    return new Response(d.body, { status: d.status, headers: d.headers });
  };
  set(
    clientId: string,
    extra: Record<string, unknown> = {},
    o: { status?: number; headers?: Record<string, string> } = {},
  ): void {
    this.docs.set(clientId, {
      status: o.status ?? 200,
      body: JSON.stringify({
        client_id: clientId,
        client_name: 'Harbor Notes',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...extra,
      }),
      headers: { 'content-type': 'application/json', ...o.headers },
    });
  }
}

export interface Scene {
  readonly p: Panel;
  readonly clients: FakeClients;
  readonly workspace: WorkspaceRecord;
  readonly userId: string;
  /** Signed in as Ada, who holds a grant on the workspace. */
  readonly ada: Client;
}

export async function scene(
  o: {
    config?: Partial<AppConfig>;
    deps?: Partial<AppDeps>;
    handler?: Handler;
    env?: Record<string, string>;
    signedIn?: boolean;
  } = {},
): Promise<Scene> {
  const clients = new FakeClients();
  clients.set(CLIENT_ID);
  const p = await panelApp({
    config: { testMode: true, oauth: OAUTH, ...o.config },
    deps: {
      clientMetadataFetch: clients.fetch,
      clientAddress: (req) => req.headers.get('x-test-ip') ?? IP,
      ...o.deps,
    },
    ...(o.env === undefined ? {} : { env: o.env }),
    ...(o.handler === undefined ? {} : { handler: o.handler }),
  });
  const workspace = await p.addWorkspace(SLUG);
  const user = await p.user(ADA.email, 'member', ADA.name);
  await p.addGrant(workspace.id, user.id);
  const ada = p.client();
  if (o.signedIn !== false) await ada.signIn('oidc', ADA);
  return { p, clients, workspace, userId: user.id, ada };
}

export interface AuthorizeOptions {
  readonly clientId?: string;
  readonly redirectUri?: string;
  /** Overrides by parameter name; `null` leaves it out. */
  readonly params?: Readonly<Record<string, string | null>>;
}

export function authorizePath(challenge: string, o: AuthorizeOptions = {}): string {
  const q = new URLSearchParams();
  const all: Record<string, string | null> = {
    response_type: 'code',
    client_id: o.clientId ?? CLIENT_ID,
    redirect_uri: o.redirectUri ?? REDIRECT,
    state: 'st-123',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...o.params,
  };
  for (const [k, v] of Object.entries(all)) if (v !== null) q.set(k, v);
  return `/oauth/authorize?${q}`;
}

export const field = (html: string, name: string): string =>
  (new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '').replace(/&amp;/g, '&');

/** The answer to the form is a page that goes on by itself: `location` is where to. */
export function wayBack(step: Step): Step {
  const to = /<meta http-equiv="refresh" content="0;url=([^"]*)"/.exec(step.text)?.[1];
  return to === undefined ? step : { ...step, location: to.replace(/&amp;/g, '&') };
}

export interface ConsentPage {
  readonly page: Step;
  readonly verifier: string;
  /** Posts the decision of this page. */
  decide(decision?: string, extra?: Record<string, string>): Promise<Step>;
}

export async function consent(b: Client, o: AuthorizeOptions = {}): Promise<ConsentPage> {
  const { verifier, challenge } = await pkce();
  const page = await b.get(authorizePath(challenge, o));
  const csrf = field(page.text, '_csrf');
  const request = field(page.text, 'request');
  return {
    page,
    verifier,
    decide: async (decision = 'approve', extra = {}) =>
      wayBack(await b.submit('/oauth/authorize', { request, decision, ...extra }, { csrf })),
  };
}

export const params = (location: string | null): URLSearchParams =>
  new URL(location ?? 'x://none').searchParams;

export interface Granted {
  readonly code: string;
  readonly verifier: string;
}

export async function grant(
  b: Client,
  o: AuthorizeOptions & { extra?: Record<string, string> } = {},
): Promise<Granted> {
  const c = await consent(b, o);
  if (c.page.status !== 200) throw new Error(`consent page answered ${c.page.status}`);
  const post = await c.decide('approve', o.extra);
  if (post.location === null) throw new Error(`consent answered ${post.status}`);
  return { code: params(post.location).get('code') ?? '', verifier: c.verifier };
}

export interface TokenReply {
  readonly status: number;
  // biome-ignore lint/suspicious/noExplicitAny: the JSON of the answer, read by the tests
  readonly json: any;
  readonly res: Response;
}

export async function post(
  p: Panel,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<TokenReply> {
  const res = await p.app.request(`${PUBLIC_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  const text = await res.text();
  return { status: res.status, json: text.startsWith('{') ? JSON.parse(text) : {}, res };
}

export const exchange = (
  p: Panel,
  g: Granted,
  extra: Record<string, string> = {},
  headers: Record<string, string> = {},
) =>
  post(
    p,
    '/oauth/token',
    {
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: g.code,
      redirect_uri: REDIRECT,
      code_verifier: g.verifier,
      ...extra,
    },
    headers,
  );

export const refresh = (
  p: Panel,
  token: string,
  extra: Record<string, string> = {},
  headers: Record<string, string> = {},
) =>
  post(
    p,
    '/oauth/token',
    { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: token, ...extra },
    headers,
  );

export const revoke = (p: Panel, token: string, clientId = CLIENT_ID) =>
  post(p, '/oauth/revoke', { client_id: clientId, token });

/** A full connection: consent and code exchange. */
export async function connectApp(s: Scene): Promise<{ access: string; refresh: string }> {
  const got = await exchange(s.p, await grant(s.ada));
  if (got.status !== 200) throw new Error(`token answered ${got.status}`);
  return { access: got.json.access_token, refresh: got.json.refresh_token };
}

export const actions = async (p: Panel): Promise<string[]> =>
  (await p.storage.audit.list({ limit: 100 })).items.map(
    (r) => `${r.action}:${r.outcome}${r.errorCode === undefined ? '' : `:${r.errorCode}`}`,
  );
