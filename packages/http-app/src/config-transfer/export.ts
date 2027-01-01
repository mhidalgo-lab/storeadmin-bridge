// SPDX-License-Identifier: Apache-2.0
// The configuration of this server as a file (ADR-0031): people, stores, names of credentials, manifest extensions,
// workspaces and grants. Never a secret: what is read here holds none (`storage/src/config-store.ts`).
import { type ConfigState, QUOTA_FIELDS } from '@storeadmin-bridge/storage';
import { DEFAULT_MAX_REQUEST_BYTES } from '../deps.ts';
import type { CodeExtensions } from './code.ts';
import {
  CONFIG_FILE_FORMAT,
  CONFIG_FILE_MAX_BYTES,
  CONFIG_FILE_VERSION,
  type ConfigDocument,
  ConfigFileError,
  parseConfigFile,
} from './format.ts';
import { installable } from './review.ts';

/** Said with every export, so that nobody takes the file for a backup. */
export const NOT_INCLUDED: readonly string[] = [
  'secrets of credentials, and their user names',
  'personal store logins, which each person adds again',
  'devices, tokens, sign-ins, sessions and approved apps',
  'the audit log, usage counts and changes waiting for approval',
  'settings of the server (environment variables, self registration of apps)',
  'code extensions themselves: they are deployed with the server',
  'installed extension versions that no workspace runs',
];

export interface ExportedConfig {
  /** The content of the file. */
  readonly file: string;
  readonly counts: Readonly<Record<string, number>>;
  /** `store/credential`: to be entered again on the other server. */
  readonly enterAgain: readonly string[];
  readonly notIncluded: readonly string[];
}

/** Order follows names, so that two exports of one configuration compare. */
const sorted = <T>(list: T[], key: (item: T) => string): T[] =>
  list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

const everyQuota = (quotas: object | undefined, unset: 'unlimited' | 'workspace') =>
  Object.fromEntries(
    QUOTA_FIELDS.map((f) => [f, (quotas as Record<string, unknown> | undefined)?.[f] ?? unset]),
  );

export function refuseFull(state: ConfigState): void {
  if (state.full.length > 0)
    throw new ConfigFileError(
      `This server has more ${state.full.join(', ')} than a configuration file holds. Move the whole database instead.`,
    );
}

export async function exportConfig(
  state: ConfigState,
  code: CodeExtensions,
  now: number,
): Promise<ExportedConfig> {
  refuseFull(state);
  const stores = new Map(state.stores.map((s) => [s.id, s.name]));
  const credentials = new Map(state.credentials.map((c) => [c.id, c.name]));
  const people = new Map(state.users.map((u) => [u.id, u]));
  const versions = new Map(state.versions.map((v) => [v.digest, v]));
  const pinsOf = new Map<string, ConfigState['pins'][number][]>();
  for (const p of state.pins) pinsOf.set(p.workspaceId, [...(pinsOf.get(p.workspaceId) ?? []), p]);
  const workspaces = new Map(state.workspaces.map((w) => [w.id, w]));
  const manifests = [...new Set(state.pins.map((p) => p.digest))].filter((d) => !code.isCode(d));
  // The rule of installing, which an import applies: one that no longer passes is named here.
  for (const d of manifests)
    await installable(versions.get(d)?.extensionId as string, state.manifests.get(d) as string);
  const document = {
    format: CONFIG_FILE_FORMAT,
    version: CONFIG_FILE_VERSION,
    createdAt: now,
    people: sorted(
      [...people.values()].map((u) => ({
        email: u.email,
        name: u.name,
        role: u.role,
        disabled: u.disabledAt !== undefined,
      })),
      (p) => p.email,
    ),
    stores: sorted(
      state.stores.map((s) => ({ name: s.name, url: s.url })),
      (s) => s.name,
    ),
    credentials: sorted(
      state.credentials.map((c) => ({
        store: stores.get(c.storeId) as string,
        name: c.name,
        authKind: c.authKind,
      })),
      (c) => `${c.store} ${c.name}`,
    ),
    extensions: sorted(
      manifests.map((digest) => ({
        id: versions.get(digest)?.extensionId as string,
        version: versions.get(digest)?.version as string,
        digest,
        manifest: state.manifests.get(digest) as string,
      })),
      (e) => `${e.id} ${e.version}`,
    ),
    workspaces: sorted(
      state.workspaces.map((w) => {
        const pins = (pinsOf.get(w.id) ?? []).map((p) => ({
          id: p.extensionId,
          digest: p.digest,
          writes: p.writes,
        }));
        return {
          slug: w.slug,
          name: w.name,
          store: stores.get(w.storeId) as string,
          mode: w.mode,
          ...(w.credentialId === undefined ? {} : { credential: credentials.get(w.credentialId) }),
          ...(w.storeView === undefined ? {} : { storeView: w.storeView }),
          ...(w.storeAdminUrl === undefined ? {} : { storeAdminUrl: w.storeAdminUrl }),
          packs: w.packs,
          customerData: w.customerData,
          writes: w.writes === true,
          writesExperimental: w.writesExperimental === true,
          writeApproval: w.writeApproval ?? 'panel',
          quotas: everyQuota(w.quotas, 'unlimited'),
          extensions: pins.filter((p) => !code.isCode(p.digest)),
          codeExtensions: pins
            .filter((p) => code.isCode(p.digest))
            // The number it is deployed under here, or else the one it was recorded with.
            .map((p) => ({
              id: p.id,
              version:
                code.deployed(p.id, p.digest)?.declaration.version ??
                (versions.get(p.digest)?.version as string),
              digest: p.digest,
              writes: p.writes,
            })),
        };
      }),
      (w) => w.slug,
    ),
    grants: sorted(
      state.grants.flatMap((g) => {
        const who = people.get(g.userId);
        const workspace = workspaces.get(g.workspaceId);
        if (who === undefined || workspace === undefined) return [];
        return [
          {
            workspace: workspace.slug,
            email: who.email,
            packs: g.packs,
            extensions: g.extensions,
            customerData: g.customerData,
            writes: g.writes === true,
            storeLimit: g.storeLimit ?? 'all',
            quotas: everyQuota(g.quotas, 'workspace'),
          },
        ];
      }),
      (g) => `${g.workspace} ${g.email}`,
    ),
  };
  const file = `${JSON.stringify(document, null, 1)}\n`;
  // Sent back, it travels as a text inside a request, which makes it longer.
  const bytes = (text: string): number => new TextEncoder().encode(text).length;
  if (bytes(file) > CONFIG_FILE_MAX_BYTES || bytes(JSON.stringify(file)) > DEFAULT_MAX_REQUEST_BYTES - 1024)
    throw new ConfigFileError('The configuration is larger than a configuration file may be.');
  // What is written is what an import accepts.
  const checked: ConfigDocument = parseConfigFile(file);
  return {
    file,
    counts: Object.fromEntries(
      (['people', 'stores', 'extensions', 'workspaces', 'grants'] as const).map((k) => [
        k,
        checked[k].length,
      ]),
    ),
    enterAgain: checked.credentials.map((c) => `${c.store}/${c.name}`),
    notIncluded: NOT_INCLUDED,
  };
}
