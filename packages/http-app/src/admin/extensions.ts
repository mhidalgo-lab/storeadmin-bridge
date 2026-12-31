// SPDX-License-Identifier: Apache-2.0
// Installed extensions (owners only) and which version of one a workspace runs (admins). Installing turns nothing on; a
// change of a workspace names the digest it wants and the one it expects, never "latest" (ADR-0003, ADR-0016).
import {
  builtInRegistry,
  catalogueSize,
  type Extension,
  extensionPack,
  forTerminal,
  MAX_CATALOGUE_CHARS,
  parseExtension,
} from '@storeadmin-bridge/core';
import type { ExtensionVersionRecord, WorkspaceExtensionRecord } from '@storeadmin-bridge/storage';
import { catalogueChars, type Pinned, refuseOversize } from './catalogue.ts';
import { customerFields, diffExtensions, inspection } from './diff.ts';
import { ApiError, conflict, invalid, notFound } from './errors.ts';
import { listBody, pageRequest, type Req, type Route } from './frame.ts';
import {
  Digest,
  ExtensionInstall,
  ExtensionQuery,
  ExtensionReview,
  ExtensionSet,
  ExtensionWrites,
  PreviewQuery,
} from './schemas.ts';
import { workspaceOf } from './workspaces.ts';

const about = (v: Pick<ExtensionVersionRecord, 'extensionId' | 'version' | 'digest'>) => ({
  extensionId: v.extensionId,
  extensionVersion: v.version,
  extensionDigest: v.digest,
});

async function versionOf(q: Req, digest: string): Promise<ExtensionVersionRecord> {
  const record = await q.deps.storage.extensions.byDigest(digest);
  if (record === undefined) throw notFound('installed extension version');
  return record;
}

/** The stored text must still be the reviewed one, and accepted by this server. */
async function load(record: ExtensionVersionRecord): Promise<Extension> {
  const { extension } = await parseExtension(record.manifest);
  if (extension === undefined || extension.digest !== record.digest)
    throw conflict(
      'This version cannot be loaded by this server.',
      'Install a version that "extension check" accepts.',
    );
  return extension;
}

const pathDigest = (q: Req): string => {
  const parsed = Digest.safeParse(q.param('digest'));
  if (!parsed.success) throw notFound('installed extension version');
  return parsed.data;
};

/** The pinned versions of a workspace with this one in place of what it has. */
const withVersion = (on: readonly WorkspaceExtensionRecord[], v: ExtensionVersionRecord): Pinned[] => [
  ...on.filter((e) => e.extensionId !== v.extensionId),
  { extensionId: v.extensionId, digest: v.digest },
];

/** What can be installed, or why not. */
async function accepted(manifest: string): Promise<{ extension: Extension; warnings: readonly string[] }> {
  const { extension, errors, warnings } = await parseExtension(manifest);
  const refuse = (problems: readonly string[]) =>
    new ApiError(422, 'SAB_INPUT_INVALID', 'The manifest is not accepted.', {
      hint: '"storeadmin-bridge extension check" shows the same findings.',
      // They quote the manifest, which may be hostile, and a person reads them.
      fields: { errors: problems.map(forTerminal), warnings: warnings.map(forTerminal) },
    });
  if (extension === undefined) throw refuse(errors);
  try {
    // Finds a name that is taken.
    builtInRegistry().registerPack(extensionPack(extension));
  } catch (error) {
    throw refuse([(error as Error).message]);
  }
  return { extension, warnings: warnings.map(forTerminal) };
}

/** Everything a person reads before they install a manifest, and what is new since the newest installed version. */
async function review(q: Req): Promise<object> {
  const { extension, warnings } = await accepted((await q.body(ExtensionReview)).manifest);
  const { extensions } = q.deps.storage;
  const { id, version, title } = extension.manifest;
  const versions = (await extensions.list({ extensionId: id, limit: 100 })).items;
  const newest = [...versions].sort((a, b) => b.installedAt - a.installedAt)[0];
  const record = newest === undefined ? undefined : await versionOf(q, newest.digest);
  // One this server can no longer load leaves nothing to compare with.
  const before = record === undefined ? undefined : await load(record).catch(() => undefined);
  return {
    extensionId: id,
    version,
    title,
    digest: extension.digest,
    installed: (await extensions.byDigest(extension.digest)) !== undefined,
    ...inspection(extension),
    characters: catalogueSize(extensionPack(extension).tools),
    warnings,
    ...(record === undefined || before === undefined
      ? {}
      : {
          from: { version: record.version, digest: record.digest },
          changes: diffExtensions(before, extension),
        }),
  };
}

