// SPDX-License-Identifier: Apache-2.0
// Merges a configuration file into this server (ADR-0031): first a plan, which changes nothing, then the same plan in
// one batch. Records are matched by name, and what the file does not name is left alone. A record the file names is
// described in full: a value it leaves out is unset. An account, the address of a store and what a workspace connects
// to are never changed. Whatever gives more than there is now is listed, and is applied only with the flag for it.
import {
  BUILT_IN_PACKS,
  builtInRegistry,
  catalogueSize,
  codeExtensionPack,
  extensionPack,
  forTerminal,
  normaliseAdminUrl,
  normaliseStoreUrl,
  type Pack,
  parseExtension,
  readCodeDeclaration,
} from '@storeadmin-bridge/core';
import {
  CONFIG_STATE_MAX,
  type ConfigChanges,
  type ConfigState,
  effectiveQuotas,
  type GrantQuotaSettings,
  type GrantRecord,
  type NewAuditRecord,
  newId,
  QUOTA_FIELDS,
  type QuotaSettings,
  type RemovedGrant,
  type StoreLimitRecord,
  type WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import { refuseOversize } from '../admin/catalogue.ts';
import { toolViews } from '../admin/diff.ts';
import type { AuditNote } from '../admin/frame.ts';
import { storeProblems } from '../boot.ts';
import { codePackOf } from '../code.ts';
import type { AppDeps } from '../deps.ts';
import { plainAscii, shownAddress, skeleton } from './addresses.ts';
import type { CodeExtensions } from './code.ts';
import { refuseFull } from './export.ts';
import {
  CONFIG_FILE_MAX,
  type ConfigDocument,
  ConfigFileError,
  type FileGrant,
  type FileWorkspace,
} from './format.ts';
import { changeLines, codeReview, installable, type Reviewed, reviewLines, risks } from './review.ts';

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
  /** What a person should look at twice; it needs no flag of its own. */
  readonly warnings: readonly string[];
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
  /** `storage.config.removedGrants`. */
  readonly removedGrants: (
    pairs: ReadonlyArray<{ workspaceId: string; userId: string }>,
  ) => Promise<readonly RemovedGrant[]>;
  /** The audit row of one change, as the request that makes it writes them. */
  readonly audit: (extra: AuditNote) => NewAuditRecord;
}

const words = (v: unknown): string => {
  // Not words that a value can be: `none` is a store view code.
  if (v === undefined) return '(not set)';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (Array.isArray(v)) return v.length === 0 ? '(none)' : [...v].sort().join(', ');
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
  /** The version of each extension that is on, by id. */
  readonly digests: ReadonlyMap<string, string>;
  readonly before: QuotaSettings;
  readonly quotas: QuotaSettings;
}

interface Pin {
  readonly id: string;
  readonly digest: string;
  readonly writes: boolean;
}

/** Every address of the file, before anything is planned: also of what will be skipped. */
async function checkAddresses(deps: AppDeps, doc: ConfigDocument, state: ConfigState): Promise<void> {
  // The checks of an address that is typed in. One that is here as it stands passed them, or was put there by hand.
  for (const s of doc.stores) {
    if (state.stores.some((x) => x.name === s.name && x.url === s.url)) continue;
    const url = normaliseStoreUrl(s.url);
    const problem = 'problem' in url ? url.problem : (await storeProblems(deps, url.url))[0];
    if (problem !== undefined) throw new ConfigFileError(`Store "${s.name}": ${problem}.`);
    if ('url' in url && url.url !== s.url)
      throw new ConfigFileError(`Store "${s.name}": the address is not in its normalised form.`);
  }
  // The address people click on is held to what a store address is.
  for (const w of doc.workspaces) {
    const url = w.storeAdminUrl;
    if (url === undefined || state.workspaces.some((x) => x.slug === w.slug && x.storeAdminUrl === url))
      continue;
    const got = normaliseAdminUrl(url);
    const problem =
      'problem' in got
        ? got.problem
        : !deps.config.testMode && !got.url.startsWith('https:')
          ? 'must start with https://'
          : got.url === url
            ? undefined
            : 'is not in its normalised form';
    if (problem !== undefined)
      throw new ConfigFileError(`Workspace "${w.slug}": the address of the Admin ${problem}.`);
  }
}

