// SPDX-License-Identifier: Apache-2.0
// Sign-in, recent sign-in and sign-out (ADR-0019). Every refused sign-in ends on the same page: a browser never learns
// whether an identity is unknown, disabled or not invited. It counts as a failure of its address, as a wrong token does.
import { type ProviderButton, type SignInNotice, signInPage } from '@storeadmin-bridge/admin-ui';
import {
  createIdentityRuntime,
  csrfMatches,
  type IdentityConfig,
  type IdentityProvider,
  isIdentityError,
  isRecentAuth,
  issueSession,
  meetsAssurance,
  openSigninState,
  reauthFailure,
  resolveSignIn,
  sealSigninState,
  sessionAuthTime,
  signinCookieNameFor,
  type VerifiedIdentity,
} from '@storeadmin-bridge/auth';
import { newRequestId } from '@storeadmin-bridge/core';
import { appendAudit } from '../audit.ts';
import { type Kit, type PanelApp, type PanelContext, readForm, type Viewer } from './frame.ts';
import {
  base64Url,
  clearCookie,
  html,
  readCookie,
  redirect,
  safeReturn,
  setCookie,
  sha256Url,
} from './http.ts';

/** Successful ones too: each writes a session and a row of the log. */
const SIGN_INS = 20;
const SIGN_INS_WINDOW_MS = 10 * 60_000;
const STATE_SECONDS = 600;
const INTENT_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_CODE = 2_048;
const NOTICES: readonly SignInNotice[] = ['refused', 'signed-out', 'expired', 'all-ended', 'try-again'];

/** Another site cannot start a sign-in. Browsers send the header; one that does not is old and let through. */
const ownNavigation = (site: string | null): boolean =>
  site === null || site === 'same-origin' || site === 'none';

/** One request to these routes. */
interface Visit {
  readonly c: PanelContext;
  readonly now: number;
  readonly requestId: string;
  readonly address: string | undefined;
  readonly query: URLSearchParams;
  readonly returnTo: string;
}

const withReturn = (path: string, returnTo: string, more: Readonly<Record<string, string>> = {}): string => {
  const q = new URLSearchParams(more);
  if (returnTo !== '/account') q.set('return', returnTo);
  return q.size === 0 ? path : `${path}?${q}`;
};

