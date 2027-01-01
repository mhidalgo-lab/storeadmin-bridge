// SPDX-License-Identifier: Apache-2.0
// `/workspaces` and `/grants`: who may use which store, and how much of it. Admins manage them; only an owner switches
// customer data or changes on or picks the credential of a workspace, and an admin changes no grant of an owner, of
// another admin or its own (ADR-0016, ADR-0023).
import { BUILT_IN_PACKS, MAX_CATALOGUE_CHARS, normaliseAdminUrl } from '@storeadmin-bridge/core';
import type {
  CredentialRecord,
  GrantQuotaSettings,
  GrantRecord,
  QuotaPatch,
  QuotaSettings,
  StoreLimitRecord,
  WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import type { z } from 'zod';
import { catalogueChars, catalogueParts, refuseOversize } from './catalogue.ts';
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
import { workspaceUsage } from './usage.ts';
import { managedUser } from './users.ts';

const CUSTOMER_DATA = 'switch customer data on';
const WRITES = 'switch changes on';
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
const kept = (q: Req, on: boolean | undefined): boolean | undefined =>
  on === true && !q.isOwner ? undefined : on;

const sorted = (limit: StoreLimitRecord): StoreLimitRecord => ({
  websites: [...limit.websites].sort(),
  storeViews: [...limit.storeViews].sort(),
});

const sameLimit = (a: StoreLimitRecord | null, b: StoreLimitRecord | undefined): boolean =>
  JSON.stringify(a === null ? null : sorted(a)) === JSON.stringify(b === undefined ? null : sorted(b));

/** The Adobe app of a store is how people sign in themselves: it signs in for no workspace (ADR-0022). */
function notAnApp(credential: CredentialRecord): void {
  if (credential.authKind === 'ims-app')
    throw invalid(
      'credentialId',
      'an Adobe app is for personal workspaces: use a credential of the kind "ims"',
    );
}

/** The body changes quotas and nothing else: any other change keeps the ordinary audit name, so that nobody misses it. */
const onlyQuotas = (body: { readonly quotas?: object | undefined }): boolean =>
  Object.keys(defined(body)).length === 1 &&
  body.quotas !== undefined &&
  Object.keys(defined(body.quotas)).length > 0;

/** A quota that is not there, or lifted, is the loosest there is. */
const level = (quota: number | 'unlimited' | undefined): number =>
  typeof quota === 'number' ? quota : Number.POSITIVE_INFINITY;

/**
 * Loosening a quota is for owners (ADR-0028). What applies is the grant's own value or else the workspace's
 * (`inherited`); for a workspace's own settings there is nothing to inherit. What an admin sends unchanged is not
 * written, or it would undo an owner.
 */
function tightened<S extends GrantQuotaSettings>(
  q: Req,
  inherited: QuotaSettings | undefined,
  own: S | undefined,
  patch: QuotaPatch<S>,
): QuotaPatch<S> {
  if (q.isOwner) return patch;
  const changed = Object.entries(patch).filter(([name, value]) => {
    const field = name as keyof QuotaSettings;
    const had = own?.[field];
    if (value === (had ?? null)) return false;
    const before = level(had ?? inherited?.[field]);
    const after = level((value as number | 'unlimited' | null) ?? inherited?.[field]);
    // "unlimited" also where nothing applies yet: it would outlast a quota an owner sets later.
    if (value === 'unlimited' || after > before) q.requireOwner('raise or remove a quota');
    return true;
  });
  return Object.fromEntries(changed) as QuotaPatch<S>;
}

/** Which store a new workspace is of, and who signs in to it. */
async function signInFor(
  q: Req,
  body: z.output<typeof WorkspaceCreate>,
): Promise<Pick<WorkspaceRecord, 'mode' | 'storeId' | 'credentialId'>> {
  if (body.mode === 'personal') {
    if ((await q.deps.storage.stores.get(body.storeId)) === undefined)
      throw invalid('storeId', 'no store has that id');
    return { mode: 'personal', storeId: body.storeId };
  }
  const credential = await q.deps.storage.credentials.get(body.credentialId);
  if (credential === undefined) throw invalid('credentialId', 'no credential has that id');
  notAnApp(credential);
  return { mode: 'shared', storeId: credential.storeId, credentialId: credential.id };
}

/** The address as it is kept. People click on links built from it, so it is held to what a store address is. */
function adminAddress(q: Req, written: string): string {
  const got = normaliseAdminUrl(written);
  if ('problem' in got) throw invalid('storeAdminUrl', got.problem);
  if (!q.deps.config.testMode && !got.url.startsWith('https:'))
    throw invalid('storeAdminUrl', 'must start with https://');
  return got.url;
}

/** What gives people more than they had needs an owner who signed in a moment ago. */
function wider(q: Req, what: string): void {
  q.requireOwner(what);
  q.requireRecent();
}

export function workspaceRoutes(route: Route): void {
  route('GET', '/workspaces', {}, async (q) => ({
    body: listBody(await q.deps.storage.workspaces.list(pageRequest(q.query(PageQuery)))),
  }));

  route('GET', '/workspaces/:id', {}, async (q) => ({ body: await workspaceOf(q) }));

  route('GET', '/workspaces/:id/catalogue', {}, async (q) => {
    const workspace = await workspaceOf(q);
    const on = await q.deps.storage.workspaceExtensions.list(workspace.id);
    return {
      body: {
        characters: await catalogueChars(q.services, workspace.packs, on),
        limit: MAX_CATALOGUE_CHARS,
        packs: await catalogueParts(q.services, workspace.packs, on),
      },
    };
  });

  route('GET', '/workspaces/:id/usage', {}, async (q) => ({ body: await workspaceUsage(q) }));

  route('POST', '/workspaces', { action: 'workspace.create', ownerOnly: true }, async (q) => {
    const body = await q.body(WorkspaceCreate);
    if (body.customerData || body.writes || body.writesExperimental || body.writeApproval === 'client')
      q.requireRecent();
    // Also for the address of the Admin: people click on the links.
    if (body.storeAdminUrl !== undefined) q.requireRecent();
    const storeAdminUrl = body.storeAdminUrl === undefined ? undefined : adminAddress(q, body.storeAdminUrl);
    const signIn = await signInFor(q, body);
    const packs = body.packs ?? DEFAULT_PACKS;
    refuseOversize(0, await catalogueChars(q.services, packs, []));
    const workspace = await q.deps.storage.workspaces.create(
      {
        slug: body.slug,
        name: body.name,
        ...signIn,
        ...(body.storeView === undefined ? {} : { storeView: body.storeView }),
        ...(storeAdminUrl === undefined ? {} : { storeAdminUrl }),
        packs,
        customerData: body.customerData,
        writes: body.writes,
        writesExperimental: body.writesExperimental,
        writeApproval: body.writeApproval,
        ...(body.quotas === undefined ? {} : { quotas: defined(body.quotas) }),
      },
      q.now,
      { audit: q.audit() },
    );
    return { status: 201, body: workspace };
  });

  route('PATCH', '/workspaces/:id', { action: 'workspace.update' }, async (q) => {
    const current = await workspaceOf(q);
    const sent = await q.body(WorkspacePatch);
    const { customerData, writes, writesExperimental, writeApproval, quotas, storeAdminUrl, ...body } = sent;
    const address = typeof storeAdminUrl === 'string' ? adminAddress(q, storeAdminUrl) : storeAdminUrl;
    // Also to take it away: only an owner says where the links of a workspace go.
    const moved = address !== undefined && address !== (current.storeAdminUrl ?? null);
    if (moved) {
      q.requireOwner('change the address of the Admin of a workspace');
      q.requireRecent();
    }
    if (customerData === true && !current.customerData) wider(q, CUSTOMER_DATA);
    if (writes === true && current.writes !== true) wider(q, WRITES);
    if (writesExperimental === true && current.writesExperimental !== true)
      wider(q, 'switch changes on the Cloud Service on');
    if (writeApproval === 'client' && current.writeApproval !== 'client')
      wider(q, 'let clients approve changes');
    // Which credential a workspace uses decides what its people reach.
    if (body.credentialId !== undefined && body.credentialId !== current.credentialId) {
      if (current.mode === 'personal')
        throw invalid('credentialId', 'each person of this workspace has their own login');
      q.requireOwner('change the credential of a workspace');
      q.requireRecent();
      const credential = await q.deps.storage.credentials.get(body.credentialId);
      if (credential?.storeId !== current.storeId)
        throw invalid('credentialId', 'no credential of this store has that id');
      notAnApp(credential);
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
        defined({
          ...body,
          storeAdminUrl: moved ? address : undefined,
          customerData: kept(q, customerData),
          writes: kept(q, writes),
          writesExperimental: kept(q, writesExperimental),
          // The same for the loose policy: from an admin it can only mean "as it is".
          writeApproval: writeApproval === 'client' && !q.isOwner ? undefined : writeApproval,
          quotas: quotas === undefined ? undefined : tightened(q, undefined, current.quotas, defined(quotas)),
        }),
        {
          audit: q.audit(onlyQuotas(sent) ? { action: 'workspace.quotas' } : {}),
          // One step with the check above: an owner who lowers meanwhile is not undone.
          ...(quotas === undefined || q.isOwner ? {} : { ifQuotas: { workspace: current.quotas } }),
        },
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
    if (body.customerData) wider(q, CUSTOMER_DATA);
    if (body.writes) wider(q, WRITES);
    const workspace = await q.deps.storage.workspaces.get(body.workspaceId);
    if (workspace === undefined) throw invalid('workspaceId', 'no workspace has that id');
    if ((await q.deps.storage.users.get(body.userId)) === undefined)
      throw invalid('userId', 'no user has that id');
    // A first grant of one's own is allowed: it is a new one, not a wider one.
    await managedUser(q, body.userId, true);
    // A quota of one's own grant would lift that of the workspace.
    if (body.userId === q.actor.user.id && Object.keys(defined(body.quotas ?? {})).length > 0)
      q.requireOwner('set the quotas of their own access');
    await grantable(q, workspace, body.packs, body.extensions);
    // A grant made again continues with the own quotas it had, so for an admin these fields are a change of it.
    const removed = await q.deps.storage.grants.removedQuotas(workspace.id, body.userId);
    const quotas =
      body.quotas === undefined ? undefined : tightened(q, workspace.quotas, removed, defined(body.quotas));
    const grant = await q.deps.storage.grants.create(
      {
        workspaceId: workspace.id,
        userId: body.userId,
        packs: body.packs ?? workspace.packs,
        extensions: body.extensions,
        customerData: body.customerData,
        writes: body.writes,
        ...(body.storeLimit === undefined ? {} : { storeLimit: sorted(body.storeLimit) }),
        ...(quotas === undefined ? {} : { quotas: quotas as GrantQuotaSettings }),
      },
      q.now,
      { audit: q.audit(), ...(q.isOwner ? {} : { ifQuotas: { workspace: workspace.quotas, removed } }) },
    );
    return { status: 201, body: grant };
  });

  route('PATCH', '/grants/:id', { action: 'grant.update' }, async (q) => {
    const current = await grantOf(q);
    const body = await q.body(GrantPatch);
    await managedUser(q, current.userId, false);
    if (body.customerData === true && !current.customerData) wider(q, CUSTOMER_DATA);
    if (body.writes === true && current.writes !== true) wider(q, WRITES);
    const workspace = await q.deps.storage.workspaces.get(current.workspaceId);
    if (workspace === undefined) throw notFound('workspace');
    await grantable(q, workspace, body.packs, body.extensions);
    const { storeLimit, customerData, writes, quotas, ...rest } = body;
    // A wider limit would show the customers of more stores, or let changes reach more of them.
    if (storeLimit !== undefined && !sameLimit(storeLimit, current.storeLimit)) {
      if (current.customerData && customerData !== false)
        wider(q, 'change the store limit of a grant that shows customer data');
      if (current.writes === true && writes !== false)
        wider(q, 'change the store limit of a grant that may propose changes');
    }
    const grant = await q.deps.storage.grants.update(
      current.id,
      {
        ...defined({ ...rest, customerData: kept(q, customerData), writes: kept(q, writes) }),
        ...(storeLimit === undefined ? {} : { storeLimit: storeLimit === null ? null : sorted(storeLimit) }),
        ...(quotas === undefined
          ? {}
          : { quotas: tightened(q, workspace.quotas, current.quotas, defined(quotas)) }),
      },
      {
        audit: q.audit(onlyQuotas(body) ? { action: 'grant.quotas' } : {}),
        ...(quotas === undefined || q.isOwner
          ? {}
          : { ifQuotas: { workspace: workspace.quotas, grant: current.quotas } }),
      },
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
