// SPDX-License-Identifier: Apache-2.0
// Reads the extensions that the configuration names, and says which connection has which. An extension that cannot be
// used stops the start, like any other wrong setting: a tool that is silently missing would be harder to notice.
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  builtInRegistry,
  type CodeExtension,
  type Connection,
  catalogueSize,
  codeExtensionInfo,
  codeExtensionPack,
  type Extension,
  type ExtensionCheck,
  type ExtensionInfo,
  extensionInfo,
  extensionPack,
  MAX_CATALOGUE_CHARS,
  MAX_MANIFEST_CHARS,
  type Pack,
  parseExtension,
  RegistryError,
  type ToolRegistry,
} from '@storeadmin-bridge/core';
import { type Config, ConfigError } from '../config.ts';
import { loadCodeExtension } from './code.ts';

/** Come with this package, and are off until a connection names them. */
export const BUNDLED = ['cronjob-manager', 'magefan-blog', 'mage-os-rma'] as const;

/** Whether a name without a path is one of those. */
export const isBundled = (id: string): boolean => (BUNDLED as readonly string[]).includes(id);

export interface LoadedExtensions {
  /** The manifests. */
  readonly loaded: readonly Extension[];
  /** Those that are code (ADR-0024). */
  readonly code: readonly CodeExtension[];
  /** With the built-in tools. */
  readonly registry: ToolRegistry;
  /** What a person could switch on: those of the package and those of the configuration. */
  readonly available: readonly ExtensionInfo[];
  /** The connections with the ids of their extensions. */
  readonly switched: Pick<Config, 'connections'>;
}

/** In the package next to the program; in the repository in its own folder. */
export function bundledFile(id: string): string {
  const packed = fileURLToPath(new URL(`./extensions/${id}.yaml`, import.meta.url));
  if (existsSync(packed)) return packed;
  return fileURLToPath(new URL(`../../../../extensions/${id}/extension.yaml`, import.meta.url));
}

/** The text of a manifest or a tests file. The size is that of the open file, so it cannot be swapped in between. */
export function readText(file: string): { readonly text: string } | { readonly problem: string } {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: 'the file cannot be read' };
    // A character takes at most four bytes.
    if (stat.size > MAX_MANIFEST_CHARS * 4) return { problem: 'the file is too large' };
    return { text: readFileSync(fd, 'utf8') };
  } catch {
    return { problem: 'the file cannot be read' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Reads one manifest. A file that cannot be read is an error of the check, like a wrong manifest. */
export async function readExtension(file: string): Promise<ExtensionCheck> {
  const read = readText(file);
  return 'problem' in read
    ? { errors: [`manifest: ${read.problem}`], warnings: [] }
    : parseExtension(read.text);
}

/** The extensions that come with the package, except those named. One that cannot be read is left out. */
export async function bundledExtensionInfos(
  except: ReadonlySet<string> = new Set(),
): Promise<ExtensionInfo[]> {
  const read = await Promise.all(
    BUNDLED.filter((id) => !except.has(id)).map(
      async (id) => (await readExtension(bundledFile(id))).extension,
    ),
  );
  return read.filter((e) => e !== undefined).map(extensionInfo);
}

/** An id or a tool name that is taken, by another extension or a built-in pack. */
function register(registry: ToolRegistry, where: string, pack: Pack): void {
  try {
    registry.registerPack(pack);
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
    throw new ConfigError(`${where} cannot be used: ${error.message}`);
  }
}

export async function loadExtensions(config: Config): Promise<LoadedExtensions> {
  const loaded: Extension[] = [];
  const registry = builtInRegistry();
  for (const ref of config.extensions) {
    const where = `The extension "${ref.name}"`;
    if (ref.file === undefined && !isBundled(ref.name))
      throw new ConfigError(
        `${where} does not come with this package. These do: ${BUNDLED.join(', ')}. For another one, write the path of its file.`,
      );
    const { extension, errors } = await readExtension(ref.file ?? bundledFile(ref.name));
    if (extension === undefined)
      throw new ConfigError(
        `${where} cannot be used: ${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}. "storeadmin-bridge extension check" shows everything.`,
      );
    if (ref.digest !== undefined && ref.digest !== extension.digest)
      throw new ConfigError(
        `${where} is not the version that was pinned: it changed. Review it with "storeadmin-bridge extension check", then update the digest.`,
      );
    register(registry, where, extensionPack(extension));
    loaded.push(extension);
  }
  const code: CodeExtension[] = [];
  for (const ref of config.codeExtensions) {
    const extension = await loadCodeExtension(ref, config.codeBase);
    const where = `The code extension "${ref}"`;
    const { id } = extension.declaration;
    // Also one that is off: its name must mean one thing.
    if ((BUNDLED as readonly string[]).includes(id))
      throw new ConfigError(`${where} cannot be used: "${id}" comes with this package.`);
    register(registry, where, codeExtensionPack(extension));
    code.push(extension);
  }
  const ids = [...loaded.map((e) => e.manifest.id), ...code.map((e) => e.declaration.id)];
  const connections = config.connections.map((c): Connection => {
    const unknown = c.extensions?.filter((id) => !ids.includes(id)) ?? [];
    if (unknown.length > 0)
      throw new ConfigError(
        `connections.${c.name}.extensions has "${unknown[0]}", which is not one of the extensions of this file${ids.length === 0 ? '' : `: ${ids.join(', ')}`}.`,
      );
    const stray = c.writes?.extensions?.find((id) => !ids.includes(id));
    if (stray !== undefined)
      throw new ConfigError(
        `The connection "${c.name}" allows changes by "${stray}", which is not one of the extensions that are on${ids.length === 0 ? '' : `: ${ids.join(', ')}`}.`,
      );
    return config.extensionsOnEverywhere ? { ...c, extensions: ids } : c;
  });
  // What one connection could offer at most: a client sees the tools of all of them.
  const tools = registry
    .packs()
    .filter((p) => connections.some((c) => registry.packOn(p.id, c)))
    .flatMap((p) => p.tools);
  const size = catalogueSize(tools);
  if (ids.length > 0 && size > MAX_CATALOGUE_CHARS)
    throw new ConfigError(
      `The tools would take ${size} characters of every conversation, and ${MAX_CATALOGUE_CHARS} is the most. Switch off a pack or an extension.`,
    );
  const own = new Set(ids);
  const others = await bundledExtensionInfos(own);
  return {
    loaded,
    code,
    registry,
    available: [...loaded.map(extensionInfo), ...code.map(codeExtensionInfo), ...others],
    switched: { connections },
  };
}
