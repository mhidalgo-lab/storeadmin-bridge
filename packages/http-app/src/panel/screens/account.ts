// SPDX-License-Identifier: Apache-2.0
// `/account`: own workspaces and how to connect, own store login, devices and browsers.
import {
  type AppIdentity,
  accountWorkspacesPage,
  CSRF_FIELD,
  clientSnippets,
  connectPage,
  devicesPage,
  type LoginState,
  personalLoginPage,
  serverName,
  sessionsPage,
  TOKEN_PLACEHOLDER,
} from '@storeadmin-bridge/admin-ui';
import type { PersonalAuthKind, SessionRecord, TokenRecord, WorkspaceMode } from '@storeadmin-bridge/storage';
import type { AdobeSignIn } from '../../admin/adobe-id.ts';
import { oauthServed } from '../../oauth/settings.ts';
import { adobeScreens } from '../adobe.ts';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { clearCookie, html, redirect } from '../http.ts';
import { after, confirmed, done, frameOf, tokenStatus, wholeNumber } from './common.ts';

/** Each row may cost a read of its own, so the pages are short (frame.ts limits, 50 subrequests on the Free plan). */
const WORKSPACES = '15';
const ROWS = '25';

interface Login {
  readonly authKind: PersonalAuthKind;
  readonly username?: string;
  readonly hint: string;
  readonly validation?: { readonly status: string };
  readonly expiresAt?: number;
}

interface OwnWorkspace {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly mode: WorkspaceMode;
  readonly storeName?: string;
  readonly login?: Login;
  /** Its people sign in at Adobe. */
  readonly adobe?: AdobeSignIn;
}

function stateOf(login: Login | undefined, now: number): LoginState {
  if (login === undefined) return 'none';
  return login.expiresAt !== undefined && login.expiresAt <= now ? 'ended' : 'valid';
}

const workspaceOf = (view: View): Promise<OwnWorkspace> =>
  view.run('GET', '/own/workspaces/:slug', { params: { slug: view.param('slug') } });

const pathOf = (slug: string): string => `/account/workspaces/${encodeURIComponent(slug)}`;

interface Connect {
  readonly problem?: Problem;
  readonly values?: { readonly name?: string; readonly expiresInDays?: string };
  readonly created?: { readonly token: string; readonly name: string; readonly expiresAt?: number };
}

async function connect(view: View, o: Connect = {}, known?: OwnWorkspace): Promise<string> {
  const workspace = known ?? (await workspaceOf(view));
  const { id, slug, name, mode } = workspace;
  const url = `${view.kit.origin}/w/${slug}/mcp`;
  return connectPage({
    ...frameOf(view, o.problem),
    workspace: {
      id,
      slug,
      name,
      mode,
      ...(mode === 'personal' ? { login: stateOf(workspace.login, view.kit.deps.clock.now()) } : {}),
    },
    mcpUrl: url,
    oauth: oauthServed(view.kit.deps.config),
    snippets: clientSnippets({
      name: serverName(slug),
      url,
      token: o.created?.token ?? TOKEN_PLACEHOLDER,
    }),
    ...(o.created === undefined ? {} : { created: o.created }),
    ...(o.values === undefined ? {} : { values: o.values }),
  });
}

async function loginPage(
  view: View,
  workspace: OwnWorkspace,
  problem?: Problem,
  username?: string,
): Promise<string> {
  const { slug, name, storeName, login, adobe } = workspace;
  return personalLoginPage({
    ...frameOf(view, problem),
    workspace: { slug, name, ...(storeName === undefined ? {} : { storeName }) },
    ...(adobe === undefined ? {} : { adobe }),
    login: {
      state: stateOf(login, view.kit.deps.clock.now()),
      ...(login === undefined
        ? {}
        : {
            authKind: login.authKind,
            ...(login.username === undefined ? {} : { username: login.username }),
            hint: login.hint,
            ...(login.expiresAt === undefined ? {} : { expiresAt: login.expiresAt }),
          }),
    },
    ...(username === undefined ? {} : { values: { username } }),
  });
}

/** The fields as the body of the API, which refuses any it does not name. A password goes as it was typed. */
function loginBody(form: Form): Record<string, string> {
  return Object.fromEntries(
    [...form.fields.keys()]
      .filter((name) => name !== CSRF_FIELD)
      .flatMap((name) => {
        const value = name === 'password' ? form.raw(name) : form.text(name);
        return value === undefined ? [] : [[name, value]];
      }),
  );
}