/** A server over the caps could neither export nor import any more. */
function refuseOverCaps(state: ConfigState, changes: Draft<ConfigChanges>, code: CodeExtensions): void {
  const pins = new Map(
    [...state.pins, ...changes.pins].map((p) => [`${p.workspaceId} ${p.extensionId}`, p.digest]),
  );
  const after = {
    people: state.users.length + changes.users.length,
    stores: state.stores.length + changes.stores.length,
    workspaces: state.workspaces.length + changes.workspaces.length,
    grants: state.grants.length + changes.grants.length,
    'extension versions': state.versions.length + changes.versions.length,
    'extensions on workspaces': pins.size,
    'extension versions in use': [...new Set(pins.values())].filter((d) => !code.isCode(d)).length,
  };
  const max: typeof after = {
    people: CONFIG_STATE_MAX.users,
    stores: CONFIG_STATE_MAX.stores,
    workspaces: CONFIG_STATE_MAX.workspaces,
    grants: CONFIG_STATE_MAX.grants,
    'extension versions': CONFIG_STATE_MAX.versions,
    'extensions on workspaces': CONFIG_STATE_MAX.pins,
    'extension versions in use': CONFIG_FILE_MAX.extensions,
  };
  const over = (Object.keys(after) as (keyof typeof after)[]).filter((k) => after[k] > max[k]);
  if (over.length > 0)
    throw new ConfigFileError(
      `After this import the server would hold more ${over.map((k) => `${k} (at most ${max[k]})`).join(', ')} than a configuration file holds.`,
    );
}

