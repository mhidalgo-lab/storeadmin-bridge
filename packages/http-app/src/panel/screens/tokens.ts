// SPDX-License-Identifier: Apache-2.0
// `/admin/tokens...`. The text of a new token is in the answer of the POST that made it, and nowhere else.
import { type TokenRow, tokenCreatedPage, tokenCreatePage, tokensPage } from '@storeadmin-bridge/admin-ui';
import type { TokenRecord, UserRecord, WorkspaceRecord } from '@storeadmin-bridge/storage';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { html } from '../http.ts';
import { after, confirmed, done, frameOf, listed, tokenStatus, wholeNumber } from './common.ts';

export function tokenRow(
  token: TokenRecord,
  userName: string,
  workspaces: ReadonlyMap<string, string>,
  now: number,
): TokenRow {
  const { id, kind, name, userId, workspaceId, createdAt, expiresAt, lastUsedAt } = token;
  const workspaceName = workspaces.get(workspaceId ?? '');
  return {
    id,
    kind,
    name,
    userId,
    userName,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(workspaceName === undefined ? {} : { workspaceName }),
    createdAt,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    status: tokenStatus(token, now),
    ...(token.oauthClientId === undefined ? {} : { app: true }),
  };
}

/** Everybody and every workspace, for the choices of a form and the names of rows: a few lists, not one per row. */
async function choices(view: View) {
  const people = (await listed<UserRecord>(view, '/users', { pages: 2 })).items;
  const workspaces = (await listed<WorkspaceRecord>(view, '/workspaces', { pages: 2 })).items;
  return {
    people: people.map(({ id, name, email }) => ({ id, name, email })),
    workspaces: workspaces.map(({ id, name }) => ({ id, name })),
  };
}

async function tokens(view: View, problem?: Problem): Promise<string> {
  // A filter left at "any" is sent empty.
  const given = (name: string) => (problem === undefined ? view.query.get(name) || undefined : undefined);
  const filters = { userId: given('userId'), workspaceId: given('workspaceId'), kind: given('kind') };
  const page = await view.run<{ items: TokenRecord[]; next?: string }>('GET', '/tokens', {
    query: { ...filters, after: problem === undefined ? after(view) : undefined },
  });
  const { people, workspaces } = await choices(view);
  const users = new Map(people.map((p) => [p.id, p.name]));
  const names = new Map(workspaces.map((w) => [w.id, w.name]));
  const now = view.kit.deps.clock.now();
  const { userId, workspaceId, kind } = filters;
  return tokensPage({
    ...frameOf(view, problem),
    rows: page.items.map((t) => tokenRow(t, users.get(t.userId) ?? t.userId, names, now)),
    filters: {
      ...(userId === undefined ? {} : { userId }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(kind === 'device' || kind === 'admin' ? { kind } : {}),
    },
    people,
    workspaces,
    next: page.next,
  });
}

const FIELDS = ['kind', 'userId', 'workspaceId', 'name', 'expiresInDays'] as const;

/** The fields that were filled in, as typed. */
function typed(form: Form): Partial<Record<(typeof FIELDS)[number], string>> {
  return Object.fromEntries(
    FIELDS.flatMap((name) => {
      const value = form.text(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

async function create(view: View, values: Record<string, string>, problem?: Problem): Promise<string> {
  const { kind, ...rest } = values;
  return tokenCreatePage({
    ...frameOf(view, problem),
    ...(await choices(view)),
    values: { ...rest, ...(kind === 'device' || kind === 'admin' ? { kind } : {}) },
  });
}

export function tokenScreens(on: Screens): void {
  on.page('/admin/tokens', (view) => tokens(view));

  on.page('/admin/tokens/new', (view) => {
    const userId = view.query.get('userId');
    return create(view, userId === null ? {} : { userId });
  });

  on.form(
    '/admin/tokens',
    async (form) => {
      const days = wholeNumber(form, 'expiresInDays');
      const made = await form.run<{ token: string; name: string }>('POST', '/tokens', {
        body: { ...typed(form), ...(days === undefined ? {} : { expiresInDays: days }) },
      });
      return html(tokenCreatedPage({ ...frameOf(form), token: made.token, name: made.name }));
    },
    { again: (form, problem) => create(form, typed(form), problem) },
  );

  on.form(
    '/admin/tokens/:id/revoke',
    async (form) => {
      confirmed(form);
      await form.run('POST', '/tokens/:id/revoke', { params: { id: form.param('id') } });
      return done('/admin/tokens', 'revoked');
    },
    { again: tokens },
  );
}
