// SPDX-License-Identifier: Apache-2.0
// `/workspaces` and `/grants`: who may use which store, and how much of it. Admins manage them; only an owner switches
// customer data on or picks the credential of a workspace, and an admin changes no grant of an owner, of another admin
// or its own (ADR-0016).
import { BUILT_IN_PACKS } from '@storeadmin-bridge/core';
import type { GrantRecord, StoreLimitRecord, WorkspaceRecord } from '@storeadmin-bridge/storage';
import { catalogueChars, refuseOversize } from './catalogue.ts';
import { invalid, notFound } from './errors.ts';
import { defined, listBody, pageRequest, type Req, type Route } from './frame.ts';
import {
  GrantCreate,
  GrantPatch,
  GrantQuery,
  PACK_IDS,
  PageQuery,
  WorkspaceCreate,
  WorkspacePatch,
} from './schemas.ts';
import { managedUser } from './users.ts';

const CUSTOMER_DATA = 'switch customer data on';
const DEFAULT_PACKS = BUILT_IN_PACKS.filter((p) => p.byDefault && PACK_IDS.includes(p.id)).map((p) => p.id);

export async function workspaceOf(q: Req): Promise<WorkspaceRecord> {
  const workspace = await q.deps.storage.workspaces.get(q.id('workspace'));
  if (workspace === undefined) throw notFound('workspace');
  q.note({ targetId: workspace.id, workspaceId: workspace.id });
  return workspace;
}

async function grantOf(q: Req): Promise<GrantRecord> {
  const grant = await q.deps.storage.grants.get(q.id('grant'));
  if (grant === undefined) throw notFound('grant');
  q.note({ targetId: grant.id, workspaceId: grant.workspaceId });
  return grant;
}

/** A grant names only what the workspace has. */
async function grantable(
  q: Req,
  workspace: WorkspaceRecord,
  packs: readonly string[] | undefined,
  extensions: readonly string[] | undefined,
): Promise<void> {
  if (packs?.some((p) => !workspace.packs.includes(p)))
    throw invalid('packs', 'the workspace does not have one of these packs');
  if (extensions === undefined || extensions.length === 0) return;
  const on = (await q.deps.storage.workspaceExtensions.list(workspace.id)).map((e) => e.extensionId);
  if (extensions.some((e) => !on.includes(e)))
    throw invalid('extensions', 'one of these extensions is not on in the workspace');
}

/** From an admin "on" can only mean "as it is": it is not written, or it would undo an owner who just switched it off. */
const kept = (q: Req, customerData: boolean | undefined): boolean | undefined =>
  customerData === true && !q.isOwner ? undefined : customerData;

const sorted = (limit: StoreLimitRecord): StoreLimitRecord => ({
  websites: [...limit.websites].sort(),
  storeViews: [...limit.storeViews].sort(),
});

