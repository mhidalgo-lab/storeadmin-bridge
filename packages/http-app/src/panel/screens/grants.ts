// SPDX-License-Identifier: Apache-2.0
// What one person gets in one workspace: `/admin/workspaces/:id/grants/:userId`, with the forms of `/admin/grants`.
import { type GrantProps, grantPage } from '@storeadmin-bridge/admin-ui';
import { BUILT_IN_PACKS } from '@storeadmin-bridge/core';
import type { GrantRecord, UserRecord, WorkspaceRecord } from '@storeadmin-bridge/storage';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { changedBox, confirmed, done, frameOf, quotasOf } from './common.ts';

const GRANTS = '/admin/grants';
const workspacePath = (id: string): string => `/admin/workspaces/${encodeURIComponent(id)}`;
const pagePath = (workspaceId: string, userId: string): string =>
  `${workspacePath(workspaceId)}/grants/${encodeURIComponent(userId)}`;

const codes = (form: Form, name: string): string[] =>
  form
    .list(name)
    .map((c) => c.trim())
    .filter((c) => c !== '');

/** Undefined when the form did not offer the limit; null: the whole store. */
function limitOf(form: Form): { websites: string[]; storeViews: string[] } | null | undefined {
  if (form.text('storeLimit') !== 'edit') return undefined;
  const limit = { websites: codes(form, 'websites'), storeViews: codes(form, 'storeViews') };
  return limit.websites.length + limit.storeViews.length === 0 ? null : limit;
}

async function page(
  view: View,
  workspaceId: string,
  userId: string,
  problem?: Problem,
  typed?: Form,
): Promise<string> {
  const params = { id: workspaceId };
  const workspace = await view.run<WorkspaceRecord>('GET', '/workspaces/:id', { params });
  const person = await view.run<UserRecord>('GET', '/users/:id', { params: { id: userId } });
  const grants = await view.run<{ items: GrantRecord[] }>('GET', '/grants', {
    query: { workspaceId, userId },
  });
  const extensions = await view.run<{ items: GrantProps['extensions'][number][] }>(
    'GET',
    '/workspaces/:id/customer-fields',
    { params },
  );
  const grant = grants.items[0];
  const owner = view.viewer.role === 'owner';
  const limit = typed === undefined ? undefined : limitOf(typed);
  return grantPage({
    ...frameOf(view, problem),
    workspace,
    person,
    grant,
    packs: BUILT_IN_PACKS.filter((p) => workspace.packs.includes(p.id)),
    extensions: extensions.items,
    // A first grant of one's own is allowed: it is a new one, not a wider one (as the operation has it).
    canEdit: owner || person.role === 'member' || (grant === undefined && person.id === view.userId),
    ...(typed === undefined
      ? {}
      : {
          values: {
            packs: typed.list('packs'),
            extensions: typed.list('extensions'),
            customerData: typed.checked('customerData'),
            writes: typed.checked('writes'),
            ...(limit ? { storeLimit: limit } : {}),
          },
        }),
  });
}

export function grantScreens(on: Screens): void {
  on.page('/admin/workspaces/:id/grants/:userId', (view) =>
    page(view, view.param('id'), view.param('userId')),
  );

  on.form(
    GRANTS,
    async (form) => {
      const workspaceId = form.text('workspaceId') ?? '';
      const userId = form.text('userId') ?? '';
      const storeLimit = limitOf(form);
      await form.run('POST', '/grants', {
        body: {
          workspaceId,
          userId,
          packs: form.list('packs'),
          extensions: form.list('extensions'),
          customerData: form.checked('customerData'),
          writes: form.checked('writes'),
          ...(storeLimit ? { storeLimit } : {}),
        },
      });
      return done(pagePath(workspaceId, userId), 'created');
    },
    {
      again: (form, problem) =>
        page(form, form.text('workspaceId') ?? '', form.text('userId') ?? '', problem, form),
    },
  );

  const current = (form: Form) =>
    form.run<GrantRecord>('GET', '/grants/:id', { params: { id: form.param('id') } });
  const again = async (form: Form, problem: Problem) => {
    const grant = await current(form);
    return page(form, grant.workspaceId, grant.userId, problem, form);
  };

  on.form(
    `${GRANTS}/:id`,
    async (form) => {
      const grant = await current(form);
      const storeLimit = limitOf(form);
      const customerData = changedBox(form, 'customerData');
      const writes = changedBox(form, 'writes');
      await form.run('PATCH', '/grants/:id', {
        params: { id: grant.id },
        body: {
          packs: form.list('packs'),
          extensions: form.list('extensions'),
          ...(customerData === undefined ? {} : { customerData }),
          ...(writes === undefined ? {} : { writes }),
          ...(storeLimit === undefined ? {} : { storeLimit }),
        },
      });
      return done(pagePath(grant.workspaceId, grant.userId), 'saved');
    },
    { again },
  );

  on.form(
    `${GRANTS}/:id/quotas`,
    async (form) => {
      const grant = await current(form);
      await form.run('PATCH', '/grants/:id', { params: { id: grant.id }, body: { quotas: quotasOf(form) } });
      return done(pagePath(grant.workspaceId, grant.userId), 'saved');
    },
    {
      again: async (form, problem) => {
        const grant = await current(form);
        return page(form, grant.workspaceId, grant.userId, problem);
      },
    },
  );

  on.form(
    `${GRANTS}/:id/delete`,
    async (form) => {
      const grant = await current(form);
      confirmed(form);
      await form.run('DELETE', '/grants/:id', { params: { id: grant.id } });
      return done(workspacePath(grant.workspaceId), 'deleted');
    },
    {
      again: async (form, problem) => {
        const grant = await current(form);
        return page(form, grant.workspaceId, grant.userId, problem);
      },
    },
  );
}
