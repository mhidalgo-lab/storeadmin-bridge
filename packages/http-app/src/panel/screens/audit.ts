// SPDX-License-Identifier: Apache-2.0
// `/admin/audit`: the filters are in the address, so that a page of it can be passed on.
import { auditPage } from '@storeadmin-bridge/admin-ui';
import type { AuditRecord, UserRecord, WorkspaceRecord } from '@storeadmin-bridge/storage';
import { ApiError, invalid } from '../../admin/errors.ts';
import type { Problem, Screens, View } from '../frame.ts';
import { html } from '../http.ts';
import { after, frameOf, listed } from './common.ts';

/** The start of that day in UTC, as the API takes it. */
function sinceOf(date: string | undefined): string | undefined {
  if (date === undefined) return undefined;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
  if (!Number.isFinite(at) || at < 0) throw invalid('since', 'must be a date');
  return String(at);
}

async function audit(view: View): Promise<Response> {
  const given = (name: string) => view.query.get(name)?.trim() || undefined;
  const filters = Object.fromEntries(
    (['workspace', 'user', 'extension', 'since'] as const).flatMap((name) => {
      const value = given(name);
      return value === undefined ? [] : [[name, value]];
    }),
  ) as Partial<Record<'workspace' | 'user' | 'extension' | 'since', string>>;
  let page: { items: AuditRecord[]; next?: string } = { items: [] };
  let problem: Problem | undefined;
  try {
    page = await view.run('GET', '/audit', {
      query: { ...filters, since: sinceOf(filters.since), after: after(view) },
    });
  } catch (e) {
    // A filter that is not valid is for the person to correct, on the page with the form.
    if (!(e instanceof ApiError) || e.status >= 500) throw e;
    problem = { status: e.status, code: e.code, message: e.message };
  }
  const people = (await listed<UserRecord>(view, '/users', { pages: 2 })).items.map(({ id, name }) => ({
    id,
    name,
  }));
  const workspaces = (await listed<WorkspaceRecord>(view, '/workspaces', { pages: 2 })).items.map(
    ({ id, name }) => ({ id, name }),
  );
  const users = new Map(people.map((p) => [p.id, p.name]));
  const names = new Map(workspaces.map((w) => [w.id, w.name]));
  const body = auditPage({
    ...frameOf(view, problem),
    rows: page.items.map(({ userId, workspaceId, requestId: _r, ...row }) => ({
      ...row,
      ...(userId === undefined ? {} : { user: { id: userId, name: users.get(userId) } }),
      ...(workspaceId === undefined ? {} : { workspace: { id: workspaceId, name: names.get(workspaceId) } }),
    })),
    filters,
    workspaces,
    people,
    next: page.next,
  });
  return html(body, problem?.status ?? 200);
}

export function auditScreens(on: Screens): void {
  on.page('/admin/audit', audit);
}
