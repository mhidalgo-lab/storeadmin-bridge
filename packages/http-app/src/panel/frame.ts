// SPDX-License-Identifier: Apache-2.0
// The frame of every signed-in page and form of the panel (ADR-0019): session, limits, role, CSRF, and `run`, which asks
// an operation of the server in the name of the person. A screen reads forms and renders; it decides nothing.
import { errorPage, FLASH_PARAM, panelHeaders } from '@storeadmin-bridge/admin-ui';
import {
  cookieNameFor,
  csrfMatches,
  loadSession,
  type SessionLimits,
  type SessionLookup,
} from '@storeadmin-bridge/auth';
import { newRequestId } from '@storeadmin-bridge/core';
import type { UserRole } from '@storeadmin-bridge/storage';
import type { Context, Hono } from 'hono';
import { ApiError } from '../admin/errors.ts';
import { type Method, type Operation, runOperation, SignInAgain, toApiError } from '../admin/frame.ts';
import { operations } from '../admin/index.ts';
import type { AppDeps } from '../deps.ts';
import { readBytes, retryAfterSeconds } from '../http.ts';
import type { AppVariables } from '../mcp.ts';
import { type AppServices, WINDOW_MS } from '../services.ts';
import { clearCookie, html, readCookie, redirect, safeReturn } from './http.ts';

export const SESSION_REQUESTS_PER_MINUTE = 120;
/** All sessions of a person together: another sign-in does not start afresh. */
export const PERSON_REQUESTS_PER_MINUTE = 300;
const MAX_FORM_BYTES = 65_536;

export type PanelContext = Context<{ Variables: AppVariables }>;
export type PanelApp = Hono<{ Variables: AppVariables }>;
export type Live = Extract<SessionLookup, { ok: true }>;

/** Who a page is for. The CSRF token goes into every form of it. */
export interface Viewer {
  readonly name: string;
  readonly role: UserRole;
  readonly csrf: string;
}

export interface Kit {
  readonly deps: AppDeps;
  readonly services: AppServices;
  readonly secure: boolean;
  readonly origin: string;
  readonly limits: SessionLimits;
  readonly sessionCookie: string;
  session(req: Request): Promise<SessionLookup>;
  problem(status: number, title: string, message: string, viewer?: Viewer): Response;
  /** Records a refused form or page of somebody who is signed in. */
  refuse(who: Refused, action: PanelRefusal, route: string): Promise<void>;
}

export function createKit(deps: AppDeps, services: AppServices, origin: string): Kit {
  const secure = origin.startsWith('https:');
  const { identity } = deps.config;
  if (identity === undefined) throw new Error('the panel needs a sign-in');
  const limits = { idleMs: identity.sessionIdleMs, maxMs: identity.sessionMaxMs };
  const sessionCookie = cookieNameFor(secure);
  const kinds = new Set<string>(identity.providers.map((p) => p.kind));
  return {
    deps,
    services,
    secure,
    origin,
    limits,
    sessionCookie,
    async session(req) {
      const found = await loadSession(deps.storage, readCookie(req, sessionCookie), deps.clock.now(), limits);
      // An operator who switches a provider off no longer trusts who came through it.
      return found.ok && !kinds.has(found.session.provider) ? { ok: false, reason: 'unknown' } : found;
    },
    problem: (status, title, message, viewer) =>
      html(errorPage({ status, title, message, ...(viewer === undefined ? {} : { user: viewer }) }), status),
    refuse: (who: Refused, action: PanelRefusal, route: string): Promise<void> =>
      services.security.refused(
        {
          action,
          kind: 'auth',
          userId: who.user.id,
          errorCode: 'SAB_FORBIDDEN',
          requestId: newRequestId(deps.random),
        },
        REFUSALS[action],
        { route },
      ),
  };
}

const REFUSALS = {
  'csrf.refused': 'panel request refused: missing or wrong CSRF token',
  'role.refused': 'panel request refused: the role does not allow it',
  'adobe.refused': 'way back from Adobe refused: not of this session, used before, or refused by Adobe',
} as const;
export type PanelRefusal = keyof typeof REFUSALS;
interface Refused {
  readonly user: { readonly id: string };
}

export interface RunInput {
  /** The parts of the path, such as `{ id }`. */
  readonly params?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly query?: Readonly<Record<string, string | undefined>>;
}

export interface View {
  readonly kit: Kit;
  readonly viewer: Viewer;
  readonly userId: string;
  readonly sessionId: string;
  readonly request: Request;
  readonly query: URLSearchParams;
  /** The address of this page, to come back to. */
  readonly here: string;
  param(name: string): string;
  cookie(name: string): string | undefined;
  /** Runs `METHOD /path` of the admin API, or an `/own/` operation, as this person. Throws an `ApiError`. */
  run<T = unknown>(method: Method, path: string, input?: RunInput): Promise<T>;
}

export interface Form extends View {
  readonly fields: FormData;
  /** A text field without spaces around it; empty ones are absent. */
  text(name: string): string | undefined;
  /** Exactly as typed: for passwords. */
  raw(name: string): string | undefined;
  list(name: string): string[];
  checked(name: string): boolean;
}

