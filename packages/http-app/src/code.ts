// SPDX-License-Identifier: Apache-2.0
// The code extensions of this deployment (ADR-0024): checked and recorded once at the start, by `serve` and the Worker.
// What is recorded is the declaration, never code. Nothing here loads anything: the host hands the modules over.
import {
  builtInRegistry,
  type CodeDeclaration,
  type CodeExtension,
  codeExtensionPack,
} from '@storeadmin-bridge/core';
import type { Storage } from '@storeadmin-bridge/storage';
import type { AppDeps } from './deps.ts';

/** Why the server must not start. The message names ids and versions only. */
export class DeploymentError extends Error {
  override readonly name = 'DeploymentError';
}

export const deployedCode = (
  deps: Pick<AppDeps, 'codeExtensions'>,
  extensionId: string,
): CodeExtension | undefined => deps.codeExtensions?.find((e) => e.declaration.id === extensionId);

/** The tools of a declaration that is not deployed, for their names and sizes only: nothing can be called. */
export function codePackOf(declaration: CodeDeclaration, digest: string) {
  const none = () => undefined;
  return codeExtensionPack({
    declaration,
    digest,
    text: '',
    functions: new Map(Object.keys(declaration.tools).map((name) => [name, none] as const)),
  });
}

/** Refuses an id that is taken: by a built-in pack, or by another code extension. */
export function checkCodeExtensions(extensions: readonly CodeExtension[]): void {
  const registry = builtInRegistry();
  for (const extension of extensions)
    try {
      registry.registerPack(codeExtensionPack(extension));
    } catch (error) {
      // The words of the registry: a name, never a value.
      throw new DeploymentError(
        `The code extension "${extension.declaration.id}" cannot be used: ${(error as Error).message}`,
      );
    }
}

/**
 * Records what is deployed, all of it or nothing: a start that fails leaves no part of itself. Safe when several start
 * at once. During a rollout an older deployment records nothing new and goes on with the declaration that it has.
 * `restore` writes back what was removed and leaves the shown numbers alone. True when something was written.
 */
export async function recordCodeExtensions(
  storage: Storage,
  extensions: readonly CodeExtension[],
  now: number,
  options: { readonly restore?: boolean } = {},
): Promise<boolean> {
  checkCodeExtensions(extensions);
  const recorded = await storage.extensions.recordCode(
    extensions.map(({ declaration: { id, version, title }, digest, text }) => ({
      extensionId: id,
      version,
      title,
      digest,
      manifest: text,
    })),
    now,
    options,
  );
  if (typeof recorded === 'string') return recorded === 'recorded';
  const { extensionId: id, version } = recorded;
  throw new DeploymentError(
    recorded.problem === 'manifest-installed'
      ? `The code extension "${id}" has the id of an installed manifest. Switch the manifest off in every workspace and uninstall it, or give the code extension another id.`
      : `The code extension "${id}" declares something else than the version ${version} that this database has recorded. Give it a new version number.`,
  );
}

/**
 * What an id is: code or not, and what of it this server has deployed. An id that was code once stays code, also
 * when its record is gone: it takes no manifest, and a configuration that names it needs that deployment.
 */
export async function codeState(
  deps: Pick<AppDeps, 'storage' | 'codeExtensions'>,
  extensionId: string,
): Promise<{
  readonly code: boolean;
  readonly deployed?: { readonly version: string; readonly digest: string };
}> {
  const found = deployedCode(deps, extensionId);
  if (found !== undefined)
    return { code: true, deployed: { version: found.declaration.version, digest: found.digest } };
  return { code: await deps.storage.extensions.wasCode(extensionId) };
}
