// SPDX-License-Identifier: Apache-2.0
// A store on Adobe Commerce as a Cloud Service, as Adobe's documentation describes it (ADR-0022, docs/RESEARCH.md). Nobody
// has seen a real one: when P8-06 does, this file is what to correct. It answers what `inner` has for the same endpoint of
// a self-managed store, and refuses what the documentation does not have.
import {
  type Connection,
  type Credential,
  type FetchLike,
  IMS_SCOPES,
  IMS_TOKEN_URL,
  Secret,
  StoreSession,
} from '../../src/index.ts';
import { type FakeReply, type FakeRequest, type Handler, storeFetch } from './fake-store.ts';

export const SAAS_URL = 'https://na1-sandbox.api.commerce.adobe.com/AbCdEf123456';
export const CLIENT: Readonly<Record<'clientId' | 'secret' | 'orgId', string>> = {
  clientId: 'fake-client-id-0001',
  secret: 'fake-client-secret',
  orgId: 'FAKEORG0001@AdobeOrg',
};
export const SERVER: Credential = {
  kind: 'ims',
  clientId: CLIENT.clientId,
  orgId: CLIENT.orgId,
  clientSecret: new Secret(CLIENT.secret),
};

/** The OAuth Web App with which people sign in. */
export const APP: Readonly<Record<'clientId' | 'secret' | 'orgId', string>> = {
  clientId: 'fake-web-app-0001',
  secret: 'fake-web-app-secret',
  orgId: CLIENT.orgId,
};

export interface FakeSaas {
  /** Codes of people who come back from Adobe: each is good once. */
  readonly codes: Set<string>;
  readonly session: StoreSession;
  /** Requests to the store only. */
  readonly requests: FakeRequest[];
  /** What was sent to Adobe's sign-in. */
  readonly signIns: Array<{
    readonly url: string;
    readonly form: URLSearchParams;
    readonly headers: Headers;
  }>;
  readonly fetch: FetchLike;
  /** Ends every token given so far, before its time. */
  end(): void;
}

export interface SaasOptions {
  readonly over?: Partial<Connection>;
  /** The answer of the sign-in, instead of a token. */
  readonly ims?: () => Response;
  readonly expiresIn?: number;
  readonly session?: Partial<ConstructorParameters<typeof StoreSession>[0]>;
  /** Tokens the store takes besides those it hears about from the sign-in. */
  readonly tokens?: readonly string[];
}

/** Paths that a self-managed store has and the Cloud Service does not. */
const NOT_THERE = /^\/V1\/cms|^\/schema$|^\/magento_version$/;

export function fakeSaas(inner: Handler, options: SaasOptions = {}): FakeSaas {
  const requests: FakeRequest[] = [];
  const signIns: FakeSaas['signIns'] = [];
  const live = new Set<string>(options.tokens ?? []);
  const codes = new Set<string>();
  let given = 0;

  const store: Handler = (r): FakeReply | undefined => {
    const base = new URL(SAAS_URL).pathname;
    if (!r.path.startsWith(`${base}/V1/`)) return [404, { message: 'no such address' }];
    const path = r.path.slice(base.length);
    if (![CLIENT.clientId, APP.clientId].includes(r.headers.get('x-api-key') ?? ''))
      return [403, { message: 'Api Key is invalid' }];
    if (r.headers.get('x-gw-ims-org-id') !== CLIENT.orgId) return [403, { message: 'wrong organization' }];
    const token = /^Bearer (.+)$/.exec(r.headers.get('authorization') ?? '')?.[1];
    if (token === undefined || !live.has(token)) return [401, { message: 'Oauth token is not valid' }];
    if (NOT_THERE.test(path)) return [404, { message: 'Request does not match any route.' }];
    const view = r.headers.get('store');
    return inner({ ...r, path: `/rest${view === null ? '' : `/${view}`}${path}` });
  };

  const toStore = storeFetch(store, requests);
  const fetch: FetchLike = async (url, init) => {
    if (url === IMS_TOKEN_URL) {
      signIns.push({ url, form: new URLSearchParams(String(init.body)), headers: new Headers(init.headers) });
      const form = signIns.at(-1)?.form;
      if (options.ims !== undefined) return options.ims();
      const basic = `Basic ${btoa(`${APP.clientId}:${APP.secret}`)}`;
      const person =
        form?.get('grant_type') === 'authorization_code' &&
        signIns.at(-1)?.headers.get('authorization') === basic &&
        codes.delete(form.get('code') ?? '');
      const ok =
        person ||
        (form?.get('client_id') === CLIENT.clientId &&
          form.get('client_secret') === CLIENT.secret &&
          form.get('scope') === IMS_SCOPES);
      if (!ok) return Response.json({ error: 'invalid_client' }, { status: 400 });
      const token = `fake-ims-token-${++given}-${'x'.repeat(2_000)}`;
      live.add(token);
      return Response.json({
        access_token: token,
        token_type: 'bearer',
        expires_in: options.expiresIn ?? 86_399,
      });
    }
    return toStore(url, init);
  };
  const session = new StoreSession({
    connection: {
      name: 'fake',
      url: SAAS_URL,
      platform: 'saas',
      customerData: false,
      credential: SERVER,
      ...options.over,
    },
    fetch,
    loginHint: 'Sign in again.',
    ...options.session,
  });
  return { session, requests, signIns, codes, fetch, end: () => live.clear() };
}