export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
  /** Findings of a manifest, already safe to show. */
  readonly errors?: readonly string[];
}

export interface FormOptions {
  readonly maxBytes?: number;
  /** The page again with what went wrong. Never repeat a secret in it. Default: an error page. */
  readonly again?: (form: Form, problem: Problem) => Promise<string>;
}

export interface Screens {
  page(path: string, render: (view: View) => Promise<string | Response>): void;
  form(path: string, submit: (form: Form) => Promise<Response>, options?: FormOptions): void;
}

const pathOf = (c: Context): string => {
  const url = new URL(c.req.url);
  return `${url.pathname}${url.search}`;
};

/** The page a form was on, from the Referer or else the address of the form: the nearest one above that is a page. */
function pageOf(c: Context, origin: string, isPage: (path: string) => boolean): string {
  const nearest = (path: string): string | undefined => {
    for (let at = path; at !== ''; at = at.slice(0, at.lastIndexOf('/'))) if (isPage(at)) return at;
    return undefined;
  };
  try {
    const from = new URL(c.req.header('referer') ?? '');
    if (from.origin === origin) {
      // The message of an earlier change says nothing about this one.
      from.searchParams.delete(FLASH_PARAM);
      const page = safeReturn(from.pathname, '') === '' ? undefined : nearest(from.pathname);
      if (page !== undefined) return safeReturn(page === from.pathname ? `${page}${from.search}` : page);
    }
  } catch {
    // none, or not an address
  }
  return safeReturn(nearest(c.req.path));
}

function problemOf(e: ApiError): Problem {
  const errors = e.options.fields?.['errors'];
  return {
    status: e.status,
    code: e.code,
    message: e.message,
    ...(e.options.hint === undefined ? {} : { hint: e.options.hint }),
    ...(Array.isArray(errors) ? { errors: errors.map(String) } : {}),
  };
}

const TITLES: Readonly<Record<number, string>> = {
  403: 'Not allowed',
  404: 'Not found',
  409: 'Not changed',
  413: 'Too large',
  429: 'Slow down',
};