async function devices(view: View, problem?: Problem): Promise<string> {
  const page = await view.run<{
    items: (TokenRecord & { workspaceName?: string; app?: AppIdentity })[];
    next?: string;
  }>('GET', '/own/tokens', {
    query: { limit: ROWS, after: problem === undefined ? after(view) : undefined },
  });
  const now = view.kit.deps.clock.now();
  return devicesPage({
    ...frameOf(view, problem),
    items: page.items.map((t) => ({
      id: t.id,
      name: t.name,
      workspaceName: t.workspaceName ?? t.workspaceId ?? '-',
      createdAt: t.createdAt,
      ...(t.lastUsedAt === undefined ? {} : { lastUsedAt: t.lastUsedAt }),
      ...(t.expiresAt === undefined ? {} : { expiresAt: t.expiresAt }),
      status: tokenStatus(t, now),
      ...(t.app === undefined ? {} : { app: t.app }),
    })),
    next: page.next,
  });
}

async function sessions(view: View, problem?: Problem): Promise<string> {
  const page = await view.run<{ items: (SessionRecord & { current: boolean })[]; next?: string }>(
    'GET',
    '/own/sessions',
    { query: { limit: ROWS, after: problem === undefined ? after(view) : undefined } },
  );
  return sessionsPage({
    ...frameOf(view, problem),
    items: page.items.map(({ id, provider, createdAt, lastSeenAt, current }) => ({
      id,
      provider,
      createdAt,
      lastSeenAt,
      current,
    })),
    next: page.next,
  });
}

export function accountScreens(on: Screens): void {
  on.page('/account', async (view) => {
    const page = await view.run<{ items: OwnWorkspace[]; next?: string }>('GET', '/own/workspaces', {
      query: { limit: WORKSPACES, after: after(view) },
    });
    const now = view.kit.deps.clock.now();
    return accountWorkspacesPage({
      ...frameOf(view),
      items: page.items.map((w) => ({
        slug: w.slug,
        name: w.name,
        mode: w.mode,
        ...(w.mode === 'personal' ? { login: stateOf(w.login, now) } : {}),
      })),
      next: page.next,
    });
  });

  on.page('/account/workspaces/:slug', (view) => connect(view));

  // The token is in this answer only: no redirect, no address, no flash.
  on.form(
    '/account/workspaces/:slug/tokens',
    async (form) => {
      const workspace = await workspaceOf(form);
      const name = form.text('name');
      const days = wholeNumber(form, 'expiresInDays');
      const created = await form.run<{ token: string; name: string; expiresAt?: number }>(
        'POST',
        '/own/tokens',
        {
          body: {
            workspaceId: workspace.id,
            ...(name === undefined ? {} : { name }),
            ...(days === undefined ? {} : { expiresInDays: days }),
          },
        },
      );
      return html(await connect(form, { created }, workspace));
    },
    {
      again: (form, problem) => {
        const name = form.text('name');
        const expiresInDays = form.text('expiresInDays');
        return connect(form, {
          problem,
          values: {
            ...(name === undefined ? {} : { name }),
            ...(expiresInDays === undefined ? {} : { expiresInDays }),
          },
        });
      },
    },
  );

  on.page('/account/workspaces/:slug/login', async (view) => {
    const workspace = await workspaceOf(view);
    if (workspace.mode !== 'personal') return redirect(pathOf(workspace.slug));
    return loginPage(view, workspace);
  });

  on.form(
    '/account/workspaces/:slug/login',
    async (form) => {
      const { id, slug } = await workspaceOf(form);
      await form.run('PUT', '/own/workspaces/:id/login', { params: { id }, body: loginBody(form) });
      return done(`${pathOf(slug)}/login`, 'login_saved');
    },
    // Only the user name comes back: never a password, a code, a key or a token.
    {
      again: async (form, problem) =>
        loginPage(form, await workspaceOf(form), problem, form.text('username')),
    },
  );

  on.form(
    '/account/workspaces/:slug/login/delete',
    async (form) => {
      confirmed(form);
      const { id, slug } = await workspaceOf(form);
      await form.run('DELETE', '/own/workspaces/:id/login', { params: { id } });
      return done(`${pathOf(slug)}/login`, 'login_deleted');
    },
    { again: async (form, problem) => loginPage(form, await workspaceOf(form), problem) },
  );

  adobeScreens(on, async (view, slug, problem) =>
    loginPage(
      view,
      await view.run<OwnWorkspace>('GET', '/own/workspaces/:slug', { params: { slug } }),
      problem,
    ),
  );

  on.page('/account/devices', (view) => devices(view));

  on.form(
    '/account/devices/:id/revoke',
    async (form) => {
      confirmed(form);
      await form.run('POST', '/own/tokens/:id/revoke', { params: { id: form.param('id') } });
      return done('/account/devices', 'revoked');
    },
    { again: devices },
  );

  on.page('/account/sessions', (view) => sessions(view));

  on.form(
    '/account/sessions/:id/end',
    async (form) => {
      confirmed(form);
      const { current } = await form.run<{ current: boolean }>('POST', '/own/sessions/:id/end', {
        params: { id: form.param('id') },
      });
      return current
        ? redirect('/auth/sign-in?notice=signed-out', [clearCookie(form.kit.sessionCookie, form.kit.secure)])
        : done('/account/sessions', 'session_ended');
    },
    { again: sessions },
  );
}
