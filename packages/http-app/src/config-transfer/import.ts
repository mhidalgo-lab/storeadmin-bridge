// SPDX-License-Identifier: Apache-2.0
// Merges a configuration file into this server (ADR-0031): first a plan, which changes nothing, then the same plan in
// one batch. Records are matched by name, and what the file does not name is left alone. An account, the address of a
// store and what a workspace connects to are never changed. Whatever gives more than there is now is listed, and is
// applied only with the flag for it.
import {
  BUILT_IN_PACKS,
  builtInRegistry,
  catalogueSize,
  type Extension,
  extensionPack,
  normaliseAdminUrl,
  normaliseStoreUrl,
  parseExtension,
} from '@storeadmin-bridge/core';
import {
  type ConfigChanges,
  type ConfigState,
  effectiveQuotas,
  type GrantQuotaSettings,
  type GrantRecord,
  type NewAuditRecord,
  newId,
  QUOTA_FIELDS,
  type QuotaSettings,
  type StoreLimitRecord,
  type WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import { refuseOversize } from '../admin/catalogue.ts';
import { accepted } from '../admin/extensions.ts';
import type { AuditNote } from '../admin/frame.ts';
import { storeProblems } from '../boot.ts';
import type { AppDeps } from '../deps.ts';
import type { CodeExtensions } from './code.ts';
import { refuseFull } from './export.ts';
import { type ConfigDocument, ConfigFileError, type FileGrant, type FileWorkspace } from './format.ts';

export interface PlanItem {
  readonly kind: 'person' | 'store' | 'credential' | 'extension' | 'workspace' | 'grant';
  readonly name: string;
  readonly action: 'create' | 'update' | 'unchanged' | 'skip';
  readonly reason?: string;
  /** What is new, or what differs, one line each. */
  readonly details: readonly string[];
}

export interface ImportPlan {
  readonly items: readonly PlanItem[];
  /** Customer data, changes and approval in a client that the file switches on. */
  readonly switches: readonly string[];
  /** Every other way in which the file gives more than there is now. */
  readonly wider: readonly string[];
  /** What the file names and this server does not have: nothing of it is switched on. */
  readonly missing: readonly string[];
}

type Draft<T> = { -readonly [K in keyof T]: T[K] extends ReadonlyArray<infer E> ? E[] : T[K] };

export interface Planned {
  readonly plan: ImportPlan;
  readonly changes: Draft<ConfigChanges>;
}

export interface PlanInput {
  readonly deps: AppDeps;
  readonly doc: ConfigDocument;
  readonly state: ConfigState;
  readonly code: CodeExtensions;
  readonly update: boolean;
  readonly now: number;
  /** The audit row of one change, as the request that makes it writes them. */
  readonly audit: (extra: AuditNote) => NewAuditRecord;
}

const words = (v: unknown): string => {
  if (v === undefined) return 'none';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (Array.isArray(v)) return v.length === 0 ? 'none' : [...v].sort().join(', ');
  return String(v);
};
const limitWords = (l: StoreLimitRecord | undefined): string =>
  l === undefined
    ? 'the whole store'
    : [
        ...(l.websites.length === 0 ? [] : [`websites ${words(l.websites)}`]),
        ...(l.storeViews.length === 0 ? [] : [`store views ${words(l.storeViews)}`]),
      ].join('; ');

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();
const added = (now: readonly string[], then: readonly string[]): string[] =>
  then.filter((x) => !now.includes(x));

/** A website or store view that the limit did not have, or no limit where there was one. */
const widens = (now: StoreLimitRecord | undefined, then: StoreLimitRecord | undefined): boolean =>
  now !== undefined &&
  (then === undefined ||
    added(now.websites, then.websites).length + added(now.storeViews, then.storeViews).length > 0);

const sortedLimit = (l: 'all' | StoreLimitRecord): StoreLimitRecord | undefined =>
  l === 'all' ? undefined : { websites: [...l.websites].sort(), storeViews: [...l.storeViews].sort() };

/** The file writes every figure; `unset` is stored as nothing. */
function storedQuotas<T extends object>(
  file: Readonly<Record<string, number | string>>,
  unset: 'unlimited' | 'workspace',
): T | undefined {
  const entries = Object.entries(file).filter(([, v]) => v !== unset);
  return entries.length === 0 ? undefined : (Object.fromEntries(entries) as T);
}

type Figures = Readonly<Record<string, unknown>> | undefined;
const quotaLines = (now: object | undefined, then: object | undefined, unset: string): string[] =>
  QUOTA_FIELDS.flatMap((f) => {
    const [a, b] = [(now as Figures)?.[f], (then as Figures)?.[f]];
    return a === b ? [] : [`quota ${f}: ${a ?? unset} -> ${b ?? unset}`];
  });
/** Fields whose figure in effect goes up or away. */
const raised = (now: QuotaSettings, then: QuotaSettings): string[] =>
  QUOTA_FIELDS.filter((f) => {
    const before = now[f];
    const after = then[f];
    return before !== undefined && (after === undefined || after > before);
  });

/** A workspace as it will be, for the grants of the file. */
interface Outcome {
  readonly id: string;
  readonly isNew: boolean;
  readonly packs: readonly string[];
  readonly extensions: readonly string[];
  readonly before: QuotaSettings;
  readonly quotas: QuotaSettings;
}

interface Pin {
  readonly id: string;
  readonly digest: string;
  readonly writes: boolean;
}

export async function planImport(input: PlanInput): Promise<Planned> {
  const { deps, doc, state, code, update, now } = input;
  refuseFull(state);
  const items: PlanItem[] = [];
  const switches: string[] = [];
  const wider: string[] = [];
  const missing: string[] = [];
  const changes: Draft<ConfigChanges> = {
    audit: [input.audit({})],
    users: [],
    stores: [],
    versions: [],
    workspaces: [],
    workspaceUpdates: [],
    pins: [],
    grants: [],
    grantUpdates: [],
  };
  const fresh = (prefix: string): string => newId(prefix, (n) => deps.random.bytes(n));
  const item = (
    kind: PlanItem['kind'],
    name: string,
    action: PlanItem['action'],
    details: readonly string[] = [],
    reason?: string,
  ): void => {
    items.push({ kind, name, action, details, ...(reason === undefined ? {} : { reason }) });
  };

  // ---- people: created, never changed (roles end sessions and tokens, and one owner must stay) ----------------
  const users = new Map<string, string>(state.users.map((u) => [u.email, u.id]));
  const byEmail = new Map(state.users.map((u) => [u.email, u]));
  for (const p of doc.people) {
    const current = byEmail.get(p.email);
    if (current === undefined) {
      const id = fresh('usr');
      users.set(p.email, id);
      changes.users.push({
        id,
        name: p.name,
        email: p.email,
        role: p.role,
        ...(p.disabled ? { disabledAt: now } : {}),
      });
      changes.audit.push(input.audit({ action: 'user.create', targetId: id }));
      wider.push(`person ${p.email}: new, as ${p.role}${p.disabled ? ', disabled' : ''}`);
      item('person', p.email, 'create', [
        `name: ${p.name}`,
        `role: ${p.role}`,
        ...(p.disabled ? ['disabled'] : []),
      ]);
      continue;
    }
    const differs = [
      ...(current.name === p.name ? [] : [`name: ${current.name} -> ${p.name}`]),
      ...(current.role === p.role ? [] : [`role: ${current.role} -> ${p.role}`]),
      ...((current.disabledAt !== undefined) === p.disabled
        ? []
        : [`disabled: ${words(!p.disabled)} -> ${words(p.disabled)}`]),
    ];
    if (differs.length === 0) item('person', p.email, 'unchanged');
    else item('person', p.email, 'skip', differs, 'an import changes no account: change it yourself');
  }

  // ---- stores: created or left alone, never moved (stored credentials are sent to their address) --------------
  const stores = new Map<string, string>();
  for (const s of doc.stores) {
    const current = state.stores.find((x) => x.name === s.name);
    if (current !== undefined) {
      if (current.url === s.url) {
        stores.set(s.name, current.id);
        item('store', s.name, 'unchanged');
      } else
        item(
          'store',
          s.name,
          'skip',
          [`address: ${current.url} -> ${s.url}`],
          'an import never changes the address of a store; what depends on it is skipped',
        );
      continue;
    }
    // The checks of an address that is typed in.
    const url = normaliseStoreUrl(s.url);
    const problem = 'problem' in url ? url.problem : (await storeProblems(deps, url.url))[0];
    if (problem !== undefined) throw new ConfigFileError(`Store "${s.name}": ${problem}.`);
    if ('url' in url && url.url !== s.url)
      throw new ConfigFileError(`Store "${s.name}": the address is not in its normalised form.`);
    const id = fresh('sto');
    stores.set(s.name, id);
    changes.stores.push({ id, name: s.name, url: s.url });
    changes.audit.push(input.audit({ action: 'store.create', targetId: id }));
    wider.push(`store ${s.name}: new address ${s.url}`);
    item('store', s.name, 'create', [`address: ${s.url}`]);
  }

  // ---- credentials: never created (the file has no secret) ----------------------------------------------------
  const credentials = new Map<string, string>();
  for (const c of doc.credentials) {
    const name = `${c.store}/${c.name}`;
    const storeId = stores.get(c.store);
    const current = state.credentials.find((x) => x.storeId === storeId && x.name === c.name);
    if (current === undefined) {
      missing.push(`credential ${name} (${c.authKind}): enter it again`);
      item(
        'credential',
        name,
        'skip',
        [],
        storeId === undefined
          ? 'its store is skipped'
          : 'not here: add it (admin credential add), then import again',
      );
    } else if (current.authKind !== c.authKind)
      item(
        'credential',
        name,
        'skip',
        [`sign-in: ${current.authKind} -> ${c.authKind}`],
        'another kind of credential has this name here; what depends on it is skipped',
      );
    else {
      credentials.set(`${c.store} ${c.name}`, current.id);
      item('credential', name, 'unchanged');
    }
  }

  // ---- manifest extensions: installed, never replaced ---------------------------------------------------------
  /** Versions that this server has after the import, by digest. */
  const installed = new Set(state.versions.map((v) => v.digest));
  const parsed = new Map<string, Extension>();
  for (const e of doc.extensions) {
    const name = `${e.id} ${e.version}`;
    const { extension } = await accepted(e.manifest);
    if (
      extension.digest !== e.digest ||
      extension.manifest.id !== e.id ||
      extension.manifest.version !== e.version
    )
      throw new ConfigFileError(`Extension "${e.id}": the manifest is not the one the file names.`);
    parsed.set(e.digest, extension);
    if (installed.has(e.digest)) item('extension', name, 'unchanged');
    else if (code.has(e.id))
      item('extension', name, 'skip', [], 'a code extension of this server has this id');
    else if (state.versions.some((v) => v.extensionId === e.id && v.version === e.version))
      item('extension', name, 'skip', [e.digest], 'this version number is installed with another content');
    else {
      installed.add(e.digest);
      const { title } = extension.manifest;
      changes.versions.push({
        extensionId: e.id,
        version: e.version,
        digest: e.digest,
        title,
        manifest: e.manifest,
        ...installer(),
      });
      changes.audit.push(input.audit({ action: 'extension.install', ...about(e.id, e.version, e.digest) }));
      wider.push(`extension ${name}: installed`);
      item('extension', name, 'create', [`title: ${title}`, e.digest]);
    }
  }

  function installer(): { installedBy?: string } {
    const { userId } = input.audit({});
    return userId === undefined ? {} : { installedBy: userId };
  }
  function about(extensionId: string, extensionVersion: string | undefined, extensionDigest: string) {
    return {
      extensionId,
      extensionDigest,
      ...(extensionVersion === undefined ? {} : { extensionVersion }),
    };
  }
  const versionOf = (digest: string): string | undefined =>
    state.versions.find((v) => v.digest === digest)?.version ?? parsed.get(digest)?.manifest.version;

  /** The extensions of the file that can be on here, code among them. */
  function usable(w: FileWorkspace): Pin[] {
    const manifests = w.extensions.filter((p) => {
      if (installed.has(p.digest) && !code.isCode(p.digest)) return true;
      missing.push(`extension ${p.id} of workspace ${w.slug}: not installed, so not switched on`);
      return false;
    });
    const deployed = w.codeExtensions.filter((p) => {
      if (code.deployed(p.id, p.digest)) return true;
      missing.push(`code extension ${p.id} of workspace ${w.slug} (${p.digest}): not deployed here`);
      return false;
    });
    return [...manifests, ...deployed];
  }

  /** The tool list stays within its size, and no name is taken twice (the rules of `admin/extensions.ts`). */
  async function fits(
    slug: string,
    before: { packs: readonly string[]; digests: readonly string[] },
    after: { packs: readonly string[]; digests: readonly string[] },
  ): Promise<void> {
    const size = async (side: typeof before): Promise<number> => {
      const registry = builtInRegistry();
      const ids: string[] = [];
      // What was there first: what clashes then is what the file adds.
      const ordered = [...side.digests].sort(
        (a, b) => Number(!before.digests.includes(a)) - Number(!before.digests.includes(b)),
      );
      for (const digest of ordered) {
        if (code.isCode(digest)) continue;
        const text = state.manifests.get(digest);
        const extension =
          parsed.get(digest) ?? (text === undefined ? undefined : (await parseExtension(text)).extension);
        if (extension === undefined) continue;
        try {
          registry.registerPack(extensionPack(extension));
          ids.push(extension.manifest.id);
        } catch {
          if (!before.digests.includes(digest))
            throw new ConfigFileError(
              `Workspace "${slug}": the tools of "${extension.manifest.id}" cannot be offered next to what it has.`,
            );
        }
      }
      const on = { packs: side.packs, extensions: ids };
      return catalogueSize(
        registry
          .packs()
          .filter((p) => registry.packOn(p.id, on))
          .flatMap((p) => p.tools),
      );
    };
    refuseOversize(await size(before), await size(after));
  }

  /** The address people click on, held to what a store address is. */
  function adminAddress(w: FileWorkspace): void {
    if (w.storeAdminUrl === undefined) return;
    const got = normaliseAdminUrl(w.storeAdminUrl);
    const problem =
      'problem' in got
        ? got.problem
        : !deps.config.testMode && !got.url.startsWith('https:')
          ? 'must start with https://'
          : got.url === w.storeAdminUrl
            ? undefined
            : 'is not in its normalised form';
    if (problem !== undefined)
      throw new ConfigFileError(`Workspace "${w.slug}": the address of the Admin ${problem}.`);
  }

  // ---- workspaces ---------------------------------------------------------------------------------------------
  const outcomes = new Map<string, Outcome>();
  const SWITCHES = [
    ['customerData', 'customer data'],
    ['writes', 'changes'],
    ['writesExperimental', 'changes on the Cloud Service'],
  ] as const;

  function pinChange(
    workspaceId: string,
    slug: string,
    pin: Pin,
    was: ConfigState['pins'][number] | undefined,
  ): void {
    const version = versionOf(pin.digest);
    const moved = was?.digest !== pin.digest;
    changes.pins.push({ workspaceId, extensionId: pin.id, digest: pin.digest, writes: pin.writes });
    if (moved) {
      changes.audit.push(
        input.audit({
          action: was === undefined ? 'extension.enable' : 'extension.update',
          targetId: workspaceId,
          workspaceId,
          ...about(pin.id, version, pin.digest),
          ...(was === undefined ? {} : { previousDigest: was.digest }),
        }),
      );
      wider.push(
        `workspace ${slug}: extension ${pin.id} ${was === undefined ? 'switched on' : 'changed to another version'} (${version})`,
      );
    }
    if (pin.writes && (moved || was?.writes !== true))
      switches.push(`workspace ${slug}: changes of extension ${pin.id} on`);
    if (pin.writes !== (moved ? false : was?.writes === true))
      changes.audit.push(
        input.audit({
          action: 'extension.writes',
          targetId: workspaceId,
          workspaceId,
          ...about(pin.id, version, pin.digest),
        }),
      );
  }

  for (const w of doc.workspaces) {
    const storeId = stores.get(w.store);
    const credentialId =
      w.credential === undefined ? undefined : credentials.get(`${w.store} ${w.credential}`);
    if (storeId === undefined || (w.credential !== undefined && credentialId === undefined)) {
      item('workspace', w.slug, 'skip', [], 'its store or credential is skipped; so are its grants');
      continue;
    }
    const current = state.workspaces.find((x) => x.slug === w.slug);
    const wanted = usable(w);
    const quotas = storedQuotas<QuotaSettings>(w.quotas, 'unlimited');
    const record = (id: string): Omit<WorkspaceRecord, 'createdAt'> => {
      const storeView = w.storeView ?? current?.storeView;
      const storeAdminUrl = w.storeAdminUrl ?? current?.storeAdminUrl;
      return {
        id,
        slug: w.slug,
        name: w.name,
        storeId,
        mode: w.mode,
        ...(credentialId === undefined ? {} : { credentialId }),
        ...(storeView === undefined ? {} : { storeView }),
        ...(storeAdminUrl === undefined ? {} : { storeAdminUrl }),
        packs: w.packs,
        customerData: w.customerData,
        writes: w.writes,
        writesExperimental: w.writesExperimental,
        writeApproval: w.writeApproval,
        ...(quotas === undefined ? {} : { quotas }),
      };
    };

    if (current === undefined) {
      adminAddress(w);
      if (wanted.length > 50) throw new ConfigFileError(`Workspace "${w.slug}": too many extensions.`);
      await fits(
        w.slug,
        { packs: [], digests: [] },
        { packs: w.packs, digests: wanted.map((p) => p.digest) },
      );
      const id = fresh('wsp');
      changes.workspaces.push(record(id));
      changes.audit.push(input.audit({ action: 'workspace.create', targetId: id, workspaceId: id }));
      for (const [key, label] of SWITCHES) if (w[key]) switches.push(`workspace ${w.slug}: ${label} on`);
      if (w.writeApproval === 'client') switches.push(`workspace ${w.slug}: clients may approve changes`);
      if (credentialId !== undefined)
        wider.push(`workspace ${w.slug}: new, on the credential ${w.store}/${w.credential} of this server`);
      if (w.storeAdminUrl !== undefined)
        wider.push(`workspace ${w.slug}: address of the Admin ${w.storeAdminUrl}`);
      for (const pin of wanted) pinChange(id, w.slug, pin, undefined);
      const q = quotas ?? {};
      outcomes.set(w.slug, {
        id,
        isNew: true,
        packs: w.packs,
        extensions: wanted.map((p) => p.id),
        before: q,
        quotas: q,
      });
      item('workspace', w.slug, 'create', [
        `name: ${w.name}`,
        `store: ${w.store}`,
        `sign-in: ${w.credential === undefined ? 'each person their own' : `credential ${w.credential}`}`,
        `packs: ${words(w.packs)}`,
        ...(w.storeView === undefined ? [] : [`store view: ${w.storeView}`]),
        ...(w.storeAdminUrl === undefined ? [] : [`address of the Admin: ${w.storeAdminUrl}`]),
        `customer data: ${words(w.customerData)}`,
        `changes: ${words(w.writes)}`,
        `changes on the Cloud Service: ${words(w.writesExperimental)}`,
        `approval: ${w.writeApproval}`,
        ...quotaLines(undefined, quotas, 'no limit'),
        ...wanted.map((p) => `extension ${p.id} ${versionOf(p.digest)}, changes ${words(p.writes)}`),
      ]);
      continue;
    }

    const fixed = [
      ...(current.mode === w.mode ? [] : [`mode: ${current.mode} -> ${w.mode}`]),
      ...(current.storeId === storeId ? [] : ['another store']),
      ...(current.credentialId === credentialId ? [] : ['another credential']),
    ];
    if (fixed.length > 0) {
      item('workspace', w.slug, 'skip', fixed, 'it is another connection here; its grants are skipped too');
      continue;
    }
    const on = state.pins.filter((p) => p.workspaceId === current.id);
    const pinned = wanted.filter((p) => {
      const was = on.find((x) => x.extensionId === p.id);
      return was?.digest !== p.digest || was.writes !== p.writes;
    });
    const diff = (label: string, a: unknown, b: unknown): string[] =>
      words(a) === words(b) ? [] : [`${label}: ${words(a)} -> ${words(b)}`];
    const differences = [
      ...diff('name', current.name, w.name),
      ...(w.storeView === undefined ? [] : diff('store view', current.storeView, w.storeView)),
      ...(w.storeAdminUrl === undefined
        ? []
        : diff('address of the Admin', current.storeAdminUrl, w.storeAdminUrl)),
      ...(sameList(current.packs, w.packs) ? [] : [`packs: ${words(current.packs)} -> ${words(w.packs)}`]),
      ...SWITCHES.flatMap(([key, label]) => diff(label, current[key] === true, w[key])),
      ...diff('approval', current.writeApproval ?? 'panel', w.writeApproval),
      ...quotaLines(current.quotas, quotas, 'no limit'),
      ...pinned.map((p) => {
        const was = on.find((x) => x.extensionId === p.id);
        const from = was === undefined ? 'off' : `${versionOf(was.digest)}, changes ${words(was.writes)}`;
        return `extension ${p.id}: ${from} -> ${versionOf(p.digest)}, changes ${words(p.writes)}`;
      }),
    ];
    const asItIs: Outcome = {
      id: current.id,
      isNew: false,
      packs: current.packs,
      extensions: on.map((p) => p.extensionId),
      before: current.quotas ?? {},
      quotas: current.quotas ?? {},
    };
    outcomes.set(w.slug, asItIs);
    if (differences.length === 0) {
      item('workspace', w.slug, 'unchanged');
      continue;
    }
    if (!update) {
      item('workspace', w.slug, 'skip', differences, 'it exists and differs (use --update)');
      continue;
    }
    if (w.storeAdminUrl !== undefined && w.storeAdminUrl !== current.storeAdminUrl) {
      adminAddress(w);
      wider.push(`workspace ${w.slug}: address of the Admin ${w.storeAdminUrl}`);
    }
    const packsAdded = added(current.packs, w.packs);
    if (packsAdded.length > 0) wider.push(`workspace ${w.slug}: more packs (${words(packsAdded)})`);
    const limits = raised(current.quotas ?? {}, quotas ?? {});
    if (limits.length > 0) wider.push(`workspace ${w.slug}: quota raised or removed (${limits.join(', ')})`);
    for (const [key, label] of SWITCHES)
      if (w[key] && current[key] !== true) switches.push(`workspace ${w.slug}: ${label} on`);
    if (w.writeApproval === 'client' && current.writeApproval !== 'client')
      switches.push(`workspace ${w.slug}: clients may approve changes`);
    const after = [
      ...on.filter((p) => !wanted.some((x) => x.id === p.extensionId)).map((p) => p.digest),
      ...wanted.map((p) => p.digest),
    ];
    if (after.length > 50) throw new ConfigFileError(`Workspace "${w.slug}": too many extensions.`);
    await fits(
      w.slug,
      { packs: current.packs, digests: on.map((p) => p.digest) },
      { packs: w.packs, digests: after },
    );
    changes.workspaceUpdates.push(record(current.id));
    changes.audit.push(
      input.audit({ action: 'workspace.update', targetId: current.id, workspaceId: current.id }),
    );
    for (const pin of pinned)
      pinChange(
        current.id,
        w.slug,
        pin,
        on.find((x) => x.extensionId === pin.id),
      );
    outcomes.set(w.slug, {
      ...asItIs,
      packs: w.packs,
      extensions: [...new Set([...asItIs.extensions, ...wanted.map((p) => p.id)])],
      quotas: quotas ?? {},
    });
    item('workspace', w.slug, 'update', differences);
  }

  // ---- grants -------------------------------------------------------------------------------------------------
  function grantSwitches(name: string, g: FileGrant, now: GrantRecord | undefined): void {
    if (g.customerData && now?.customerData !== true) switches.push(`grant ${name}: customer data on`);
    if (g.writes && now?.writes !== true) switches.push(`grant ${name}: changes on`);
  }

  for (const g of doc.grants) {
    const name = `${g.email} on ${g.workspace}`;
    const workspace = outcomes.get(g.workspace);
    const userId = users.get(g.email);
    if (workspace === undefined || userId === undefined) {
      item('grant', name, 'skip', [], 'its workspace is skipped');
      continue;
    }
    const current = workspace.isNew
      ? undefined
      : state.grants.find((x) => x.workspaceId === workspace.id && x.userId === userId);
    const storeLimit = sortedLimit(g.storeLimit);
    const quotas = storedQuotas<GrantQuotaSettings>(g.quotas, 'workspace');
    const packs = g.packs.filter((p) => workspace.packs.includes(p));
    const extensions = g.extensions.filter((e) => workspace.extensions.includes(e)).sort();
    for (const e of g.extensions)
      if (!workspace.extensions.includes(e))
        missing.push(`grant ${name}: extension ${e} is not on in the workspace, so not granted`);
    const record = (id: string): Omit<GrantRecord, 'createdAt'> => ({
      id,
      workspaceId: workspace.id,
      userId,
      packs: BUILT_IN_PACKS.map((p) => p.id).filter((p) => packs.includes(p)),
      extensions,
      customerData: g.customerData,
      writes: g.writes,
      ...(storeLimit === undefined ? {} : { storeLimit }),
      ...(quotas === undefined ? {} : { quotas }),
    });

    if (current === undefined) {
      const id = fresh('grt');
      changes.grants.push(record(id));
      changes.audit.push(input.audit({ action: 'grant.create', targetId: id, workspaceId: workspace.id }));
      wider.push(`grant ${name}: new`);
      grantSwitches(name, g, undefined);
      item('grant', name, 'create', [
        `packs: ${words(packs)}`,
        `extensions: ${words(extensions)}`,
        `customer data: ${words(g.customerData)}`,
        `changes: ${words(g.writes)}`,
        `store limit: ${limitWords(storeLimit)}`,
        ...quotaLines(undefined, quotas, "the workspace's"),
      ]);
      continue;
    }

    const samePacks = sameList(current.packs, g.packs) || sameList(current.packs, packs);
    // One that this server cannot have yet is no difference, and the file takes none away with it.
    const differences = [
      ...(samePacks ? [] : [`packs: ${words(current.packs)} -> ${words(packs)}`]),
      ...(sameList(current.extensions, extensions)
        ? []
        : [`extensions: ${words(current.extensions)} -> ${words(extensions)}`]),
      ...(current.customerData === g.customerData
        ? []
        : [`customer data: ${words(current.customerData)} -> ${words(g.customerData)}`]),
      ...((current.writes === true) === g.writes
        ? []
        : [`changes: ${words(current.writes === true)} -> ${words(g.writes)}`]),
      ...(limitWords(current.storeLimit) === limitWords(storeLimit)
        ? []
        : [`store limit: ${limitWords(current.storeLimit)} -> ${limitWords(storeLimit)}`]),
      ...quotaLines(current.quotas, quotas, "the workspace's"),
    ];
    // The quota in effect may rise with the workspace's, which is listed there.
    if (differences.length === 0) {
      item('grant', name, 'unchanged');
      continue;
    }
    if (!update) {
      item('grant', name, 'skip', differences, 'it exists and differs (use --update)');
      continue;
    }
    const packsAdded = added(current.packs, packs);
    if (packsAdded.length > 0) wider.push(`grant ${name}: more packs (${words(packsAdded)})`);
    const extensionsAdded = added(current.extensions, extensions);
    if (extensionsAdded.length > 0) wider.push(`grant ${name}: more extensions (${words(extensionsAdded)})`);
    if (widens(current.storeLimit, storeLimit))
      wider.push(`grant ${name}: wider store limit (${limitWords(storeLimit)})`);
    const limits = raised(
      effectiveQuotas(workspace.before, current.quotas),
      effectiveQuotas(workspace.quotas, quotas),
    );
    if (limits.length > 0) wider.push(`grant ${name}: quota raised or removed (${limits.join(', ')})`);
    grantSwitches(name, g, current);
    changes.grantUpdates.push({ ...record(current.id), ...(samePacks ? { packs: current.packs } : {}) });
    changes.audit.push(
      input.audit({ action: 'grant.update', targetId: current.id, workspaceId: workspace.id }),
    );
    item('grant', name, 'update', differences);
  }

  return { plan: { items, switches, wider, missing: [...new Set(missing)] }, changes };
}