export function workspaceRoutes(route: Route): void {
  route('GET', '/workspaces', {}, async (q) => ({
    body: listBody(await q.deps.storage.workspaces.list(pageRequest(q.query(PageQuery)))),
  }));

  route('GET', '/workspaces/:id', {}, async (q) => ({ body: await workspaceOf(q) }));

  route('POST', '/workspaces', { action: 'workspace.create', ownerOnly: true }, async (q) => {
    const body = await q.body(WorkspaceCreate);
    const credential = await q.deps.storage.credentials.get(body.credentialId);
    if (credential === undefined) throw invalid('credentialId', 'no credential has that id');
    const packs = body.packs ?? DEFAULT_PACKS;
    refuseOversize(0, await catalogueChars(q.services, packs, []));
    const workspace = await q.deps.storage.workspaces.create(
      {
        slug: body.slug,
        name: body.name,
        storeId: credential.storeId,
        credentialId: credential.id,
        ...(body.storeView === undefined ? {} : { storeView: body.storeView }),
        packs,
        customerData: body.customerData,
      },
      q.now,
      { audit: q.audit() },
    );
    return { status: 201, body: workspace };
  });

  route('PATCH', '/workspaces/:id', { action: 'workspace.update' }, async (q) => {
    const current = await workspaceOf(q);
    const { customerData, ...body } = await q.body(WorkspacePatch);
    if (customerData === true && !current.customerData) q.requireOwner(CUSTOMER_DATA);
    // Which credential a workspace uses decides what its people reach.
    if (body.credentialId !== undefined && body.credentialId !== current.credentialId) {
      q.requireOwner('change the credential of a workspace');
      const credential = await q.deps.storage.credentials.get(body.credentialId);
      if (credential?.storeId !== current.storeId)
        throw invalid('credentialId', 'no credential of this store has that id');
    }
    if (body.packs !== undefined) {
      const on = await q.deps.storage.workspaceExtensions.list(current.id);
      refuseOversize(
        await catalogueChars(q.services, current.packs, on),
        await catalogueChars(q.services, body.packs, on),
      );
    }
    return {
      body: await q.deps.storage.workspaces.update(
        current.id,
        defined({ ...body, customerData: kept(q, customerData) }),
        { audit: q.audit() },
      ),
    };
  });

  route('DELETE', '/workspaces/:id', { action: 'workspace.delete' }, async (q) => {
    const { id } = await workspaceOf(q);
    await q.deps.storage.workspaces.delete(id, q.now, { audit: q.audit() });
    return {};
  });

  route('GET', '/grants', {}, async (q) => {
    const f = q.query(GrantQuery);
    const page = await q.deps.storage.grants.list({
      ...pageRequest(f),
      ...(f.workspaceId === undefined ? {} : { workspaceId: f.workspaceId }),
      ...(f.userId === undefined ? {} : { userId: f.userId }),
    });
    return { body: listBody(page) };
  });

  route('GET', '/grants/:id', {}, async (q) => ({ body: await grantOf(q) }));

  route('POST', '/grants', { action: 'grant.create' }, async (q) => {
    const body = await q.body(GrantCreate);
    q.note({ workspaceId: body.workspaceId });
    if (body.customerData) q.requireOwner(CUSTOMER_DATA);
    const workspace = await q.deps.storage.workspaces.get(body.workspaceId);
    if (workspace === undefined) throw invalid('workspaceId', 'no workspace has that id');
    if ((await q.deps.storage.users.get(body.userId)) === undefined)
      throw invalid('userId', 'no user has that id');
    // A first grant of one's own is allowed: it is a new one, not a wider one.
    await managedUser(q, body.userId, true);
    await grantable(q, workspace, body.packs, body.extensions);
    const grant = await q.deps.storage.grants.create(
      {
        workspaceId: workspace.id,
        userId: body.userId,
        packs: body.packs ?? workspace.packs,
        extensions: body.extensions,
        customerData: body.customerData,
        ...(body.storeLimit === undefined ? {} : { storeLimit: sorted(body.storeLimit) }),
      },
      q.now,
      { audit: q.audit() },
    );
    return { status: 201, body: grant };
  });

  route('PATCH', '/grants/:id', { action: 'grant.update' }, async (q) => {
    const current = await grantOf(q);
    const body = await q.body(GrantPatch);
    await managedUser(q, current.userId, false);
    if (body.customerData === true && !current.customerData) q.requireOwner(CUSTOMER_DATA);
    const workspace = await q.deps.storage.workspaces.get(current.workspaceId);
    if (workspace === undefined) throw notFound('workspace');
    await grantable(q, workspace, body.packs, body.extensions);
    const { storeLimit, customerData, ...rest } = body;
    // A wider limit would show the customers of more stores.
    if (storeLimit !== undefined && current.customerData && body.customerData !== false)
      q.requireOwner('change the store limit of a grant that shows customer data');
    const grant = await q.deps.storage.grants.update(
      current.id,
      {
        ...defined({ ...rest, customerData: kept(q, customerData) }),
        ...(storeLimit === undefined ? {} : { storeLimit: storeLimit === null ? null : sorted(storeLimit) }),
      },
      { audit: q.audit() },
    );
    return { body: grant };
  });

  route('DELETE', '/grants/:id', { action: 'grant.delete' }, async (q) => {
    const current = await grantOf(q);
    await managedUser(q, current.userId, false);
    await q.deps.storage.grants.delete(current.id, q.now, { audit: q.audit() });
    return {};
  });
}