export function authRoutes(app: PanelApp, kit: Kit, config: IdentityConfig): void {
  const { deps, services, secure, origin } = kit;
  const { storage, logger, clock, random } = deps;
  const { providers } = createIdentityRuntime(config, {
    fetch: deps.identityFetch,
    clock,
    testMode: deps.config.testMode,
    ...(deps.resolvesToPrivate === undefined ? {} : { resolvesToPrivate: deps.resolvesToPrivate }),
  });
  const stateCookie = signinCookieNameFor(secure);
  const intentCookie = secure ? '__Host-sab_intent' : 'sab_intent';
  const requireProof = config.requireProvenReauth;
  const callback = (p: IdentityProvider): string => `${origin}/auth/callback/${p.id}`;
  const token = (): string => base64Url(random.bytes(32));
  const unknownProvider = (): Response =>
    kit.problem(404, 'Not found', 'There is no such way to sign in on this server.');

  const route = (method: 'GET' | 'POST', path: string, handle: (v: Visit) => Promise<Response>): void => {
    app.on(method, path, async (c) => {
      const requestId = newRequestId(random);
      const query = new URL(c.req.url).searchParams;
      try {
        return await handle({
          c,
          now: clock.now(),
          requestId,
          address: deps.clientAddress?.(c.req.raw, c.env),
          query,
          returnTo: safeReturn(query.get('return')),
        });
      } catch (error) {
        logger.error('panel sign-in failed', {
          requestId,
          error: error instanceof Error ? error.name : 'unknown',
        });
        return kit.problem(
          500,
          'Something went wrong',
          `The server could not complete the request. Reference: ${requestId}.`,
        );
      }
    });
  };

  /** Asked before anything is spent on an address that failed too often. */
  const blocked = async (v: Visit): Promise<Response | undefined> => {
    const res = await services.failures.blocked(v.address);
    if (res === undefined) return undefined;
    const page = kit.problem(429, 'Too many attempts', 'Too many failed attempts. Try again in a minute.');
    page.headers.set('retry-after', res.headers.get('retry-after') ?? '60');
    return page;
  };

  const refuse = async (v: Visit, provider: string, reason: string, cookies: string[]): Promise<Response> => {
    logger.info('sign-in refused', { requestId: v.requestId, provider, reason });
    if (await services.failures.failed(v.address))
      await appendAudit(storage, logger, {
        at: v.now,
        kind: 'auth',
        action: 'signin.refused',
        outcome: 'refused',
        errorCode: 'SAB_UNAUTHENTICATED',
        requestId: v.requestId,
      });
    return redirect('/auth/sign-in?notice=refused', cookies);
  };

  /** The way back from Access comes from its own domain: a value in the link and in a cookie shows it began here. */
  const signIn = (v: Visit, o: { reauth?: boolean; notice?: SignInNotice; accessLogoutHref?: string }) => {
    const held = readCookie(v.c.req.raw, intentCookie);
    const intent = held !== undefined && INTENT_RE.test(held) ? held : token();
    const buttons = providers.map(
      (p): ProviderButton => ({
        id: p.id,
        label: p.label,
        href: withReturn(`/auth/start/${p.id}`, v.returnTo, {
          ...(o.reauth ? { reauth: '1' } : {}),
          ...(p.kind === 'header' ? { intent } : {}),
        }),
      }),
    );
    return html(
      signInPage({
        providers: buttons,
        ...(o.notice === undefined ? {} : { notice: o.notice }),
        ...(o.accessLogoutHref === undefined ? {} : { accessLogoutHref: o.accessLogoutHref }),
      }),
      200,
      providers.some((p) => p.kind === 'header')
        ? [setCookie(intentCookie, intent, secure, STATE_SECONDS)]
        : [],
    );
  };

  const viewer = async (v: Visit): Promise<Viewer | undefined> => {
    const live = await kit.session(v.c.req.raw);
    return live.ok ? { name: live.user.name, role: live.user.role, csrf: live.csrf } : undefined;
  };

  /** Signing in again would not help: says what does. */
  const unproven = (who: Viewer | undefined): Response =>
    kit.problem(
      403,
      'Your provider does not say when you signed in',
      'This change needs a recent sign-in, and the provider did not state one. Use another provider, the command line or the admin API, or ask the operator of this server: its log says more.',
      who,
    );

  /** From a verified identity to a session. */
  async function enter(
    v: Visit,
    who: VerifiedIdentity,
    returnTo: string,
    reauth: boolean,
    cookies: string[],
  ) {
    // First: a sign-in that is too weak binds nobody.
    if (!meetsAssurance(who, config)) return refuse(v, who.provider, 'assurance', cookies);
    if (reauth) {
      const failure = reauthFailure(who, requireProof, v.now);
      if (failure !== undefined) {
        logger.info('recent sign-in refused', {
          requestId: v.requestId,
          provider: who.provider,
          reason: failure,
        });
        const res =
          failure === 'stale'
            ? redirect(withReturn('/auth/reauth', returnTo, { stale: '1' }))
            : unproven(await viewer(v));
        for (const c of cookies) res.headers.append('set-cookie', c);
        return res;
      }
    }
    const { allowDomains } = config;
    const { now, requestId } = v;
    const outcome = await resolveSignIn(storage, who, { allowDomains }, { now, requestId });
    if (outcome.kind === 'refused') return refuse(v, who.provider, outcome.reason, cookies);
    const { user, identity } = outcome;
    const hit = await storage.limits.hit(`si:${user.id}`, SIGN_INS, SIGN_INS_WINDOW_MS, now);
    if (!hit.allowed) return refuse(v, who.provider, 'throttled', cookies);
    const issued = await issueSession(storage, {
      user,
      identity,
      authenticatedAt: sessionAuthTime(who, requireProof, now),
      now,
      limits: kit.limits,
      random,
      audit: { at: now, kind: 'auth', action: 'signin.ok', outcome: 'ok', userId: user.id, requestId },
    });
    if (issued === undefined) return refuse(v, who.provider, 'no-session', cookies);
    // Neither may stop somebody who is signed in.
    await storage.identities.touchSignIn(identity.id, now, who.email).catch(() => undefined);
    const old = await kit.session(v.c.req.raw).catch(() => undefined);
    if (old?.ok) await storage.sessions.delete(old.session.id, old.user.id).catch(() => undefined);
    const cookie = setCookie(kit.sessionCookie, issued.cookieValue, secure, kit.limits.maxMs / 1000);
    return redirect(returnTo, [...cookies, cookie]);
  }

  app.get('/', () => redirect('/account'));

  route('GET', '/auth/sign-in', async (v) => {
    if ((await kit.session(v.c.req.raw)).ok) return redirect(v.returnTo);
    const notice = NOTICES.find((n) => n === v.query.get('notice'));
    return signIn(v, notice === undefined ? {} : { notice });
  });

  route('GET', '/auth/reauth', async (v) => {
    const live = await kit.session(v.c.req.raw);
    if (!live.ok) return redirect(withReturn('/auth/sign-in', v.returnTo));
    const { provider, authenticatedAt } = live.session;
    if (isRecentAuth(authenticatedAt, v.now)) return redirect(v.returnTo);
    if (requireProof && provider === 'github') return unproven(await viewer(v));
    const stale = v.query.get('stale') === '1';
    const access = provider === 'cf-access';
    // Access asks for nothing while its own session lasts, so the way to a new login is to leave it first. Without a
    // login time that would change nothing.
    const leave = access && (stale || authenticatedAt > 0);
    const back = `${origin}${withReturn('/auth/reauth', v.returnTo)}`;
    return signIn(v, {
      reauth: true,
      notice:
        v.query.get('expired') === '1'
          ? 'try-again'
          : stale
            ? access
              ? 'reauth-stale'
              : 'reauth-old'
            : 'reauth',
      ...(leave ? { accessLogoutHref: `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(back)}` } : {}),
    });
  });

  route('GET', '/auth/start/:provider', async (v) => {
    const provider = providers.find((p) => p.id === v.c.req.param('provider'));
    if (provider === undefined) return unknownProvider();
    const hold = await blocked(v);
    if (hold !== undefined) return hold;
    const reauth = v.query.get('reauth') === '1';
    const intent = v.query.get('intent');
    const begunHere =
      provider.kind === 'header' &&
      intent !== null &&
      INTENT_RE.test(intent) &&
      readCookie(v.c.req.raw, intentCookie) === intent;
    if (!begunHere && !ownNavigation(v.c.req.raw.headers.get('sec-fetch-site')))
      return redirect(
        reauth
          ? withReturn('/auth/reauth', v.returnTo, intent === null ? {} : { expired: '1' })
          : withReturn('/auth/sign-in', v.returnTo, intent === null ? {} : { notice: 'try-again' }),
      );
    if (provider.kind === 'header') {
      let who: VerifiedIdentity;
      try {
        who = await provider.verify(v.c.req.raw.headers);
      } catch (e) {
        return refuse(v, provider.id, isIdentityError(e) ? e.code : 'error', []);
      }
      if (who.authTimeFailure !== undefined)
        logger.warn('access login time unavailable', { requestId: v.requestId, reason: who.authTimeFailure });
      return enter(v, who, v.returnTo, reauth, []);
    }
    const state = token();
    const nonce = token();
    const verifier = token();
    let to: URL;
    try {
      to = await provider.authorizationUrl({
        redirectUri: callback(provider),
        state,
        nonce,
        codeChallenge: await sha256Url(verifier),
        ...(reauth ? { reauth: true } : {}),
      });
    } catch (e) {
      logger.warn('sign-in could not start', {
        requestId: v.requestId,
        provider: provider.id,
        reason: isIdentityError(e) ? e.code : 'error',
      });
      return kit.problem(
        503,
        'Sign-in unavailable',
        'The provider could not be reached. Try again in a minute.',
      );
    }
    const sealed = await sealSigninState(
      deps.keyring,
      { provider: provider.id, state, nonce, verifier, returnTo: v.returnTo, reauth },
      v.now,
    );
    return redirect(to.href, [setCookie(stateCookie, sealed, secure, STATE_SECONDS)]);
  });

  route('GET', '/auth/callback/:provider', async (v) => {
    const provider = providers.find((p) => p.id === v.c.req.param('provider'));
    if (provider?.kind !== 'redirect') return unknownProvider();
    const hold = await blocked(v);
    if (hold !== undefined) return hold;
    const clear = [clearCookie(stateCookie, secure)];
    const held = await openSigninState(
      deps.keyring,
      readCookie(v.c.req.raw, stateCookie),
      { provider: provider.id, state: v.query.get('state') },
      v.now,
    );
    const code = v.query.get('code');
    if (held === undefined) {
      // Not counted or recorded: any web page can send a visitor here, and would lock out everybody at their address.
      // Nothing was tried either, because the provider is only asked after this.
      logger.info('sign-in refused', {
        requestId: v.requestId,
        provider: provider.id,
        reason: 'unknown_state',
      });
      // The cookie stays: it may belong to a sign-in that is going on in another tab.
      return redirect('/auth/sign-in?notice=refused');
    }
    if (v.query.has('error') || !code || code.length > MAX_CODE)
      return refuse(v, provider.id, 'invalid_callback', clear);
    let who: VerifiedIdentity;
    try {
      const issuer = v.query.get('iss');
      who = await provider.complete({
        code,
        redirectUri: callback(provider),
        codeVerifier: held.verifier,
        nonce: held.nonce,
        ...(issuer === null ? {} : { issuer }),
      });
    } catch (e) {
      return refuse(v, provider.id, isIdentityError(e) ? e.code : 'error', clear);
    }
    return enter(v, who, safeReturn(held.returnTo), held.reauth, clear);
  });

  route('POST', '/auth/sign-out', async (v) => {
    const live = await kit.session(v.c.req.raw);
    const clear = [clearCookie(kit.sessionCookie, secure)];
    if (!live.ok) return redirect('/auth/sign-in', clear);
    const given = (await readForm(v.c.req.raw, 4_096))?.get('_csrf');
    if (!(await csrfMatches(live.secret, typeof given === 'string' ? given : undefined))) {
      await kit.refuse(live, 'csrf.refused', '/auth/sign-out');
      return kit.problem(
        403,
        'Not accepted',
        'This form is no longer valid. Go back and load the page again.',
      );
    }
    await storage.sessions.delete(live.session.id, live.user.id, {
      audit: {
        at: v.now,
        kind: 'auth',
        action: 'signout',
        outcome: 'ok',
        userId: live.user.id,
        requestId: v.requestId,
      },
    });
    return redirect('/auth/sign-in?notice=signed-out', clear);
  });
}
