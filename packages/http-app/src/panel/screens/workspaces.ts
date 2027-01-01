// SPDX-License-Identifier: Apache-2.0
// `/admin/workspaces`: the list, a new one, one workspace with its packs and extensions, and a change of extension
// shown before it is made.
import {
  type ExtensionPreview,
  extensionPreviewPage,
  quotaUsagePage,
  type WorkspaceExtensionItem,
  type WorkspaceRow,
  workspaceCreatePage,
  workspacePage,
  workspacesPage,
} from '@storeadmin-bridge/admin-ui';
import { BUILT_IN_PACKS, CORE_PACK, onPlatform, platformOf } from '@storeadmin-bridge/core';
import type {
  CredentialRecord,
  ExtensionVersionRecord,
  GrantRecord,
  StoreRecord,
  UserRecord,
  WorkspaceExtensionRecord,
  WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import type { PackSize } from '../../admin/catalogue.ts';
import type { WorkspaceUsage } from '../../admin/usage.ts';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { changedBox, confirmed, done, frameOf, listed, quotasOf } from './common.ts';

const WORKSPACES = '/admin/workspaces';
const pathOf = (id: string): string => `${WORKSPACES}/${encodeURIComponent(id)}`;

/** Beside a pack that a store on Adobe Commerce as a Cloud Service does not have (ADR-0022). */
const cloudNote = (id: string): { description?: string } =>
  BUILT_IN_PACKS.find((p) => p.id === id)?.tools.some((t) => t.needs?.some((op) => !onPlatform(op, 'saas')))
    ? { description: 'Not on Adobe Commerce as a Cloud Service.' }
    : {};

type Credential = Omit<CredentialRecord, 'sealed'>;
type Version = Omit<ExtensionVersionRecord, 'manifest'> & { readonly deployed?: boolean };
type On = WorkspaceExtensionRecord & {
  readonly code?: boolean;
  readonly pausedReason?: string;
  readonly leftOut?: string;
  readonly deployed?: { readonly version: string; readonly digest: string };
};

/** Names of the stores and credentials these workspaces use. */
async function rowsOf(view: View, workspaces: readonly WorkspaceRecord[]): Promise<WorkspaceRow[]> {
  const storeIds = new Set(workspaces.map((w) => w.storeId));
  const credentialIds = new Set(workspaces.flatMap((w) => w.credentialId ?? []));
  const stores =
    storeIds.size === 0 ? [] : (await listed<StoreRecord>(view, '/stores', { ids: storeIds })).items;
  const credentials =
    credentialIds.size === 0
      ? []
      : (await listed<Credential>(view, '/credentials', { ids: credentialIds })).items;
  return workspaces.map((w) => ({
    id: w.id,
    slug: w.slug,
    name: w.name,
    mode: w.mode,
    storeName: stores.find((s) => s.id === w.storeId)?.name ?? w.storeId,
    credentialName: credentials.find((c) => c.id === w.credentialId)?.name,
    customerData: w.customerData,
    writes: w.writes,
  }));
}

async function list(view: View): Promise<string> {
  const page = await view.run<{ items: WorkspaceRecord[]; next?: string }>('GET', '/workspaces', {
    query: { after: view.query.get('after') ?? undefined },
  });
  return workspacesPage({
    ...frameOf(view),
    rows: await rowsOf(view, page.items),
    next: page.next,
  });
}

async function newWorkspace(view: View, problem?: Problem, form?: Form): Promise<string> {
  const stores = (await listed<StoreRecord>(view, '/stores')).items;
  // The Adobe app of a store signs in for no workspace.
  const credentials = (await listed<Credential>(view, '/credentials')).items.filter(
    (c) => c.authKind !== 'ims-app',
  );
  return workspaceCreatePage({
    ...frameOf(view, problem),
    stores,
    credentials: credentials.map((c) => ({
      id: c.id,
      name: c.name,
      storeName: stores.find((s) => s.id === c.storeId)?.name ?? c.storeId,
    })),
    packs: BUILT_IN_PACKS.filter((p) => p.id !== CORE_PACK).map((p) => ({ ...p, ...cloudNote(p.id) })),
    ...(form === undefined
      ? {}
      : {
          values: {
            mode: form.text('mode') === 'personal' ? ('personal' as const) : ('shared' as const),
            credentialId: form.text('credentialId'),
            storeId: form.text('storeId'),
            slug: form.text('slug'),
            name: form.text('name'),
            storeView: form.text('storeView'),
            storeAdminUrl: form.text('storeAdminUrl'),
            packs: form.list('packs'),
            customerData: form.checked('customerData'),
            writes: form.checked('writes'),
            writesExperimental: form.checked('writesExperimental'),
            writeApproval: form.text('writeApproval'),
          },
        }),
  });
}

/** Every installed version, newest first, and what is on. */
function extensionItems(
  installed: readonly Version[],
  on: readonly On[],
  sizes: readonly PackSize[],
): WorkspaceExtensionItem[] {
  // Code that is neither on here nor deployed is nothing to choose from.
  const usable = installed.filter((v) => v.kind !== 'code' || v.deployed === true);
  const ids = [...new Set([...on, ...usable].map((v) => v.extensionId))].sort();
  return ids.map((extensionId) => {
    const versions = usable
      .filter((v) => v.extensionId === extensionId)
      .sort((a, b) => b.installedAt - a.installedAt);
    const current = on.find((e) => e.extensionId === extensionId);
    const size = sizes.find((p) => p.id === extensionId);
    const previous = versions.find((v) => v.digest === current?.previousDigest);
    const code = current?.code === true || versions.some((v) => v.kind === 'code');
    const paused =
      current?.pausedReason === undefined
        ? undefined
        : { reason: current.pausedReason, accept: current.deployed?.digest };
    return {
      ...(code ? { code } : {}),
      ...(paused === undefined ? {} : { paused }),
      ...(current?.leftOut === undefined ? {} : { leftOut: current.leftOut }),
      extensionId,
      title: versions.find((v) => v.digest === current?.digest)?.title ?? versions[0]?.title ?? extensionId,
      installed: versions.map(({ version, digest }) => ({ version, digest })),
      ...(current === undefined
        ? {}
        : {
            on: {
              version: current.version,
              digest: current.digest,
              writes: current.writes,
              // One whose names clash is left out of the list of tools.
              tools: size?.tools ?? [],
              characters: size?.characters ?? 0,
              ...(current.previousDigest === undefined
                ? {}
                : {
                    previous: {
                      version: previous?.version ?? 'unknown',
                      digest: current.previousDigest,
                    },
                  }),
            },
          }),
    };
  });
}

async function detail(view: View, id: string, problem?: Problem, typed?: Form): Promise<string> {
  const params = { id };
  const workspace = await view.run<WorkspaceRecord>('GET', '/workspaces/:id', { params });
  const catalogue = await view.run<{ characters: number; limit: number; packs: PackSize[] }>(
    'GET',
    '/workspaces/:id/catalogue',
    { params },
  );
  const on = await view.run<{ items: On[] }>('GET', '/workspaces/:id/extensions', {
    params,
  });
  const installed = await listed<Version>(view, '/extensions');
  const store = await view.run<StoreRecord>('GET', '/stores/:id', { params: { id: workspace.storeId } });
  const credentials =
    workspace.mode === 'shared'
      ? (await listed<Credential>(view, '/credentials', { query: { storeId: store.id }, pages: 1 })).items
      : [];
  const grants = await listed<GrantRecord>(view, '/grants', { query: { workspaceId: id }, pages: 1 });
  const holders = new Set(grants.items.map((g) => g.userId));
  const { items: users, more: moreUsers } = await listed<UserRecord>(view, '/users');
  const byId = new Map(users.map((u) => [u.id, u]));

  return workspacePage({
    ...frameOf(view, problem),
    workspace: {
      id: workspace.id,
      slug: workspace.slug,
      name: typed?.text('name') ?? workspace.name,
      mode: workspace.mode,
      storeName: store.name,
      credentialName: credentials.find((c) => c.id === workspace.credentialId)?.name,
      customerData: workspace.customerData,
      writes: workspace.writes,
      writesExperimental: workspace.writesExperimental,
      writeApproval: workspace.writeApproval,
      storeView: typed === undefined ? workspace.storeView : typed.text('storeView'),
      storeAdminUrl: workspace.storeAdminUrl,
      storeAdminUrlTyped: typed === undefined ? workspace.storeAdminUrl : typed.text('storeAdminUrl'),
      credentialId: workspace.credentialId,
      createdAt: workspace.createdAt,
      quotas: workspace.quotas,
    },
    credentials: credentials.filter((c) => c.authKind !== 'ims-app'),
    packs: catalogue.packs
      .filter((p) => BUILT_IN_PACKS.some((b) => b.id === p.id))
      .map((p) => ({ ...p, ...(platformOf(store.url) === 'saas' ? cloudNote(p.id) : {}) })),
    extensions: extensionItems(installed.items, on.items, catalogue.packs),
    catalogue: { characters: catalogue.characters, limit: catalogue.limit },
    people: grants.items.map((g) => ({
      userId: g.userId,
      name: byId.get(g.userId)?.name ?? g.userId,
      email: byId.get(g.userId)?.email ?? '',
      customerData: g.customerData,
      writes: g.writes,
      limited: g.storeLimit !== undefined,
    })),
    morePeople: grants.more,
    serverWrites: view.kit.deps.config.writes !== undefined,
    // With more grants than were read, somebody here may have one: their page shows it then.
    others: users
      .filter((u) => !holders.has(u.id) && u.disabledAt === undefined)
      .map((u) => ({ userId: u.id, name: u.name, email: u.email })),
    moreOthers: moreUsers,
  });
}

export function workspaceScreens(on: Screens): void {
  on.page(WORKSPACES, list);
  // Before `:id`, which would take "new" for one.
  on.page(`${WORKSPACES}/new`, (view) => newWorkspace(view));
  on.page(`${WORKSPACES}/:id`, (view) => detail(view, view.param('id')));

  on.form(
    WORKSPACES,
    async (form) => {
      const personal = form.text('mode') === 'personal';
      const made = await form.run<WorkspaceRecord>('POST', '/workspaces', {
        body: {
          slug: form.text('slug'),
          name: form.text('name'),
          ...(form.text('storeView') === undefined ? {} : { storeView: form.text('storeView') }),
          ...(form.text('storeAdminUrl') === undefined ? {} : { storeAdminUrl: form.text('storeAdminUrl') }),
          packs: form.list('packs'),
          customerData: form.checked('customerData'),
          writes: form.checked('writes'),
          writesExperimental: form.checked('writesExperimental'),
          writeApproval: form.text('writeApproval'),
          ...(personal
            ? { mode: 'personal', storeId: form.text('storeId') }
            : { credentialId: form.text('credentialId') }),
        },
      });
      return done(pathOf(made.id), 'created');
    },
    { again: (form, problem) => newWorkspace(form, problem, form) },
  );

  const again = (form: Form, problem: Problem) => detail(form, form.param('id'), problem);
  const paramsOf = (form: Form) => ({ id: form.param('id'), extensionId: form.param('extensionId') });

  on.form(
    `${WORKSPACES}/:id`,
    async (form) => {
      const credentialId = form.text('credentialId');
      const customerData = changedBox(form, 'customerData');
      const writes = changedBox(form, 'writes');
      const writesExperimental = changedBox(form, 'writesExperimental');
      // A select that was not offered or is as the page showed it says nothing.
      const writeApproval = form.text('writeApproval');
      const approvalWas = form.text('writeApprovalWas');
      // A field that was not offered or is as the page showed it says nothing.
      const storeAdminUrl = form.text('storeAdminUrl') ?? null;
      const addressWas = form.text('storeAdminUrlWas');
      await form.run('PATCH', '/workspaces/:id', {
        params: paramsOf(form),
        body: {
          ...(addressWas === undefined || storeAdminUrl === (addressWas === '-' ? null : addressWas)
            ? {}
            : { storeAdminUrl }),
          name: form.text('name'),
          storeView: form.text('storeView') ?? null,
          ...(credentialId === undefined ? {} : { credentialId }),
          ...(customerData === undefined ? {} : { customerData }),
          ...(writes === undefined ? {} : { writes }),
          ...(writesExperimental === undefined ? {} : { writesExperimental }),
          ...(writeApproval === undefined || approvalWas === undefined || writeApproval === approvalWas
            ? {}
            : { writeApproval }),
        },
      });
      return done(pathOf(form.param('id')), 'saved');
    },
    { again: (form, problem) => detail(form, form.param('id'), problem, form) },
  );

  on.form(
    `${WORKSPACES}/:id/packs`,
    async (form) => {
      await form.run('PATCH', '/workspaces/:id', {
        params: paramsOf(form),
        body: { packs: form.list('packs') },
      });
      return done(pathOf(form.param('id')), 'saved');
    },
    { again },
  );

  on.form(
    `${WORKSPACES}/:id/quotas`,
    async (form) => {
      await form.run('PATCH', '/workspaces/:id', {
        params: paramsOf(form),
        body: { quotas: quotasOf(form) },
      });
      return done(pathOf(form.param('id')), 'saved');
    },
    { again },
  );

  on.page(`${WORKSPACES}/:id/usage`, async (view) => {
    const params = { id: view.param('id') };
    const workspace = await view.run<WorkspaceRecord>('GET', '/workspaces/:id', { params });
    const usage = await view.run<WorkspaceUsage>('GET', '/workspaces/:id/usage', {
      params,
      query: { after: view.query.get('after') ?? undefined },
    });
    return quotaUsagePage({
      ...frameOf(view),
      workspace,
      rows: usage.items.map((i) => ({
        userId: i.userId,
        person: i.email ?? i.userId,
        quotas: i.quotas,
        usage: i.usage,
      })),
      next: usage.next,
      dayResetsAt: usage.dayResetsAt,
      monthResetsAt: usage.monthResetsAt,
    });
  });

  on.form(
    `${WORKSPACES}/:id/delete`,
    async (form) => {
      confirmed(form);
      await form.run('DELETE', '/workspaces/:id', { params: paramsOf(form) });
      return done(WORKSPACES, 'deleted');
    },
    { again },
  );

  on.page(`${WORKSPACES}/:id/extensions/preview`, async (view) => {
    const params = { id: view.param('id') };
    const workspace = await view.run<WorkspaceRecord>('GET', '/workspaces/:id', { params });
    const preview = await view.run<ExtensionPreview>('GET', '/workspaces/:id/extensions/preview', {
      params,
      query: { digest: view.query.get('digest') ?? undefined },
    });
    return extensionPreviewPage({ ...frameOf(view), workspace, preview });
  });

  on.form(
    `${WORKSPACES}/:id/extensions/:extensionId`,
    async (form) => {
      await form.run('PUT', '/workspaces/:id/extensions/:extensionId', {
        params: paramsOf(form),
        body: { digest: form.text('digest'), expect: form.text('expect') ?? null },
      });
      return done(pathOf(form.param('id')), 'saved');
    },
    { again },
  );

  on.form(
    `${WORKSPACES}/:id/extensions/:extensionId/writes`,
    async (form) => {
      await form.run('PUT', '/workspaces/:id/extensions/:extensionId/writes', {
        params: paramsOf(form),
        body: { digest: form.text('digest'), writes: form.text('writes') === 'on' },
      });
      return done(pathOf(form.param('id')), 'saved');
    },
    { again },
  );

  on.form(
    `${WORKSPACES}/:id/extensions/:extensionId/delete`,
    async (form) => {
      confirmed(form);
      await form.run('DELETE', '/workspaces/:id/extensions/:extensionId', { params: paramsOf(form) });
      return done(pathOf(form.param('id')), 'saved');
    },
    { again },
  );
}
