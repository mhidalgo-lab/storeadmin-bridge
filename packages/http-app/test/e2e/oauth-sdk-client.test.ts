// SPDX-License-Identifier: Apache-2.0
// End to end (ADR-0020): the client of the MCP TypeScript SDK connects to a workspace through the real app, the consent
// page and the fake identity provider. The SDK does discovery, registration, PKCE, exchange, refresh and the retry on a
// 401; this file only plays the person and the clock.
import {
  auth,
  Client,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { actions, CLIENT_ID, field, RESOURCE, type Scene, scene } from '../oauth-harness.ts';

const LOOPBACK = 'http://127.0.0.1:8765/callback';
const HOUR = 3_600_000;

class MemoryProvider implements OAuthClientProvider {
  info: StoredOAuthClientInformation | undefined;
  stored: StoredOAuthTokens | undefined;
  verifier = '';
  authorizationUrl: URL | undefined;
  readonly redirectUrl = LOOPBACK;
  readonly clientMetadata: OAuthClientMetadata;
  clientMetadataUrl?: string;

  constructor(metadataUrl?: string, method = 'none') {
    if (metadataUrl !== undefined) this.clientMetadataUrl = metadataUrl;
    this.clientMetadata = {
      client_name: 'Harbor Notes',
      redirect_uris: [LOOPBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: method,
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: StoredOAuthClientInformation) {
    this.info = i;
  }
  tokens() {
    return this.stored;
  }
  saveTokens(t: StoredOAuthTokens) {
    this.stored = t;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  state() {
    return 'sdk-state';
  }
  invalidateCredentials(scope: string) {
    if (scope === 'all' || scope === 'tokens') this.stored = undefined;
    if (scope === 'all' || scope === 'client') this.info = undefined;
  }
}

async function start(selfRegistration = false) {
  const s = await scene();
  s.clients.set(CLIENT_ID, { redirect_uris: [LOOPBACK] });
  if (selfRegistration) await s.p.storage.settings.set('oauth.self-registration', 'on');
  const log: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const grant = new URLSearchParams(req.method === 'POST' ? await req.clone().text() : '').get(
      'grant_type',
    );
    const res = await s.p.app.request(req);
    log.push(`${req.method} ${new URL(req.url).pathname} ${res.status}${grant ? ` ${grant}` : ''}`);
    return res;
  };
  return { s, fetch, log };
}

type Fetch = Awaited<ReturnType<typeof start>>['fetch'];

const transportFor = (authProvider: OAuthClientProvider, fetch: Fetch) => ({
  transport: new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider, fetch }),
  client: new Client({ name: 'sdk-e2e', version: '0.0.0' }),
});

/** The person opens the address the SDK produced, approves and is sent back. */
async function approve(s: Scene, url: URL): Promise<URLSearchParams> {
  const page = await s.ada.get(`${url.pathname}${url.search}`);
  expect(page.status).toBe(200);
  const done = await s.ada.submit(
    '/oauth/authorize',
    { request: field(page.text, 'request'), decision: 'approve' },
    { csrf: field(page.text, '_csrf') },
  );
  expect(done.status).toBe(303);
  return new URL(done.location ?? '').searchParams;
}

async function connect(s: Scene, provider: MemoryProvider, fetch: Fetch): Promise<Client> {
  const first = transportFor(provider, fetch);
  await expect(first.client.connect(first.transport)).rejects.toBeInstanceOf(UnauthorizedError);
  if (provider.authorizationUrl === undefined) throw new Error('no authorization was asked for');
  await first.transport.finishAuth(await approve(s, provider.authorizationUrl));
  const second = transportFor(provider, fetch);
  await second.client.connect(second.transport);
  return second.client;
}

const works = async (client: Client): Promise<boolean> =>
  (await client.callTool({ name: 'search_orders', arguments: {} })).isError !== true;

describe.each([
  ['a client metadata document', false, () => new MemoryProvider(CLIENT_ID)],
  ['self-registration, public', true, () => new MemoryProvider()],
  ['self-registration, with a secret', true, () => new MemoryProvider(undefined, 'client_secret_basic')],
] as const)('the SDK client with %s', (_name, selfRegistration, provide) => {
  it('discovers, connects, calls a tool, refreshes and is revoked', async () => {
    const { s, fetch, log } = await start(selfRegistration);
    const provider = provide();
    const client = await connect(s, provider, fetch);
    expect(log).toContain('GET /.well-known/oauth-protected-resource/w/harbor/mcp 200');
    expect(log).toContain('GET /.well-known/oauth-authorization-server 200');
    expect(log.includes('POST /oauth/register 201')).toBe(selfRegistration);
    expect(log).toContain('POST /oauth/token 200 authorization_code');
    expect(provider.stored?.access_token).toMatch(/^sabo_/);
    expect(await works(client)).toBe(true);

    const before = provider.stored?.access_token;
    s.p.advance(HOUR + 1_000);
    expect(await works(client)).toBe(true);
    expect(log).toContain('POST /oauth/token 200 refresh_token');
    expect(provider.stored?.access_token).not.toBe(before);

    const revoked = await fetch(`${new URL(RESOURCE).origin}/oauth/revoke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(provider.info?.client_secret === undefined
          ? {}
          : { authorization: `Basic ${btoa(`${provider.info.client_id}:${provider.info.client_secret}`)}` }),
      },
      body: new URLSearchParams({
        token: provider.stored?.refresh_token ?? '',
        ...(provider.info?.client_secret === undefined ? { client_id: provider.info?.client_id ?? '' } : {}),
      }).toString(),
    });
    expect(revoked.status).toBe(200);
    await expect(works(client)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('gets one pair for two refreshes at once, and a late reuse ends the connection', async () => {
    const { s, fetch } = await start(selfRegistration);
    const provider = provide();
    await connect(s, provider, fetch);
    const old = provider.stored as StoredOAuthTokens;
    const copy = () => {
      const twin = provide();
      twin.info = provider.info;
      twin.stored = { ...old };
      return twin;
    };
    const twin = copy();
    const options = { serverUrl: RESOURCE, fetchFn: fetch };
    expect(await Promise.all([auth(provider, options), auth(twin, options)])).toEqual([
      'AUTHORIZED',
      'AUTHORIZED',
    ]);
    expect(provider.stored?.access_token).toBe(twin.stored?.access_token);
    expect(provider.stored?.refresh_token).toBe(twin.stored?.refresh_token);
    expect(provider.stored?.refresh_token).not.toBe(old.refresh_token);

    s.p.advance(31_000);
    expect(await auth(copy(), options)).toBe('REDIRECT');
    const live = transportFor(provider, fetch);
    await expect(live.client.connect(live.transport)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(await actions(s.p)).toContain('oauth.replay:refused:refresh_reuse');
  });
});

describe('the SDK client while self-registration is off', () => {
  it('cannot register without a document', async () => {
    const { s, fetch } = await start(false);
    const provider = new MemoryProvider();
    const c = transportFor(provider, fetch);
    await expect(c.client.connect(c.transport)).rejects.toThrow();
    expect(provider.authorizationUrl).toBeUndefined();
    expect((await s.p.storage.oauth.clients.list({}, s.p.deps.clock.now())).items).toEqual([]);
  });
});