export async function planImport(input: PlanInput): Promise<Planned> {
  const { deps, doc, state, code, update, now } = input;
  refuseFull(state);
  const items: PlanItem[] = [];
  const switches: string[] = [];
  const wider: string[] = [];
  const missing: string[] = [];
  const warnings: string[] = [];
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
    remade: [],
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

  await checkAddresses(deps, doc, state);

  // ---- people: created, never changed (roles end sessions and tokens, and one owner must stay) ----------------
  const users = new Map<string, string>(state.users.map((u) => [u.email, u.id]));
  const byEmail = new Map(state.users.map((u) => [u.email, u]));
  const alike = new Map<string, string[]>();
  for (const address of new Set([...byEmail.keys(), ...doc.people.map((p) => p.email)])) {
    const key = skeleton(address);
    alike.set(key, [...(alike.get(key) ?? []), address]);
  }
  const lookAt = (address: string): void => {
    const name = shownAddress(address);
    if (!plainAscii(address)) warnings.push(`new address ${name} has characters that are not ASCII`);
    for (const other of alike.get(skeleton(address)) ?? [])
      if (other !== address)
        warnings.push(
          `new address ${name} looks like ${shownAddress(other)}, which ${byEmail.has(other) ? 'has an account here' : 'the file also names'}`,
        );
  };
  for (const p of doc.people) {
    const current = byEmail.get(p.email);
    const address = shownAddress(p.email);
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
      wider.push(`person ${address}: new, as ${p.role}${p.disabled ? ', disabled' : ''}`);
      lookAt(p.email);
      item('person', address, 'create', [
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
    if (differs.length === 0) item('person', address, 'unchanged');
    else item('person', address, 'skip', differs, 'an import changes no account: change it yourself');
  }

  // ---- stores: created or left alone, never moved (stored credentials are sent to their address) --------------
  const stores = new Map<string, string>();
  for (const s of doc.stores) {
    const current = state.stores.find((x) => x.name === s.name);
    if (current !== undefined) {
      if (current.url === s.url) {
        stores.set(s.name, current.id);
        item('store', s.name, 'unchanged');
      } else {
        missing.push(`store ${s.name}: has another address here, so nothing that uses it is imported`);
        item(
          'store',
          s.name,
          'skip',
          [`address: ${current.url} -> ${s.url}`],
          'an import never changes the address of a store; what depends on it is skipped',
        );
      }
      continue;
    }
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
    if (storeId === undefined) item('credential', name, 'skip', [], 'its store is skipped');
    else if (current === undefined) {
      missing.push(`credential ${name} (${c.authKind}): enter it again`);
      item('credential', name, 'skip', [], 'not here: add it (admin credential add), then import again');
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
  const parsed = new Map<string, Reviewed>();
  // What a version can do, or changes, is said once, in the item of the extension: a workspace only refers to it, so
  // that the plan does not grow with every workspace that runs it.
  const said = new Map<string, string[]>();
  /** `from>to` of the reviews that are in an item already; `>to` is the whole of a version. */
  const reviews = new Set<string>();
  /** Versions whose every text is in their item. */
  const whole = new Set<string>();
  for (const e of doc.extensions) {
    const name = `${e.id} ${e.version}`;
    const reviewed = await installable(e.id, e.manifest);
    const { extension } = reviewed;
    if (
      extension.digest !== e.digest ||
      extension.manifest.id !== e.id ||
      extension.manifest.version !== e.version
    )
      throw new ConfigFileError(`Extension "${e.id}": the manifest is not the one the file names.`);
    parsed.set(e.digest, reviewed);
    const details: string[] = [];
    said.set(e.digest, details);
    if (code.has(e.id)) {
      installed.delete(e.digest);
      item('extension', name, 'skip', [], 'refused: this id is, or was, a code extension of this server');
    } else if (installed.has(e.digest)) item('extension', name, 'unchanged', details);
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
      reviews.add(`>${e.digest}`);
      wider.push(`extension ${name}: installed`);
      needsFlags(`extension ${name}`, risks(undefined, reviewed));
      whole.add(e.digest);
      details.push(e.digest, ...reviewLines(reviewed));
      item('extension', name, 'create', details);
    }
  }

  // ---- code extensions: named, never installed and never recorded ---------------------------------------------
  /** Why each one the file names cannot be switched on here, by id and digest. */
  const unavailable = new Map<string, string | undefined>();
  for (const w of doc.workspaces)
    for (const p of w.codeExtensions) {
      const key = `${p.id} ${p.digest}`;
      if (unavailable.has(key)) continue;
      const why = code.unavailable(p.id, p.digest);
      unavailable.set(key, why);
      const name = `${p.id} ${code.deployed(p.id, p.digest)?.declaration.version ?? p.version}`;
      if (why !== undefined) item('extension', name, 'skip', [p.digest], `code: ${why}`);
      else {
        const details: string[] = [];
        said.set(p.digest, details);
        item('extension', name, 'unchanged', details, 'code, deployed with this server');
      }
    }

  function needsFlags(what: string, found: ReturnType<typeof risks>): void {
    if (found.writes.length > 0)
      switches.push(`${what}: has tools that change the store (${found.writes.join(', ')})`);
    for (const p of found.personal) wider.push(`${what}: personal data nobody marked: ${p}`);
  }
  /** A version of the file, or one that a workspace runs here. Undefined: one that cannot be loaded. */
  async function reviewed(digest: string): Promise<Reviewed | undefined> {
    const known = parsed.get(digest);
    const text = state.manifests.get(digest);
    if (known !== undefined || text === undefined || code.isCode(digest)) return known;
    const { extension, warnings: told } = await parseExtension(text);
    return extension === undefined ? undefined : { extension, warnings: told.map(forTerminal) };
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
    state.versions.find((v) => v.digest === digest)?.version ??
    parsed.get(digest)?.extension.manifest.version;

  /**
   * The extensions of the file that can be on here, code among them. Of one that cannot, what only tightens still
   * counts: changes are switched off on the version that is there.
   */
  function usable(w: FileWorkspace, workspaceId: string | undefined): Pin[] {
    const there = (id: string) =>
      state.pins.find((x) => x.workspaceId === workspaceId && x.extensionId === id);
    const pins: Pin[] = [];
    const left = (p: Pin, what: string) => {
      const on = there(p.id);
      const off = !p.writes && on?.writes === true;
      if (off) pins.push({ id: p.id, digest: on.digest, writes: false });
      missing.push(
        `${what}, so not switched on${off ? '; its changes are switched off here, as the file says' : ''}`,
      );
    };
    for (const p of w.extensions)
      if (installed.has(p.digest) && !code.isCode(p.digest)) pins.push(p);
      else left(p, `extension ${p.id} of workspace ${w.slug}: not installed`);
    for (const p of w.codeExtensions) {
      const on = there(p.id);
      // Accepting another declaration, which also ends a pause, is done where the difference is shown.
      const why =
        unavailable.get(`${p.id} ${p.digest}`) ??
        (on !== undefined && on.digest !== p.digest
          ? 'another declaration is accepted there: accept the deployed one yourself (workspace extension update)'
          : undefined);
      if (why === undefined) pins.push(p);
      else left(p, `code extension ${p.id} of workspace ${w.slug} (${p.digest}): ${why}`);
    }
    return pins;
  }

  const packs = new Map<string, Promise<Pack | undefined>>();
  /** Made once for each version, however many workspaces have it on. */
  const packOf = (digest: string): Promise<Pack | undefined> => {
    const made = packs.get(digest) ?? makePack(digest);
    packs.set(digest, made);
    return made;
  };
  /** The tools a version has or would have: of code also when it is paused, since its names stay taken. */
  async function makePack(digest: string): Promise<Pack | undefined> {
    const version = state.versions.find((v) => v.digest === digest);
    if (version?.kind !== 'code') {
      const extension = (await reviewed(digest))?.extension;
      return extension === undefined ? undefined : extensionPack(extension);
    }
    const found = code.deployed(version.extensionId, digest);
    if (found !== undefined) return codeExtensionPack(found);
    const text = state.manifests.get(digest);
    const declaration = text === undefined ? undefined : await readCodeDeclaration(text, digest);
    return declaration === undefined ? undefined : codePackOf(declaration, digest);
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
        const pack = await packOf(digest);
        if (pack === undefined) continue;
        try {
          registry.registerPack(pack);
          ids.push(pack.id);
        } catch {
          if (!before.digests.includes(digest))
            throw new ConfigFileError(
              `Workspace "${slug}": the tools of "${pack.id}" cannot be offered next to what it has.`,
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

  // ---- workspaces ---------------------------------------------------------------------------------------------
  const outcomes = new Map<string, Outcome>();
  const SWITCHES = [
    ['customerData', 'customer data'],
    ['writes', 'changes'],
    ['writesExperimental', 'changes on the Cloud Service'],
  ] as const;

  const emails = new Map(state.users.map((u) => [u.id, shownAddress(u.email)]));
  const holders = (workspaceId: string, holds: (g: GrantRecord) => boolean): string[] =>
    state.grants
      .filter((g) => g.workspaceId === workspaceId && holds(g))
      .map((g) => emails.get(g.userId) ?? g.userId);

  /** Returns what the item of the workspace shows of the version. */
  async function pinChange(
    workspaceId: string,
    slug: string,
    pin: Pin,
    was: ConfigState['pins'][number] | undefined,
  ): Promise<string[]> {
    const version = versionOf(pin.digest);
    const moved = was?.digest !== pin.digest;
    let lines: string[] = [];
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
      const deployed = code.isCode(pin.digest) ? code.deployed(pin.id, pin.digest) : undefined;
      wider.push(
        deployed === undefined
          ? `workspace ${slug}: extension ${pin.id} ${was === undefined ? 'switched on' : 'changed to another version'} (${version})`
          : `workspace ${slug}: code extension ${pin.id} switched on (${deployed.declaration.version}): it is code, which is not contained`,
      );
      const to = deployed === undefined ? await reviewed(pin.digest) : undefined;
      if (deployed !== undefined) {
        // Only ever switched on: an import never moves a workspace to another declaration.
        const found = await codeReview(deployed);
        const number = deployed.declaration.version;
        if (!reviews.has(`>${pin.digest}`)) {
          reviews.add(`>${pin.digest}`);
          said.get(pin.digest)?.push(...found.lines);
          needsFlags(`code extension ${pin.id} ${number}`, found);
        }
        lines = [`  what it declares: see extension ${pin.id} ${number}`];
      } else if (to !== undefined) {
        const from = was === undefined ? undefined : await reviewed(was.digest);
        const key = `${from === undefined ? '' : was?.digest}>${pin.digest}`;
        const versions =
          from === undefined ? `${version}` : `${from.extension.manifest.version} -> ${version}`;
        if (!reviews.has(key)) {
          reviews.add(key);
          const into = said.get(pin.digest);
          if (from !== undefined)
            into?.push(`changes from ${from.extension.manifest.version}:`, ...changeLines(from, to));
          // A difference names what changed; the texts themselves are read in the version as it is.
          if (!whole.has(pin.digest)) {
            whole.add(pin.digest);
            into?.push(...(from === undefined ? [] : ['as it is then:']), ...reviewLines(to));
          }
          needsFlags(`extension ${pin.id} ${versions}`, risks(from, to));
        }
        lines = [
          `  ${from === undefined ? 'what it can do' : 'what changes'}: see extension ${pin.id} ${version}`,
        ];
        const before = new Set(
          from === undefined ? [] : toolViews(from.extension.manifest).map((t) => t.name),
        );
        const gained = toolViews(to.extension.manifest)
          .map((t) => t.name)
          .filter((n) => !before.has(n));
        if (gained.length > 0)
          for (const who of holders(workspaceId, (g) => g.extensions.includes(pin.id)))
            wider.push(
              `grant ${who} on ${slug}: gets new tools of ${pin.id} (${gained.length > 3 ? `${gained.length}, named with the extension` : gained.join(', ')})`,
            );
      }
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
    return lines;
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
    const wanted = usable(w, current?.id);
    const quotas = storedQuotas<QuotaSettings>(w.quotas, 'unlimited');
    const record = (id: string): Omit<WorkspaceRecord, 'createdAt'> => ({
      id,
      slug: w.slug,
      name: w.name,
      storeId,
      mode: w.mode,
      ...(credentialId === undefined ? {} : { credentialId }),
      ...(w.storeView === undefined ? {} : { storeView: w.storeView }),
      ...(w.storeAdminUrl === undefined ? {} : { storeAdminUrl: w.storeAdminUrl }),
      packs: w.packs,
      customerData: w.customerData,
      writes: w.writes,
      writesExperimental: w.writesExperimental,
      writeApproval: w.writeApproval,
      ...(quotas === undefined ? {} : { quotas }),
    });

    if (current === undefined) {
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
      const shown: string[] = [];
      for (const pin of wanted)
        shown.push(
          `extension ${pin.id} ${versionOf(pin.digest)}, changes ${words(pin.writes)}`,
          ...(await pinChange(id, w.slug, pin, undefined)),
        );
      const q = quotas ?? {};
      outcomes.set(w.slug, {
        id,
        isNew: true,
        packs: w.packs,
        digests: new Map(wanted.map((p) => [p.id, p.digest])),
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
        ...shown,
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
    // The values are compared, not the words for them.
    const diff = (label: string, a: unknown, b: unknown): string[] =>
      a === b ? [] : [`${label}: ${words(a)} -> ${words(b)}`];
    const differences = [
      ...diff('name', current.name, w.name),
      ...diff('store view', current.storeView, w.storeView),
      ...diff('address of the Admin', current.storeAdminUrl, w.storeAdminUrl),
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
      digests: new Map(on.map((p) => [p.extensionId, p.digest])),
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
    if (w.storeAdminUrl !== undefined && w.storeAdminUrl !== current.storeAdminUrl)
      wider.push(`workspace ${w.slug}: address of the Admin ${w.storeAdminUrl}`);
    const packsAdded = added(current.packs, w.packs);
    if (packsAdded.length > 0) {
      const reached = holders(current.id, (g) => g.packs.some((p) => packsAdded.includes(p)));
      wider.push(
        `workspace ${w.slug}: more packs (${words(packsAdded)})${reached.length === 0 ? '' : `, which reaches ${words(reached)}, who hold one of them already`}`,
      );
    }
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
    const shown: string[] = [];
    for (const pin of pinned)
      shown.push(
        ...(await pinChange(
          current.id,
          w.slug,
          pin,
          on.find((x) => x.extensionId === pin.id),
        )),
      );
    outcomes.set(w.slug, {
      ...asItIs,
      packs: w.packs,
      digests: new Map([...asItIs.digests, ...wanted.map((p) => [p.id, p.digest] as const)]),
      quotas: quotas ?? {},
    });
    item('workspace', w.slug, 'update', [...differences, ...shown]);
  }

  // ---- grants -------------------------------------------------------------------------------------------------
  function grantSwitches(name: string, g: FileGrant, now: GrantRecord | undefined): void {
    if (g.customerData && now?.customerData !== true) switches.push(`grant ${name}: customer data on`);
    if (g.writes && now?.writes !== true) switches.push(`grant ${name}: changes on`);
  }

  /** Said with what needs the flag: an admin can switch such a pack on for the workspace, and the person has it. */
  const laterPacks = (latent: readonly string[]): string =>
    latent.length === 0
      ? ''
      : `, with ${words(latent)} kept for later: the workspace does not have ${latent.length === 1 ? 'it' : 'them'} yet`;
  const removed = new Map(
    (
      await input.removedGrants(
        doc.grants.flatMap((g) => {
          const workspace = outcomes.get(g.workspace);
          const userId = users.get(g.email);
          return workspace === undefined || workspace.isNew || userId === undefined
            ? []
            : [{ workspaceId: workspace.id, userId }];
        }),
      )
    ).map((r) => [`${r.workspaceId} ${r.userId}`, r]),
  );
  /**
   * The quotas that come back with a grant, said with it. Where the person then has more than the file alone, or than
   * they had, it needs the flag.
   */
  function comeBack(
    name: string,
    workspace: QuotaSettings,
    file: GrantQuotaSettings | undefined,
    had: GrantQuotaSettings | undefined,
  ): string[] {
    if (had === undefined) return [];
    const final = { ...had, ...file };
    const now = effectiveQuotas(workspace, final);
    const lifted = new Set([
      ...raised(effectiveQuotas(workspace, file), now),
      ...raised(effectiveQuotas(workspace, had), now),
      // "unlimited" would outlast a quota set later.
      ...QUOTA_FIELDS.filter((f) => final[f] === 'unlimited' && file?.[f] !== 'unlimited'),
    ]);
    if (lifted.size > 0)
      wider.push(
        `grant ${name}: quota raised or removed against the file or what they had (${[...lifted].join(', ')})`,
      );
    return QUOTA_FIELDS.flatMap((f) =>
      had[f] === undefined || file?.[f] !== undefined
        ? []
        : [`quota ${f}: ${had[f]} comes back from the access they had before`],
    );
  }
  const files = new Map(doc.workspaces.map((w) => [w.slug, w]));
  for (const g of doc.grants) {
    const name = `${shownAddress(g.email)} on ${g.workspace}`;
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
    // A pack the workspace does not have stays on the grant, as when a workspace loses one: said, because switching
    // it on there later reaches this person.
    const { packs } = g;
    const latent = packs.filter((p) => !workspace.packs.includes(p));
    const kept =
      latent.length === 0
        ? []
        : [
            `packs the workspace does not have: ${words(latent)} (kept: switched on there later, they reach this person)`,
          ];
    const named = files.get(g.workspace);
    const extensions = g.extensions
      .filter((e) => {
        if (current?.extensions.includes(e)) return true;
        const here = workspace.digests.get(e);
        const ofCode = named?.codeExtensions.find((x) => x.id === e);
        const wanted = ofCode ?? named?.extensions.find((x) => x.id === e);
        // Code that cannot be switched on is not granted either, though the workspace holds it, paused.
        if (ofCode !== undefined && unavailable.get(`${e} ${ofCode.digest}`) !== undefined) {
          missing.push(`grant ${name}: code extension ${e} cannot be switched on here, so not granted`);
          return false;
        }
        if (here !== undefined && here === wanted?.digest) return true;
        missing.push(
          `grant ${name}: extension ${e} ${here === undefined ? 'is not on in the workspace' : 'has another version or content there'}, so not granted`,
        );
        return false;
      })
      .sort();
    const record = (id: string, own = quotas): Omit<GrantRecord, 'createdAt'> => ({
      id,
      workspaceId: workspace.id,
      userId,
      packs: BUILT_IN_PACKS.map((p) => p.id).filter((p) => packs.includes(p)),
      extensions,
      customerData: g.customerData,
      writes: g.writes,
      ...(storeLimit === undefined ? {} : { storeLimit }),
      ...(own === undefined ? {} : { quotas: own }),
    });

    if (current === undefined) {
      const id = fresh('grt');
      // A grant made again goes on with the own quotas of the removed one, under what the file sets (`grants.create`).
      const left = removed.get(`${workspace.id} ${userId}`);
      const own = left?.quotas === undefined ? quotas : { ...left.quotas, ...quotas };
      changes.grants.push(record(id, own));
      if (left !== undefined)
        changes.remade.push({
          workspaceId: workspace.id,
          userId,
          grantId: id,
          ...(left.seen === undefined ? {} : { seen: left.seen }),
          ...(left.grantId === undefined ? {} : { replaces: left.grantId }),
        });
      changes.audit.push(input.audit({ action: 'grant.create', targetId: id, workspaceId: workspace.id }));
      wider.push(`grant ${name}: new${laterPacks(latent)}`);
      grantSwitches(name, g, undefined);
      item('grant', name, 'create', [
        `packs: ${words(packs)}`,
        `extensions: ${words(extensions)}`,
        `customer data: ${words(g.customerData)}`,
        `changes: ${words(g.writes)}`,
        `store limit: ${limitWords(storeLimit)}`,
        ...quotaLines(undefined, own, "the workspace's"),
        ...comeBack(name, workspace.quotas, quotas, left?.quotas),
        ...kept,
      ]);
      continue;
    }

    const differences = [
      ...(sameList(current.packs, packs) ? [] : [`packs: ${words(current.packs)} -> ${words(packs)}`]),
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
    if (packsAdded.length > 0)
      wider.push(
        `grant ${name}: more packs (${words(packsAdded)})${laterPacks(packsAdded.filter((p) => latent.includes(p)))}`,
      );
    const extensionsAdded = added(current.extensions, extensions);
    if (extensionsAdded.length > 0) wider.push(`grant ${name}: more extensions (${words(extensionsAdded)})`);
    if (widens(current.storeLimit, storeLimit))
      wider.push(`grant ${name}: wider store limit (${limitWords(storeLimit)})`);
    const limits = raised(
      effectiveQuotas(workspace.before, current.quotas),
      effectiveQuotas(workspace.quotas, quotas),
    );
    if (limits.length > 0) wider.push(`grant ${name}: quota raised or removed (${limits.join(', ')})`);
    // It would outlast a quota that the workspace gets later.
    const exempt = QUOTA_FIELDS.filter(
      (f) => quotas?.[f] === 'unlimited' && current.quotas?.[f] !== 'unlimited' && !limits.includes(f),
    );
    if (exempt.length > 0)
      wider.push(`grant ${name}: no quota, also when the workspace gets one (${exempt.join(', ')})`);
    grantSwitches(name, g, current);
    changes.grantUpdates.push(record(current.id));
    changes.audit.push(
      input.audit({ action: 'grant.update', targetId: current.id, workspaceId: workspace.id }),
    );
    item('grant', name, 'update', [...differences, ...kept]);
  }

  refuseOverCaps(state, changes, code);

  return {
    plan: { items, switches, wider, missing: [...new Set(missing)], warnings: [...new Set(warnings)] },
    changes,
  };
}
