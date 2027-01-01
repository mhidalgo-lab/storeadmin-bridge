// SPDX-License-Identifier: Apache-2.0
// `GET` and `POST /oauth/authorize` (ADR-0020): where a signed-in person decides whether an app may open a workspace.
// Until the client and its redirect address are verified, a failure is a page. After that it is a page with a link
// back, so that the server never forwards anybody to an address of a stranger. Only the person's own answer leads there.
import {
  type ConsentPageProps,
  CUSTOMER_DATA_FIELD,
  consentPage,
  DECISION_FIELD,
  type OAuthPageError,
  oauthErrorPage,
  REQUEST_FIELD,
  returnPage,
  WRITES_FIELD,
} from '@storeadmin-bridge/admin-ui';
import {
  cimdHost,
  clientHostAllowed,
  csrfMatches,
  hashToken,
  isDcrClientId,
  isRecentAuth,
  MAX_LIVE_TOKENS_PER_USER,
  newDeviceHash,
  newOAuthSecret,
  OAUTH_CODE_TTL_MS,
  OAUTH_DEVICE_TTL_MS,
  OAUTH_REQUEST_TTL_MS,
  openAuthorizationRequest,
  parseAuthorizationRequest,
  redirectTarget,
  redirectUriMatches,
  sanitizeClientName,
  sealAuthorizationRequest,
  slugFromResource,
} from '@storeadmin-bridge/auth';
import {
  BUILT_IN_PACKS,
  CORE_PACK,
  newRequestId,
  normaliseStoreUrl,
  platformOf,
} from '@storeadmin-bridge/core';
import {
  type GrantRecord,
  type OAuthClientRecord,
  StorageError,
  type WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import { appendAudit } from '../audit.ts';
import { deployedCode } from '../code.ts';
import { readBody, tookTooLong } from '../http.ts';
import type { Live } from '../panel/frame.ts';
import { html, redirect, safeReturn } from '../panel/http.ts';
import type { OAuthApp, OAuthContext, OAuthKit } from './context.ts';
import { isFormType, withQuery } from './http.ts';
import {
  type Client,
  clientOf,
  OAUTH_LIMITS,
  overLimit,
  overOpenLimit,
  recordRefusal,
  WINDOWS,
} from './limits.ts';
import { OAuthAudit, selfRegistrationOn } from './settings.ts';

const MAX_FORM_BYTES = 8192;
const DAY_MS = 86_400_000;

const PAGE_STATUS: Readonly<Record<OAuthPageError, number>> = {
  invalid_request: 400,
  invalid_client: 400,
  invalid_redirect_uri: 400,
  client_disabled: 403,
  self_registration_off: 403,
  request_expired: 400,
  device_cap: 409,
  rate_limited: 429,
  access_denied: 403,
};

/** What the consent form carries, sealed, of a request that passed every check of the GET. */
interface SealedRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state?: string;
  readonly codeChallenge: string;
  readonly resource: string;
  /** The page offered the box. */
  readonly customerData: boolean;
  /** The same for the box of changes. */
  readonly writes: boolean;
  /** One form, one answer. */
  readonly nonce: string;
}

function sealedRequest(p: Record<string, unknown> | undefined): SealedRequest | undefined {
  if (p === undefined) return undefined;
  const { clientId, redirectUri, state, codeChallenge, resource, customerData, writes, nonce } = p;
  const texts = [clientId, redirectUri, codeChallenge, resource, nonce];
  if (
    !texts.every((t) => typeof t === 'string') ||
    typeof customerData !== 'boolean' ||
    typeof writes !== 'boolean'
  )
    return undefined;
  if (state !== undefined && typeof state !== 'string') return undefined;
  return p as unknown as SealedRequest;
}

