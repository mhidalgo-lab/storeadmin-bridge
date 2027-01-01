// SPDX-License-Identifier: Apache-2.0
// The code extensions compiled into this Worker (ADR-0024). `pnpm cf:setup --code-extensions` writes the file that
// imports them; a build without it holds none. Nothing is loaded at run time: Workers cannot.
import { type CodeExtension, parseCodeExtension } from '@storeadmin-bridge/core';
import { recordCodeExtensions } from '@storeadmin-bridge/http-app';
import type { Storage } from '@storeadmin-bridge/storage';
import { WorkerConfigError } from './env.ts';

/** One imported module: `name` is for messages. */
export interface CodeModule {
  readonly name: string;
  readonly module: object;
}

/** Checks and records them as `serve` does. One that cannot be used stops the start. */
export async function deployCode(
  modules: readonly CodeModule[],
  storage: Storage,
  now: number,
): Promise<{ readonly extensions: CodeExtension[]; readonly wrote: boolean }> {
  const extensions: CodeExtension[] = [];
  for (const { name, module } of modules) {
    const { extension, errors } = await parseCodeExtension((module as { default?: unknown }).default);
    if (extension === undefined)
      throw new WorkerConfigError(`The code extension "${name}" cannot be used: ${errors[0]}`);
    extensions.push(extension);
  }
  let wrote = false;
  try {
    wrote = await recordCodeExtensions(storage, extensions, now);
  } catch (error) {
    // Names ids and versions only.
    if (error instanceof Error && error.name === 'DeploymentError')
      throw new WorkerConfigError(error.message);
    throw error;
  }
  return { extensions, wrote };
}