async function install(q: Req): Promise<object> {
  const { manifest, digest } = await q.body(ExtensionInstall);
  const { extension, warnings } = await accepted(manifest);
  if (digest !== undefined && digest !== extension.digest)
    throw conflict('This is not the text that was reviewed.', 'Review it again.');
  const { id, version, title } = extension.manifest;
  const value = { extensionId: id, version, digest: extension.digest };
  q.note(about(value));
  const { manifest: _text, ...record } = await q.deps.storage.extensions.install(
    { ...value, title, manifest, installedBy: q.actor.user.id },
    q.now,
    { audit: q.audit() },
  );
  return { ...record, warnings };
}

export function extensionRoutes(route: Route): void {
  route('GET', '/extensions', {}, async (q) => {
    const f = q.query(ExtensionQuery);
    const page = await q.deps.storage.extensions.list({
      ...pageRequest(f),
      ...(f.extensionId === undefined ? {} : { extensionId: f.extensionId }),
    });
    return { body: listBody(page) };
  });

  route('GET', '/extensions/:digest', {}, async (q) => {
    const record = await versionOf(q, pathDigest(q));
    const extension = await load(record);
    return {
      body: {
        ...record,
        ...inspection(extension),
        characters: catalogueSize(extensionPack(extension).tools),
        warnings: (await parseExtension(record.manifest)).warnings.map(forTerminal),
        usedIn: await q.deps.storage.workspaceExtensions.byDigest(record.digest),
      },
    };
  });

  route('POST', '/extensions/review', { ownerOnly: true }, async (q) => ({ body: await review(q) }));

  route('POST', '/extensions', { action: 'extension.install', ownerOnly: true, recent: true }, async (q) => ({
    status: 201,
    body: await install(q),
  }));

  route(
    'DELETE',
    '/extensions/:digest',
    { action: 'extension.uninstall', ownerOnly: true, recent: true },
    async (q) => {
      const record = await versionOf(q, pathDigest(q));
      q.note(about(record));
      await q.deps.storage.extensions.uninstall(record.digest, { audit: q.audit() });
      return {};
    },
  );

  route('GET', '/workspaces/:id/extensions', {}, async (q) => {
    const { id } = await workspaceOf(q);
    return { body: { items: await q.deps.storage.workspaceExtensions.list(id) } };
  });

  // What a grant of customer data would show of each extension that is on.
  route('GET', '/workspaces/:id/customer-fields', {}, async (q) => {
    const { id } = await workspaceOf(q);
    const on = await q.deps.storage.workspaceExtensions.list(id);
    const records = await q.deps.storage.extensions.byDigests(on.map((e) => e.digest));
    const items = await Promise.all(
      on.map(async ({ extensionId, digest }) => {
        const record = records.find((r) => r.digest === digest);
        // One this server cannot load has no tools, so it shows nothing.
        const extension = record && (await load(record).catch(() => undefined));
        return {
          extensionId,
          title: record?.title ?? extensionId,
          personalData: extension === undefined ? [] : customerFields(extension.manifest),
        };
      }),
    );
    return { body: { items } };
  });

  route('GET', '/workspaces/:id/extensions/preview', {}, async (q) => {
    const workspace = await workspaceOf(q);
    const record = await versionOf(q, q.query(PreviewQuery).digest);
    const next = await load(record);
    const on = await q.deps.storage.workspaceExtensions.list(workspace.id);
    const current = on.find((e) => e.extensionId === record.extensionId);
    const from = current === undefined ? undefined : await versionOf(q, current.digest);
    return {
      body: {
        extensionId: record.extensionId,
        ...(from === undefined ? {} : { from: { version: from.version, digest: from.digest } }),
        to: { version: record.version, digest: record.digest, title: record.title },
        ...diffExtensions(from === undefined ? undefined : await load(from), next),
        catalogue: {
          before: await catalogueChars(q.services, workspace.packs, on),
          after: await catalogueChars(q.services, workspace.packs, withVersion(on, record)),
          limit: MAX_CATALOGUE_CHARS,
        },
      },
    };
  });

  // Switches it on, moves it to another installed version, or back to the one before.
  route('PUT', '/workspaces/:id/extensions/:extensionId', { action: 'extension.update' }, async (q) => {
    const workspace = await workspaceOf(q);
    const body = await q.body(ExtensionSet);
    const record = await versionOf(q, body.digest);
    if (record.extensionId !== q.param('extensionId'))
      throw invalid('digest', 'it is a version of another extension');
    const on = await q.deps.storage.workspaceExtensions.list(workspace.id);
    const current = on.find((e) => e.extensionId === record.extensionId);
    q.note({
      ...about(record),
      ...(current === undefined ? {} : { previousDigest: current.digest }),
      action:
        current === undefined
          ? 'extension.enable'
          : current.previousDigest === record.digest
            ? 'extension.rollback'
            : 'extension.update',
    });
    if ((current?.digest ?? null) !== body.expect)
      throw conflict('The extension changed since it was read.', 'Read it again, then repeat the change.');
    if (current?.digest === record.digest)
      throw conflict('The workspace already has this version.', 'Nothing is to be done.');
    await load(record);
    const next = withVersion(on, record);
    // A version whose names clash with another extension is left out of the registry. One that was left out before does
    // not stand in the way of the others.
    const before = await q.services.registries.for(on);
    const registry = await q.services.registries.for(next);
    if (
      next.some(
        ({ extensionId: id }) =>
          registry.pack(id) === undefined && (id === record.extensionId || before.pack(id) !== undefined),
      )
    )
      throw conflict(
        'Its tools cannot be offered next to what this workspace has.',
        'Switch off the other extension first.',
      );
    refuseOversize(
      await catalogueChars(q.services, workspace.packs, on),
      await catalogueChars(q.services, workspace.packs, next),
    );
    const set = await q.deps.storage.workspaceExtensions.set(
      { workspaceId: workspace.id, digest: record.digest, expect: body.expect },
      q.now,
      { audit: q.audit() },
    );
    return { body: set };
  });

  // Whether its changes may be proposed here: off for every new version (ADR-0023).
  route(
    'PUT',
    '/workspaces/:id/extensions/:extensionId/writes',
    { action: 'extension.writes' },
    async (q) => {
      const { id } = await workspaceOf(q);
      const body = await q.body(ExtensionWrites);
      const on = await q.deps.storage.workspaceExtensions.list(id);
      const current = on.find((e) => e.extensionId === q.param('extensionId'));
      if (current === undefined) throw notFound('extension on this workspace');
      q.note(about(current));
      if (body.writes && current.writes !== true) {
        q.requireOwner('allow the changes of an extension');
        q.requireRecent();
      }
      if (body.digest !== current.digest)
        throw conflict('The extension changed since it was read.', 'Read it again, then repeat the change.');
      // From an admin "on" can only mean "as it is".
      if (body.writes && !q.isOwner) return { body: current };
      return {
        body: await q.deps.storage.workspaceExtensions.setWrites(
          { workspaceId: id, extensionId: current.extensionId, digest: body.digest, writes: body.writes },
          { audit: q.audit() },
        ),
      };
    },
  );

  route('DELETE', '/workspaces/:id/extensions/:extensionId', { action: 'extension.disable' }, async (q) => {
    const { id } = await workspaceOf(q);
    const on = await q.deps.storage.workspaceExtensions.list(id);
    const current = on.find((e) => e.extensionId === q.param('extensionId'));
    if (current === undefined) throw notFound('extension on this workspace');
    q.note({
      ...about(current),
      ...(current.previousDigest === undefined ? {} : { previousDigest: current.previousDigest }),
    });
    // Taken from every grant of the workspace too: switching it on again gives it to nobody.
    await q.deps.storage.workspaceExtensions.remove(id, current.extensionId, { audit: q.audit() });
    return {};
  });
}