export function mountAuthorize(app: OAuthApp, kit: OAuthKit): void {
  const { deps, panel } = kit;
  const { storage, logger } = deps;
  const clientHosts = deps.config.oauth?.clientHosts ?? [];

  const who = (live: Live) => ({ name: live.user.name, role: live.user.role, csrf: live.csrf });

  const page = (code: OAuthPageError, live?: Live, returnTo?: { href: string; label: string }): Response =>
    html(
      oauthErrorPage({
        code,
        ...(live === undefined ? {} : { user: who(live) }),
        ...(returnTo === undefined ? {} : { returnTo }),
      }),
      PAGE_STATUS[code],
    );

  const slowDown = (wait: number, live?: Live): Response => {
    const res = page('rate_limited', live);
    res.headers.set('retry-after', String(wait));
    return res;
  };

  /** An address at the app that carries an error of RFC 6749. */
  const errorAt = (redirectUri: string, error: string, state: string | undefined): string =>
    withQuery(redirectUri, { error, state, iss: kit.origin });

  /** A page with the way back; nothing leaves this server until the person follows it. */
  const refused = (
    code: OAuthPageError,
    redirectUri: string,
    error: string,
    state: string | undefined,
    live: Live,
  ): Response =>
    page(code, live, {
      href: errorAt(redirectUri, error, state),
      label: redirectTarget(redirectUri).label,
    });

  const answered = (approved: boolean, href: string, redirectUri: string, live: Live): Response =>
    html(
      returnPage({
        approved,
        user: who(live),
        returnTo: { href, label: redirectTarget(redirectUri).label },
      }),
    );

  const route = (
    method: 'GET' | 'POST',
    handle: (c: OAuthContext, client: Client, requestId: string, now: number) => Promise<Response>,
  ): void => {
    app.on(method, '/oauth/authorize', async (c) => {
      const requestId = newRequestId(deps.random);
      try {
        return await handle(c, clientOf(deps, c), requestId, deps.clock.now());
      } catch (error) {
        logger.error('oauth authorize failed', {
          requestId,
          error: error instanceof Error ? error.name : 'unknown',
        });
        return panel.problem(
          500,
          'Something went wrong',
          `The server could not complete the request. Reference: ${requestId}.`,
        );
      }
    });
  };

  /**
   * The limits of an address and of a session. Without a usable address only those without a session share a count, so
   * that they cannot lock out who is signed in.
   */
  async function throttled(
    client: Client,
    live: Live | undefined,
    requestId: string,
    now: number,
  ): Promise<Response | undefined> {
    const limit = OAUTH_LIMITS.authorizePerMinute;
    const waits = [
      async () =>
        client.bucket !== undefined || live === undefined
          ? overOpenLimit(kit, 'oa-az-addr', client.bucket ?? 'none', limit, WINDOWS.minute)
          : undefined,
      async () =>
        live === undefined
          ? undefined
          : overLimit(deps, 'oa-az-ses', live.session.id, limit, WINDOWS.minute, now),
    ];
    for (const over of waits) {
      const wait = await over();
      if (wait === undefined) continue;
      await recordRefusal(kit, 'rate_limited_authorize', client, requestId);
      return slowDown(wait, live);
    }
    return undefined;
  }

  /**
   * The operator's list of hosts, asked each time and not only before a fetch: with a narrower list a stored client can
   * ask no more either. What was approved goes on until it is ended. Self-registered ones have the owner's switch.
   */
  function hostAllowed(clientId: string): boolean {
    if (isDcrClientId(clientId)) return true;
    const host = cimdHost(clientId);
    // An address or an internal name is no client id at all (`isCimdClientId`), whatever is allowed for stores.
    return host !== undefined && clientHostAllowed(host, clientHosts);
  }

  /** The client of a request: stored, or its document fetched when it is new or stale. */
  async function resolveClient(
    clientId: string,
    live: Live,
    from: Client,
    requestId: string,
    now: number,
    signal: AbortSignal,
  ): Promise<OAuthClientRecord | Response> {
    const row = await storage.oauth.clients.byClientId(clientId);
    if (row?.disabledAt !== undefined) return page('client_disabled', live);
    if (!hostAllowed(clientId)) {
      logger.info('client refused', { requestId, reason: 'host_not_allowed' });
      return page('invalid_client', live);
    }
    if (isDcrClientId(clientId)) return row ?? page('invalid_client', live);
    if (row?.staleAt !== undefined && now < row.staleAt) return row;
    const host = cimdHost(clientId) ?? '';
    const limited = async (code: string, wait: number) => {
      await recordRefusal(kit, code, from, requestId);
      return slowDown(wait, live);
    };
    // One person cannot fill the table, or spend what a host has, quickly.
    if (row === undefined) {
      const wait = await overLimit(
        deps,
        'oa-cimd-new',
        live.session.id,
        OAUTH_LIMITS.newClientsPerSession,
        WINDOWS.tenMinutes,
        now,
      );
      if (wait !== undefined) return limited('rate_limited_cimd_session', wait);
    }
    const wait = await overLimit(
      deps,
      'oa-cimd',
      host,
      OAUTH_LIMITS.fetchesPerHostPerMinute,
      WINDOWS.minute,
      now,
    );
    if (wait !== undefined) return limited('rate_limited_cimd', wait);
    const fetched = await kit.metadataFetch.fetchDocument(clientId, now);
    if (!fetched.ok) {
      // The code only: neither the address nor what it answered may reach a log.
      logger.info('client metadata refused', { requestId, reason: fetched.code });
      return page('invalid_client', live);
    }
    if (signal.aborted) return tookTooLong();
    const saved = await storage.oauth.clients.upsertCimd(
      {
        clientId,
        ...(fetched.value.name === undefined ? {} : { name: fetched.value.name }),
        redirectUris: fetched.value.redirectUris,
        authMethod: 'none',
        fetchedAt: fetched.fetchedAt,
        staleAt: fetched.staleAt,
      },
      now,
    );
    return saved.disabledAt === undefined ? saved : page('client_disabled', live);
  }

  /** The person's grant on the workspace of `slug`; undefined when they have none, or there is no such one. */
  async function grantOn(
    userId: string,
    slug: string,
  ): Promise<{ workspace: WorkspaceRecord; grant: GrantRecord } | undefined> {
    const workspace = await storage.workspaces.bySlug(slug);
    if (workspace === undefined) return undefined;
    const grant = (await storage.grants.list({ workspaceId: workspace.id, userId, limit: 1 })).items[0];
    return grant === undefined ? undefined : { workspace, grant };
  }

  /** Every level but the token allows changes here: only then is the box offered and taken. */
  function mayWrite(workspace: WorkspaceRecord, grant: GrantRecord, storeUrl: string | undefined): boolean {
    const on = deps.config.writes;
    if (on === undefined || workspace.writes !== true || grant.writes !== true || storeUrl === undefined)
      return false;
    const url = normaliseStoreUrl(storeUrl);
    if ('problem' in url) return false;
    return (
      platformOf(url.url) !== 'saas' || (on.experimental === true && workspace.writesExperimental === true)
    );
  }

  /** What the app gets: the same that the workspace and the grant allow a device token of this person. */
  async function consentProps(
    live: Live,
    workspace: WorkspaceRecord,
    grant: GrantRecord,
    now: number,
  ): Promise<Omit<ConsentPageProps, 'app' | 'returnTo' | 'form' | 'days'>> {
    const on = (await storage.workspaceExtensions.list(workspace.id)).filter((e) =>
      grant.extensions.includes(e.extensionId),
    );
    const pinned = on.length === 0 ? [] : await storage.extensions.byDigests(on.map((e) => e.digest));
    // Not a code extension that is paused: the app gets no tool of it.
    const versions = pinned.filter(
      (v) => v.kind !== 'code' || deployedCode(deps, v.extensionId)?.digest === v.digest,
    );
    const store = await storage.stores.get(workspace.storeId);
    let personalLogin: ConsentPageProps['personalLogin'];
    if (workspace.mode === 'personal') {
      const login = await storage.personalCredentials.get(workspace.id, live.user.id);
      personalLogin = {
        state:
          login === undefined
            ? 'none'
            : login.expiresAt !== undefined && login.expiresAt <= now
              ? 'ended'
              : 'valid',
        href: `/account/workspaces/${encodeURIComponent(workspace.slug)}/login`,
      };
    }
    return {
      workspace: {
        name: workspace.name,
        slug: workspace.slug,
        ...(store === undefined ? {} : { storeName: store.name }),
      },
      packs: BUILT_IN_PACKS.filter(
        (p) => p.id === CORE_PACK || (workspace.packs.includes(p.id) && grant.packs.includes(p.id)),
      ).map(({ id, title }) => ({ id, title })),
      extensions: versions.map(({ extensionId, title, version }) => ({ id: extensionId, title, version })),
      offerCustomerData: workspace.customerData && grant.customerData,
      ...(mayWrite(workspace, grant, store?.url)
        ? { offerWrites: { clientApproves: workspace.writeApproval === 'client' } }
        : {}),
      ...(grant.storeLimit === undefined ? {} : { storeLimit: grant.storeLimit }),
      ...(personalLogin === undefined ? {} : { personalLogin }),
      person: { name: live.user.name, email: live.user.email, role: live.user.role },
    };
  }

  route('GET', async (c, from, requestId, now) => {
    const url = new URL(c.req.url);
    const found = await panel.session(c.req.raw);
    const live = found.ok ? found : undefined;
    const slow = await throttled(from, live, requestId, now);
    if (slow !== undefined) return slow;

    // 1. The form of the request: nothing is read or fetched.
    const parsed = parseAuthorizationRequest(url.searchParams, {
      origin: kit.origin,
      testMode: deps.config.testMode,
    });
    if (!parsed.ok && parsed.stage === 'page')
      return page(
        parsed.reason === 'invalid_redirect_uri'
          ? 'invalid_redirect_uri'
          : parsed.reason === 'invalid_client_id'
            ? 'invalid_client'
            : 'invalid_request',
        live,
      );

    // 2. Sign in first, then come back to this very address. Nothing is fetched for a stranger.
    if (live === undefined) {
      const back = safeReturn(`${url.pathname}${url.search}`, '');
      return back === ''
        ? page('invalid_request')
        : redirect(`/auth/sign-in?return=${encodeURIComponent(back)}`);
    }

    // 3. The client and its redirect address.
    const asked = parsed.ok ? parsed.value : parsed;
    const client = await resolveClient(asked.clientId, live, from, requestId, now, c.get('signal'));
    if (client instanceof Response) return client;
    if (!redirectUriMatches(client.redirectUris, asked.redirectUri))
      return page('invalid_redirect_uri', live);

    // 4. From here a refusal offers the way back.
    if (!parsed.ok) return refused('invalid_request', parsed.redirectUri, parsed.error, parsed.state, live);
    const req = parsed.value;
    if (client.kind === 'dcr' && !(await selfRegistrationOn(storage)))
      return refused('self_registration_off', req.redirectUri, 'unauthorized_client', req.state, live);
    const access = await grantOn(live.user.id, req.slug);
    if (access === undefined)
      return refused('access_denied', req.redirectUri, 'access_denied', req.state, live);

    const shown = await consentProps(live, access.workspace, access.grant, now);
    // Where the client approves, now or later, the app could write by itself: a session that somebody left open must not be
    // enough to give that.
    if (shown.offerWrites !== undefined && !isRecentAuth(live.session.authenticatedAt, now)) {
      const back = safeReturn(`${url.pathname}${url.search}`, '');
      return back === ''
        ? page('invalid_request', live)
        : redirect(`/auth/reauth?${new URLSearchParams({ return: back })}`);
    }
    const request: SealedRequest = {
      clientId: req.clientId,
      redirectUri: req.redirectUri,
      ...(req.state === undefined ? {} : { state: req.state }),
      codeChallenge: req.codeChallenge,
      resource: req.resource,
      customerData: shown.offerCustomerData,
      writes: shown.offerWrites !== undefined,
      nonce: newRequestId(deps.random),
    };
    const host = client.kind === 'cimd' ? cimdHost(client.clientId) : undefined;
    return html(
      consentPage({
        ...shown,
        app: {
          kind: client.kind,
          ...(client.name === undefined ? {} : { name: client.name }),
          ...(host === undefined ? {} : { verifiedHost: host }),
        },
        returnTo: redirectTarget(req.redirectUri),
        days: OAUTH_DEVICE_TTL_MS / DAY_MS,
        form: {
          action: '/oauth/authorize',
          csrf: live.csrf,
          request: await sealAuthorizationRequest(deps.keyring, { ...request }, live.session.id, now),
        },
      }),
    );
  });

  const ended = (): Response =>
    panel.problem(401, 'Sign in again', 'Your session has ended. Start again from the app.');

  route('POST', async (c, from, requestId, now) => {
    const first = await panel.session(c.req.raw);
    const slow = await throttled(from, first.ok ? first : undefined, requestId, now);
    if (slow !== undefined) return slow;
    if (!first.ok) return ended();
    if (!isFormType(c.req.header('content-type'))) return page('invalid_request', first);
    const body = await readBody(c.req.raw, MAX_FORM_BYTES);
    if (c.get('signal').aborted) return tookTooLong();
    if ('problem' in body) return page('invalid_request', first);
    // Again: a browser that held the form back would keep a session it has lost by now.
    const live = await panel.session(c.req.raw);
    if (!live.ok) return ended();
    const form = new URLSearchParams(body.text);
    const one = (name: string): string | undefined => {
      const all = form.getAll(name);
      return all.length === 1 ? all[0] : undefined;
    };
    if (!(await csrfMatches(live.secret, one('_csrf')))) {
      await panel.refuse(live, 'csrf.refused', '/oauth/authorize');
      return panel.problem(
        403,
        'Not accepted',
        'This form is no longer valid. Go back to the app and start again.',
        who(live),
      );
    }
    const request = sealedRequest(
      await openAuthorizationRequest(deps.keyring, one(REQUEST_FIELD), live.session.id, now),
    );
    const slug = request === undefined ? undefined : slugFromResource(kit.origin, request.resource);
    if (request === undefined || slug === undefined) return page('request_expired', live);
    const { clientId, redirectUri, state } = request;
    const decision = one(DECISION_FIELD);
    if (decision !== 'approve' && decision !== 'deny') return page('invalid_request', live);
    // A second submit or a stale tab finds the form used, whichever the answer.
    const used = await overLimit(deps, 'oa-nonce', request.nonce, 1, OAUTH_REQUEST_TTL_MS, now);
    if (used !== undefined) return page('request_expired', live);

    // The client again, as stored now: nothing is fetched for the answer.
    const client = await storage.oauth.clients.byClientId(clientId);
    if (client === undefined || !hostAllowed(clientId)) return page('invalid_client', live);
    if (client.disabledAt !== undefined) return page('client_disabled', live);
    if (!redirectUriMatches(client.redirectUris, redirectUri)) return page('invalid_redirect_uri', live);

    const access = await grantOn(live.user.id, slug);
    const base = { at: now, kind: 'auth' as const, userId: live.user.id, requestId };
    if (decision === 'deny') {
      await appendAudit(storage, logger, {
        ...base,
        action: OAuthAudit.deny,
        outcome: 'ok',
        ...(access === undefined ? {} : { workspaceId: access.workspace.id }),
      });
      return answered(false, errorAt(redirectUri, 'access_denied', state), redirectUri, live);
    }
    if (client.kind === 'dcr' && !(await selfRegistrationOn(storage)))
      return refused('self_registration_off', redirectUri, 'unauthorized_client', state, live);
    if (access === undefined) return refused('access_denied', redirectUri, 'access_denied', state, live);

    const code = newOAuthSecret('code', deps.random);
    const writes =
      request.writes &&
      one(WRITES_FIELD) === 'true' &&
      mayWrite(access.workspace, access.grant, (await storage.stores.get(access.workspace.storeId))?.url);
    try {
      await storage.oauth.consent(
        {
          userId: live.user.id,
          workspaceId: access.workspace.id,
          clientRowId: client.id,
          deviceName: sanitizeClientName(client.name) ?? 'Unnamed app',
          deviceHash: await newDeviceHash(deps.random),
          deviceExpiresAt: now + OAUTH_DEVICE_TTL_MS,
          maxLiveDevices: MAX_LIVE_TOKENS_PER_USER,
          // Offered, ticked, and still allowed.
          customerData:
            request.customerData &&
            one(CUSTOMER_DATA_FIELD) === 'true' &&
            access.workspace.customerData &&
            access.grant.customerData,
          writes,
          code: {
            hash: await hashToken(code),
            redirectUri,
            resource: request.resource,
            codeChallenge: request.codeChallenge,
            expiresAt: now + OAUTH_CODE_TTL_MS,
          },
        },
        now,
        {
          audit: {
            ...base,
            action: OAuthAudit.consent,
            outcome: 'ok',
            workspaceId: access.workspace.id,
          },
        },
      );
    } catch (error) {
      if (!(error instanceof StorageError) || error.code !== 'conflict') throw error;
      return error.message === 'device-cap'
        ? page('device_cap', live)
        : refused('access_denied', redirectUri, 'access_denied', state, live);
    }
    return answered(true, withQuery(redirectUri, { code, state, iss: kit.origin }), redirectUri, live);
  });
}
