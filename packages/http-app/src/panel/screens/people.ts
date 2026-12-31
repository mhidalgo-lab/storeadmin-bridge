// SPDX-License-Identifier: Apache-2.0
// `/admin` and `/admin/users...`: the overview and the people. The operations decide who may do what.
import { overviewPage, userCreatePage, userDetailPage, usersPage } from '@storeadmin-bridge/admin-ui';
import type {
  GrantRecord,
  IdentityRecord,
  PersonalCredentialRecord,
  TokenRecord,
  UserRecord,
  WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { clearCookie, redirect } from '../http.ts';
import { auditScreens } from './audit.ts';
import { after, confirmed, done, frameOf, listed } from './common.ts';
import { tokenRow, tokenScreens } from './tokens.ts';

const userPath = (id: string): string => `/admin/users/${encodeURIComponent(id)}`;

const userRow = ({ id, name, email, role, createdAt, disabledAt }: UserRecord) => ({
  id,
  name,
  email,
  role,
  createdAt,
  disabled: disabledAt !== undefined,
});

async function overview(view: View): Promise<string> {
  const some = async <T = unknown>(path: string, limit = '1') =>
    (await view.run<{ items: T[] }>('GET', path, { query: { limit } })).items;
  const [stores, credentials, workspaces, people, grants] = await Promise.all([
    some('/stores'),
    some('/credentials'),
    some('/workspaces'),
    some<UserRecord>('/users', '2'),
    some('/grants'),
  ]);
  return overviewPage({
    ...frameOf(view),
    has: {
      store: stores.length > 0,
      credential: credentials.length > 0,
      workspace: workspaces.length > 0,
      person: people.some((p) => p.id !== view.userId),
      grant: grants.length > 0,
    },
  });
}

async function users(view: View, problem?: Problem): Promise<string> {
  const page = await view.run<{ items: UserRecord[]; next?: string }>('GET', '/users', {
    query: { after: problem === undefined ? after(view) : undefined },
  });
  return usersPage({ ...frameOf(view, problem), rows: page.items.map(userRow), next: page.next });
}

function newUser(form: Form | View, problem?: Problem): string {
  const values = 'fields' in form ? form : undefined;
  const name = values?.text('name');
  const email = values?.text('email');
  const role = values?.text('role');
  return userCreatePage({
    ...frameOf(form, problem),
    ...(values === undefined
      ? {}
      : {
          values: {
            ...(name === undefined ? {} : { name }),
            ...(email === undefined ? {} : { email }),
            ...(role === undefined ? {} : { role }),
          },
        }),
  });
}

async function person(view: View, problem?: Problem): Promise<string> {
  const id = view.param('id');
  const params = { id };
  const user = await view.run<UserRecord>('GET', '/users/:id', { params });
  const { identity } = await view.run<{ identity?: IdentityRecord }>('GET', '/users/:id/identity', {
    params,
  });
  const grants = await view.run<{ items: GrantRecord[] }>('GET', '/grants', {
    query: { userId: id, limit: '100' },
  });
  const workspaces = await listed<WorkspaceRecord>(view, '/workspaces', { pages: 2 });
  const tokens = await view.run<{ items: TokenRecord[]; next?: string }>('GET', '/tokens', {
    query: { userId: id, limit: '20' },
  });
  const logins = await view.run<{ items: PersonalCredentialRecord[] }>('GET', '/personal-credentials', {
    query: { userId: id, limit: '100' },
  });
  const names = new Map(workspaces.items.map((w) => [w.id, w.name]));
  const nameOf = (workspaceId: string) => names.get(workspaceId) ?? workspaceId;
  const granted = new Set(grants.items.map((g) => g.workspaceId));
  const now = view.kit.deps.clock.now();
  return userDetailPage({
    ...frameOf(view, problem),
    person: userRow(user),
    self: user.id === view.userId,
    ...(identity === undefined ? {} : { identity }),
    grants: grants.items.map((g) => ({
      workspaceId: g.workspaceId,
      workspaceName: nameOf(g.workspaceId),
      customerData: g.customerData,
      writes: g.writes,
    })),
    otherWorkspaces: workspaces.items.filter((w) => !granted.has(w.id)).map(({ id, name }) => ({ id, name })),
    tokens: tokens.items.map((t) => tokenRow(t, user.name, names, now)),
    moreTokens: tokens.next !== undefined,
    logins: logins.items.map((l) => ({
      id: l.id,
      workspaceName: nameOf(l.workspaceId),
      createdAt: l.createdAt,
    })),
  });
}

export function peopleScreens(on: Screens): void {
  on.page('/admin', overview);
  on.page('/admin/users', (view) => users(view));
  // Before `:id`, which would take it.
  on.page('/admin/users/new', async (view) => newUser(view));
  on.page('/admin/users/:id', (view) => person(view));

  on.form(
    '/admin/users',
    async (form) => {
      const body = Object.fromEntries(
        ['name', 'email', 'role'].flatMap((name) => {
          const value = form.text(name);
          return value === undefined ? [] : [[name, value]];
        }),
      );
      const made = await form.run<UserRecord>('POST', '/users', { body });
      return done(userPath(made.id), 'created');
    },
    { again: async (form, problem) => newUser(form, problem) },
  );

  on.form(
    '/admin/users/:id',
    async (form) => {
      const id = form.param('id');
      const role = form.text('role');
      const disabled = form.text('disabled');
      if (disabled === 'true') confirmed(form);
      await form.run('PATCH', '/users/:id', {
        params: { id },
        body: {
          ...(role === undefined ? {} : { role }),
          // Anything else is sent on, for the schema to refuse.
          ...(disabled === undefined
            ? {}
            : { disabled: disabled === 'true' ? true : disabled === 'false' ? false : disabled }),
        },
      });
      return done(
        userPath(id),
        disabled === 'true' ? 'disabled' : disabled === 'false' ? 'enabled' : 'saved',
      );
    },
    { again: person },
  );

  on.form(
    '/admin/users/:id/unbind',
    async (form) => {
      confirmed(form);
      const id = form.param('id');
      await form.run('POST', '/users/:id/unbind', { params: { id } });
      return done(userPath(id), 'unbound');
    },
    { again: person },
  );

  on.form(
    '/admin/users/:id/erase',
    async (form) => {
      confirmed(form);
      await form.run('POST', '/users/:id/erase', { params: { id: form.param('id') } });
      return done('/admin/users', 'erased');
    },
    { again: person },
  );

  on.form(
    '/admin/sessions/end-all',
    async (form) => {
      confirmed(form);
      await form.run('POST', '/sessions/end-all');
      // The session that asked has ended with the others.
      return redirect('/auth/sign-in?notice=all-ended', [
        clearCookie(form.kit.sessionCookie, form.kit.secure),
      ]);
    },
    { again: users },
  );

  on.form('/admin/personal-credentials/:id/delete', async (form) => {
    confirmed(form);
    const { userId } = await form.run<{ userId: string }>('DELETE', '/personal-credentials/:id', {
      params: { id: form.param('id') },
    });
    return done(userPath(userId), 'login_deleted');
  });

  tokenScreens(on);
  auditScreens(on);
}