export function createScreens(app: PanelApp, kit: Kit): Screens {
  const { deps, services } = kit;
  const all: ReadonlyMap<string, Operation> = operations();
  const pages: RegExp[] = [];
  const isPage = (path: string): boolean => pages.some((p) => p.test(path));

  /** The live session within its limits, or the answer that ends the request. */
  async function enter(c: PanelContext): Promise<Live | Response> {
    const found = await kit.session(c.req.raw);
    if (!found.ok) {
      const clear =
        readCookie(c.req.raw, kit.sessionCookie) === undefined
          ? []
          : [clearCookie(kit.sessionCookie, kit.secure)];
      if (c.req.method !== 'GET') {
        const res = kit.problem(
          401,
          'Sign in again',
          'Your session has ended. Sign in and repeat the change.',
        );
        for (const x of clear) res.headers.append('set-cookie', x);
        return res;
      }
      const q = new URLSearchParams({ return: safeReturn(pathOf(c)) });
      if (found.reason === 'expired' || found.reason === 'idle') q.set('notice', 'expired');
      return redirect(`/auth/sign-in?${q}`, clear);
    }
    const now = deps.clock.now();
    for (const [key, max] of [
      [`ps:${found.session.id}`, SESSION_REQUESTS_PER_MINUTE],
      [`pp:${found.user.id}`, PERSON_REQUESTS_PER_MINUTE],
    ] as const) {
      const hit = await deps.storage.limits.hit(key, max, WINDOW_MS, now);
      if (hit.allowed) continue;
      const wait = retryAfterSeconds(hit.resetAt, now);
      const res = kit.problem(429, 'Slow down', `Too many requests. Try again in ${wait} seconds.`);
      res.headers.set('retry-after', String(wait));
      return res;
    }
    return found;
  }

  const viewerOf = (live: Live): Viewer => ({ name: live.user.name, role: live.user.role, csrf: live.csrf });

  function viewOf(c: PanelContext, live: Live): View {
    const signal = c.get('signal');
    return {
      kit,
      viewer: viewerOf(live),
      userId: live.user.id,
      sessionId: live.session.id,
      request: c.req.raw,
      query: new URL(c.req.url).searchParams,
      here: pathOf(c),
      param: (name) => c.req.param(name) ?? '',
      cookie: (name) => readCookie(c.req.raw, name),
      async run<T>(method: Method, path: string, input: RunInput = {}): Promise<T> {
        const op = all.get(`${method} ${path}`);
        if (op === undefined) throw new Error(`no such operation: ${method} ${path}`);
        const query = Object.entries(input.query ?? {}).filter(
          (e): e is [string, string] => e[1] !== undefined,
        );
        const reply = await runOperation(deps, services, op, {
          actor: { user: live.user, session: live.session },
          now: deps.clock.now(),
          requestId: newRequestId(deps.random),
          param: (name) => input.params?.[name],
          sent: () => input.body,
          query,
          async again() {
            const still = await kit.session(c.req.raw);
            if (!still.ok) throw new ApiError(401, 'SAB_UNAUTHENTICATED', 'Your session has ended.');
            return { user: still.user, session: still.session };
          },
          stopIfLate() {
            if (signal.aborted)
              throw new ApiError(
                504,
                'SAB_REQUEST_TIMEOUT',
                'The request took longer than this server allows.',
              );
          },
        });
        return reply.body as T;
      },
    };
  }

  /** What a request ends with when a screen or an operation threw. */
  function failure(c: PanelContext, e: unknown, viewer: Viewer | undefined): Response {
    if (e instanceof SignInAgain) {
      const back = c.req.method === 'GET' ? safeReturn(pathOf(c)) : pageOf(c, kit.origin, isPage);
      return redirect(`/auth/reauth?${new URLSearchParams({ return: back })}`);
    }
    const err = toApiError(e, deps, newRequestId(deps.random));
    const text = err.options.hint === undefined ? err.message : `${err.message} ${err.options.hint}`;
    return kit.problem(err.status, TITLES[err.status] ?? 'Something went wrong', text, viewer);
  }

  /** `/admin` is for those who manage the server. The operations check the role again. */
  async function mayEnter(live: Live, route: string): Promise<Response | undefined> {
    if (live.user.role !== 'member' || !route.startsWith('/admin')) return undefined;
    await kit.refuse(live, 'role.refused', route);
    return kit.problem(403, 'Not allowed', 'Only an owner or an admin can open this page.', viewerOf(live));
  }

  return {
    page(path, render) {
      pages.push(new RegExp(`^${path.replace(/:\w+/g, '[^/]+')}$`));
      app.get(path, async (c) => {
        let viewer: Viewer | undefined;
        try {
          const live = await enter(c);
          if (live instanceof Response) return live;
          viewer = viewerOf(live);
          const no = await mayEnter(live, path);
          if (no !== undefined) return no;
          const out = await render(viewOf(c, live));
          return typeof out === 'string' ? html(out) : out;
        } catch (e) {
          return failure(c, e, viewer);
        }
      });
    },
    form(path, submit, options = {}) {
      app.post(path, async (c) => {
        let viewer: Viewer | undefined;
        try {
          const first = await enter(c);
          if (first instanceof Response) return first;
          viewer = viewerOf(first);
          // Before anything of the body is kept, and again after it.
          const early = await mayEnter(first, path);
          if (early !== undefined) return early;
          const fields = await readForm(c.req.raw, options.maxBytes ?? MAX_FORM_BYTES);
          if (fields === undefined)
            return kit.problem(413, 'Too large', 'The form is larger than this server accepts.', viewer);
          // Again: a browser that held the form back would keep a session or a role it has lost by now.
          const live = await kit.session(c.req.raw);
          if (!live.ok)
            return kit.problem(
              401,
              'Sign in again',
              'Your session has ended. Sign in and repeat the change.',
            );
          const token = fields.get('_csrf');
          if (!(await csrfMatches(live.secret, typeof token === 'string' ? token : undefined))) {
            await kit.refuse(live, 'csrf.refused', path);
            return kit.problem(
              403,
              'Not accepted',
              'This form is no longer valid. Go back, load the page again and repeat the change.',
              viewer,
            );
          }
          const no = await mayEnter(live, path);
          if (no !== undefined) return no;
          const form = formOf(viewOf(c, live), fields);
          try {
            return await submit(form);
          } catch (e) {
            if (options.again === undefined || e instanceof SignInAgain) throw e;
            const err = toApiError(e, deps, newRequestId(deps.random));
            if (err.status === 401 || err.status >= 500) throw err;
            return html(await options.again(form, problemOf(err)), err.status);
          }
        } catch (e) {
          return failure(c, e, viewer);
        }
      });
    },
  };
}

function formOf(view: View, fields: FormData): Form {
  const raw = (name: string): string | undefined => {
    const v = fields.get(name);
    return typeof v === 'string' && v !== '' ? v : undefined;
  };
  return {
    ...view,
    fields,
    raw,
    text: (name) => raw(name)?.trim() || undefined,
    list: (name) => fields.getAll(name).filter((v): v is string => typeof v === 'string' && v !== ''),
    checked: (name) => raw(name) !== undefined,
  };
}

/** The fields of a form of at most `max` bytes, whatever length it announces; undefined when it is larger. */
export async function readForm(req: Request, max: number): Promise<FormData | undefined> {
  const type = req.headers.get('content-type') ?? '';
  if (!/^(?:application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(type)) return new FormData();
  // Bytes, not text: a file must arrive as it is, for the screen to judge its charset.
  const body = await readBytes(req, max);
  if (body === undefined) return undefined;
  try {
    return await new Response(body, { headers: { 'content-type': type } }).formData();
  } catch {
    return new FormData();
  }
}

/** The panel's headers replace those of the API, which allow a page nothing. */
export function withPanelHeaders(res: Response): Response {
  for (const [name, value] of Object.entries(panelHeaders())) res.headers.set(name, value);
  return res;
}
