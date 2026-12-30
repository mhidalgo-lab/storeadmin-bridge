// SPDX-License-Identifier: Apache-2.0
// The panel under test: the app of `testApp` with the four providers of the fake identity provider, and a `Client` with a
// cookie jar that never follows a redirect by itself, so that each step can be asserted. No network.
import { csrfTokenFor, issueSession } from '@storeadmin-bridge/auth';
import type { IdentityProviderId, UserRecord, UserRole } from '@storeadmin-bridge/storage';
import {
  FAKE_AUD,
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_ISSUER,
  FAKE_TEAM,
  FakeIdp,
  type FakePerson,
} from '../../auth/test/harness/fake-idp.ts';
import type { Screens } from '../src/panel/frame.ts';
import { PUBLIC_URL, type TestApp, type TestOptions, testApp } from './helpers.ts';

export { FAKE_AUD, FAKE_CLIENT_SECRET, FAKE_ISSUER, FAKE_TEAM, type FakePerson, PUBLIC_URL };

export const ALL_PROVIDERS: Readonly<Record<string, string>> = {
  SAB_GOOGLE_CLIENT_ID: FAKE_CLIENT_ID,
  SAB_GOOGLE_CLIENT_SECRET: FAKE_CLIENT_SECRET,
  SAB_GITHUB_CLIENT_ID: FAKE_CLIENT_ID,
  SAB_GITHUB_CLIENT_SECRET: FAKE_CLIENT_SECRET,
  SAB_OIDC_ISSUER: FAKE_ISSUER,
  SAB_OIDC_CLIENT_ID: FAKE_CLIENT_ID,
  SAB_OIDC_CLIENT_SECRET: FAKE_CLIENT_SECRET,
  SAB_OIDC_LABEL: 'Harbor Lane SSO',
  SAB_CF_ACCESS_TEAM: FAKE_TEAM,
  SAB_CF_ACCESS_AUD: FAKE_AUD,
};

export const ADA: FakePerson = { sub: 'sub-ada', email: 'ada@example.com', name: 'Ada Harbor' };
export const BEN: FakePerson = { sub: 'sub-ben', email: 'ben@example.com', name: 'Ben Quay' };

export type RedirectProvider = 'google' | 'github' | 'oidc';

export interface Step {
  readonly res: Response;
  readonly status: number;
  readonly location: string | null;
  readonly text: string;
  /** The `Set-Cookie` lines by cookie name. */
  readonly cookies: ReadonlyMap<string, string>;
}

