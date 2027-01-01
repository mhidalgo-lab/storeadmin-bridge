// SPDX-License-Identifier: Apache-2.0
// Installed extensions (owners only) and which version of one a workspace runs (admins). Installing turns nothing on; a
// change of a workspace names the digest it wants and the one it expects, never "latest" (ADR-0003, ADR-0016).
import {
  builtInRegistry,
  type CodeExtension,
  catalogueSize,
  codeExtensionPack,
  type Extension,
  extensionPack,
  forTerminal,
  MAX_CATALOGUE_CHARS,
  parseExtension,
} from '@storeadmin-bridge/core';
import type { ExtensionVersionRecord, WorkspaceExtensionRecord } from '@storeadmin-bridge/storage';
import { deployedCode } from '../code.ts';
import { catalogueChars, type Pinned, refuseOversize } from './catalogue.ts';
import {
  CODE_WARNING,
  codeCustomerFields,
  codeInspection,
  codePackOf,
  declarationOf,
  diffCode,
  PAUSED,
  pinnedState,
} from './code.ts';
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

/** The deployed extension of a recorded code version: a workspace takes no other one. */
function asDeployed(q: Req, record: ExtensionVersionRecord): CodeExtension {
  const found = deployedCode(q.deps, record.extensionId);
  if (found?.digest !== record.digest)
    throw conflict(
      'This is not what this server has deployed.',
      'Read the extension of the workspace again: the deployment may have changed, or does not include it.',
    );
  return found;
}

const codeIdTaken = (id: string) =>
  conflict(
    `"${id}" is the id of a code extension of this server, which only a deployment changes.`,
    'Give the manifest another id.',
  );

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
  if (deployedCode(q.deps, id) !== undefined || versions.some((v) => v.kind === 'code'))
    throw codeIdTaken(id);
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
  // The database refuses an id it has recorded as code; this one also before it has.
  if (deployedCode(q.deps, id) !== undefined) throw codeIdTaken(id);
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
    const items = page.items.map((v) => {
      if (v.kind !== 'code') return v;
      const found = deployedCode(q.deps, v.extensionId);
      return found?.digest === v.digest
        ? { ...v, version: found.declaration.version, deployed: true }
        : { ...v, deployed: false };
    });
    return { body: listBody({ ...page, items }) };
  });

  route('GET', '/extensions/:digest', {}, async (q) => {
    const record = await versionOf(q, pathDigest(q));
    const usedIn = await q.deps.storage.workspaceExtensions.byDigest(record.digest);
    if (record.kind === 'code') {
      const declaration = await declarationOf(q.deps, record);
      const found = deployedCode(q.deps, record.extensionId);
      const deployed = found?.digest === record.digest;
      return {
        body: {
          ...record,
          ...(deployed ? { version: found.declaration.version } : {}),
          deployed,
          ...(declaration === undefined
            ? { requires: [], operations: [], lookups: [], tools: [], characters: 0 }
            : {
                ...codeInspection(declaration),
                characters: catalogueSize(codePackOf(declaration, record.digest).tools),
              }),
          warnings: [CODE_WARNING],
          usedIn,
        },
      };
    }
    const extension = await load(record);
    return {
      body: {
        ...record,
        ...inspection(extension),
        characters: catalogueSize(extensionPack(extension).tools),
        warnings: (await parseExtension(record.manifest)).warnings.map(forTerminal),
        usedIn,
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
      if (record.kind === 'code' && deployedCode(q.deps, record.extensionId)?.digest === record.digest)
        throw conflict('This server has it deployed.', 'Take it out of the deployment first.');
      await q.deps.storage.extensions.uninstall(record.digest, { audit: q.audit() });
      return {};
    },
  );

  route('GET', '/workspaces/:id/extensions', {}, async (q) => {
    const { id } = await workspaceOf(q);
    const on = await q.deps.storage.workspaceExtensions.list(id);
    const records = await q.deps.storage.extensions.byDigests(on.map((e) => e.digest));
    const items = on.map((e) =>
      pinnedState(
        q.deps,
        e,
        records.find((r) => r.digest === e.digest),
      ),
    );
    return { body: { items } };
  });

  // What a grant of customer data would show of each extension that is on.
  route('GET', '/workspaces/:id/customer-fields', {}, async (q) => {
    const { id } = await workspaceOf(q);
    const on = await q.deps.storage.workspaceExtensions.list(id);
    const records = await q.deps.storage.extensions.byDigests(on.map((e) => e.digest));
    const items = await Promise.all(
      on.map(async ({ extensionId, digest }) => {
        const record = records.find((r) => r.digest === digest);
        // One this server cannot load has no tools, so it shows nothing. The same for a code extension that is paused.
        let personalData: string[] = [];
        if (record?.kind === 'code') {
          const found = deployedCode(q.deps, extensionId);
          if (found?.digest === digest) personalData = codeCustomerFields(found.declaration);
        } else if (record !== undefined) {
          const extension = await load(record).catch(() => undefined);
          if (extension !== undefined) personalData = customerFields(extension.manifest);
        }
        return { extensionId, title: record?.title ?? extensionId, personalData };
      }),
    );
    return { body: { items } };
  });

  route('GET', '/workspaces/:id/extensions/preview', {}, async (q) => {
    const workspace = await workspaceOf(q);
    const record = await versionOf(q, q.query(PreviewQuery).digest);
    const on = await q.deps.storage.workspaceExtensions.list(workspace.id);
    const current = on.find((e) => e.extensionId === record.extensionId);
    const from = current === undefined ? undefined : await versionOf(q, current.digest);
    let diff: object;
    let to = { version: record.version, digest: record.digest, title: record.title };
    let code = {};
    if (record.kind === 'code') {
      const next = asDeployed(q, record).declaration;
      const before = from === undefined ? undefined : await declarationOf(q.deps, from);
      diff = diffCode(before, next);
      to = { version: next.version, digest: record.digest, title: next.title };
      // Without the accepted declaration there is nothing to compare with, and the person is told.
      code = { code: true, ...(from !== undefined && before === undefined ? { unreadable: true } : {}) };
    } else {
      const next = await load(record);
      diff = diffExtensions(from === undefined ? undefined : await load(from), next);
    }
    return {
      body: {
        extensionId: record.extensionId,
        ...(from === undefined ? {} : { from: { version: from.version, digest: from.digest } }),
        to,
        ...diff,
        ...code,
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
    // What was shown, and nothing else: a deployment between the look and the click is not accepted unseen.
    if (record.kind === 'code') asDeployed(q, record);
    else await load(record);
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
      if (body.writes && current.writes !== true) {
        const record = await versionOf(q, current.digest);
        const state = pinnedState(q.deps, current, record);
        if (state.paused !== undefined) throw conflict(PAUSED[state.paused], 'Nothing was allowed.');
      }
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