export interface SubmitOptions {
  /** `null`: none. Default: the token of the last page this client loaded. */
  readonly csrf?: string | null;
  readonly referer?: string;
  readonly multipart?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

export type Fields = Readonly<Record<string, string | readonly string[]>>;

export interface PanelOptions extends Omit<TestOptions, 'identity'> {
  /** Replaces the sign-in variables; default all four providers. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface Panel extends TestApp {
  readonly idp: FakeIdp;
  /** The origin the clients use. */
  readonly base: string;
  client(): Client;
  user(email: string, role?: UserRole, name?: string): Promise<UserRecord>;
  /** A person (a new one for a role) signed in through OpenID Connect. */
  signIn(who: UserRole | UserRecord): Promise<Client & { readonly user: UserRecord }>;
  /** A signed-in client without the round trip to a provider. */
  session(
    who: UserRole | UserRecord,
    options?: { provider?: IdentityProviderId; authenticatedAt?: number },
  ): Promise<Client & { readonly user: UserRecord }>;
  /** Every answer, log line and audit row, to search for what must not be there. */
  seen(): Promise<string>;
}

export async function panelApp(options: PanelOptions = {}): Promise<Panel> {
  const { env = ALL_PROVIDERS, deps, ...rest } = options;
  let t: TestApp | undefined;
  const idp = new FakeIdp({ now: () => t?.deps.clock.now() ?? Date.now() });
  t = await testApp({
    frozen: true,
    ...rest,
    identity: env,
    deps: { identityFetch: idp.fetch, ...deps },
  });
  const app = t;
  const answers: string[] = [];
  let people = 0;
  const now = () => app.deps.clock.now();

  const make = async (who: UserRole | UserRecord): Promise<UserRecord> => {
    if (typeof who !== 'string') return who;
    people += 1;
    return p.user(`${who}${people}@example.com`, who, `Person ${people}`);
  };
  const signedIn = (client: Client, user: UserRecord) => Object.assign(client, { user });

  const p: Panel = Object.assign(app, {
    idp,
    base: new URL(app.deps.config.publicUrl).origin,
    client: () => new Client(p, answers),
    user: (email: string, role: UserRole = 'member', name = 'Someone') =>
      app.storage.users.create({ name, email, role }, now()),
    async signIn(who: UserRole | UserRecord) {
      const user = await make(who);
      const client = p.client();
      const res = await client.signIn('oidc', { sub: `sub-${user.id}`, email: user.email, name: user.name });
      if (client.session === undefined) throw new Error(`sign-in answered ${res.status} ${res.location}`);
      return signedIn(client, user);
    },
    async session(
      who: UserRole | UserRecord,
      o: { provider?: IdentityProviderId; authenticatedAt?: number } = {},
    ) {
      const user = await make(who);
      const provider = o.provider ?? 'oidc';
      const identity =
        (await app.storage.identities.byUser(user.id)) ??
        (await app.storage.identities.bind(
          { userId: user.id, provider, subject: `sub-${user.id}`, email: user.email },
          now(),
        ));
      const issued = await issueSession(app.storage, {
        user,
        identity,
        authenticatedAt: o.authenticatedAt ?? now(),
        now: now(),
        limits: {
          idleMs: app.deps.config.identity?.sessionIdleMs ?? 0,
          maxMs: app.deps.config.identity?.sessionMaxMs ?? 0,
        },
        random: app.deps.random,
      });
      if (issued === undefined) throw new Error('no session for this person');
      const client = p.client();
      client.jar.set(client.sessionCookie, issued.cookieValue);
      client.token = await csrfTokenFor(issued.cookieValue.split('.')[1] ?? '');
      return signedIn(client, user);
    },
    async seen() {
      const rows = (await app.storage.audit.list({ limit: 100 })).items;
      return [...answers, ...app.logs, JSON.stringify(rows)].join('\n');
    },
  });
  return p;
}

const TOKEN_RE = /name="_csrf" value="([^"]+)"/;

/** A browser: a cookie jar, same-origin POSTs, no automatic redirects. */
export class Client {
  readonly jar = new Map<string, string>();
  /** The CSRF token of the last page that carried one. */
  token: string | undefined;
  readonly p: Panel;
  readonly #answers: string[];

  constructor(p: Panel, answers: string[]) {
    this.p = p;
    this.#answers = answers;
  }

  get #secure(): boolean {
    return this.p.base.startsWith('https:');
  }
  get sessionCookie(): string {
    return this.#secure ? '__Host-sab_session' : 'sab_session';
  }
  get stateCookie(): string {
    return this.#secure ? '__Host-sab_signin' : 'sab_signin';
  }
  get intentCookie(): string {
    return this.#secure ? '__Host-sab_intent' : 'sab_intent';
  }
  /** The session cookie, or undefined. */
  get session(): string | undefined {
    return this.jar.get(this.sessionCookie);
  }

  /** `origin: ''` sends none. */
  async fetch(path: string, init: RequestInit = {}): Promise<Step> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0 && !headers.has('cookie'))
      headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const method = init.method ?? 'GET';
    if (method !== 'GET' && !headers.has('origin')) headers.set('origin', this.p.base);
    if (headers.get('origin') === '') headers.delete('origin');
    const res = await this.p.app.request(`${this.p.base}${path}`, { ...init, method, headers });
    const cookies = new Map<string, string>();
    for (const line of res.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      cookies.set(name, line);
      if (value === '' || attributes.some((a) => a.trim().toLowerCase() === 'max-age=0'))
        this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    this.#answers.push(
      text,
      [...res.headers]
        .filter(([k]) => k !== 'set-cookie')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n'),
    );
    this.token = TOKEN_RE.exec(text)?.[1] ?? this.token;
    return { res, status: res.status, location: res.headers.get('location'), text, cookies };
  }

  get(path: string, headers: Record<string, string> = {}): Promise<Step> {
    return this.fetch(path, { headers });
  }

  /** The CSRF token of a page, loaded now. */
  async csrf(path = '/account'): Promise<string> {
    const found = TOKEN_RE.exec((await this.get(path)).text)?.[1];
    if (found === undefined) throw new Error(`no form on ${path}`);
    return found;
  }

  /** Posts a form, with the CSRF token of the last page loaded (or of `/account`). */
  async submit(path: string, fields: Fields = {}, options: SubmitOptions = {}): Promise<Step> {
    const token =
      options.csrf === undefined ? (this.token ?? (await this.csrf())) : (options.csrf ?? undefined);
    const all: Fields = { ...(token === undefined ? {} : { _csrf: token }), ...fields };
    const pairs = Object.entries(all).flatMap(([k, v]) =>
      (typeof v === 'string' ? [v] : v).map((x): [string, string] => [k, x]),
    );
    let body: BodyInit;
    const headers: Record<string, string> = {
      ...(options.referer === undefined ? {} : { referer: options.referer }),
      ...options.headers,
    };
    if (options.multipart === true) {
      const form = new FormData();
      for (const [k, v] of pairs) form.append(k, v);
      body = form;
    } else {
      body = new URLSearchParams(pairs).toString();
      headers['content-type'] ??= 'application/x-www-form-urlencoded';
    }
    return this.fetch(path, { method: 'POST', body, headers });
  }

  /** Simulates advance of time for this client's server. */
  advance(ms: number): void {
    this.p.advance(ms);
  }

  start(provider: string, o: { returnTo?: string; reauth?: boolean } = {}): Promise<Step> {
    const q = new URLSearchParams();
    if (o.reauth === true) q.set('reauth', '1');
    if (o.returnTo !== undefined) q.set('return', o.returnTo);
    const s = q.toString();
    return this.get(`/auth/start/${provider}${s === '' ? '' : `?${s}`}`);
  }

  /** The provider's side, then the callback request. */
  async callback(provider: string, start: Step, person: FakePerson = ADA): Promise<Step> {
    if (start.status !== 303 || start.location === null) throw new Error(`start answered ${start.status}`);
    const back = new URL(await this.p.idp.authorize(start.location, person));
    return this.get(`/auth/callback/${provider}${back.search}`);
  }

  async signIn(
    provider: RedirectProvider,
    person: FakePerson = ADA,
    o: { returnTo?: string; reauth?: boolean } = {},
  ): Promise<Step> {
    return this.callback(provider, await this.start(provider, o), person);
  }

  /** Through Cloudflare Access, which puts its assertion on the request. */
  async access(person: FakePerson = ADA, query = '', headers: Record<string, string> = {}): Promise<Step> {
    return this.get(`/auth/start/cf-access${query}`, {
      'cf-access-jwt-assertion': await this.p.idp.accessAssertion(person),
      ...headers,
    });
  }
}

export type Mount = (on: Screens) => void;

/** Pages and forms that exist only in tests, mounted through the frame like any screen. */
export function probeScreens(on: Screens, ran: string[]): void {
  const form = (csrf: string) => `<input type="hidden" name="_csrf" value="${csrf}">`;
  for (const area of ['account', 'admin']) {
    on.page(`/${area}/probe`, async (v) => `<p>${v.viewer.role}</p>${form(v.viewer.csrf)}`);
    on.form(`/${area}/probe`, async (f) => {
      ran.push(`${area}:${f.viewer.role}`);
      return new Response(`did it ${f.text('note') ?? ''} ${f.list('pick').join(',')}`);
    });
  }
  on.page('/admin/probe/users', async (v) => {
    await v.run('GET', '/users');
    return 'users';
  });
  on.page('/account/probe/users', async (v) => {
    await v.run('GET', '/users');
    return 'users';
  });
  on.page('/account/probe/boom', async () => {
    throw new Error('secret-text-of-a-failure');
  });
  on.page('/account/probe/slow', () => new Promise<never>(() => undefined));
  on.form('/admin/probe/end-all', async (f) => {
    const out = await f.run<{ ended: number }>('POST', '/sessions/end-all');
    ran.push('end-all');
    return new Response(`ended ${out.ended}`);
  });
  on.form('/account/probe/login', async (f) => {
    await f.run('PUT', '/own/workspaces/:id/login', { params: { id: 'wsp_none' }, body: {} });
    return new Response('saved');
  });
}
