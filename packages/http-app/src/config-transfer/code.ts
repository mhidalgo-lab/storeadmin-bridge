// SPDX-License-Identifier: Apache-2.0
// What the configuration files need to know of code extensions (ADR-0024). A file names one by id, version and digest
// and never carries code. An import installs none and records no deployment: it only switches on what this server has
// deployed and recorded under the same digest. The answers are those of `codeState` (`../code.ts`), taken from the
// state that the import checks again when it writes.
import type { CodeExtension } from '@storeadmin-bridge/core';
import type { ConfigState } from '@storeadmin-bridge/storage';
import { deployedCode } from '../code.ts';
import type { AppDeps } from '../deps.ts';

export interface CodeExtensions {
  /** Whether a recorded version is code, and not a manifest. */
  isCode(digest: string): boolean;
  /** Whether the id is, or once was, code: such an id takes no manifest. */
  has(id: string): boolean;
  /** Deployed with exactly this declaration. */
  deployed(id: string, digest: string): CodeExtension | undefined;
  /** Why a workspace cannot have it switched on here. Undefined: it can. */
  unavailable(id: string, digest: string): string | undefined;
}

export function codeExtensions(
  deps: Pick<AppDeps, 'codeExtensions' | 'deploymentUnknown'>,
  state: ConfigState,
): CodeExtensions {
  const versions = new Map(state.versions.map((v) => [v.digest, v]));
  const ids = new Set([
    ...state.codeIds,
    ...state.versions.filter((v) => v.kind === 'code').map((v) => v.extensionId),
  ]);
  const deployed = (id: string, digest: string): CodeExtension | undefined => {
    const found = deployedCode(deps, id);
    return found?.digest === digest ? found : undefined;
  };
  return {
    isCode: (digest) => versions.get(digest)?.kind === 'code',
    has: (id) => ids.has(id) || deployedCode(deps, id) !== undefined,
    deployed,
    unavailable(id, digest) {
      if (state.versions.some((v) => v.extensionId === id && v.kind === 'manifest'))
        return 'a manifest extension of this server has this id';
      if (deployed(id, digest) === undefined) {
        if (deployedCode(deps, id) !== undefined) return 'deployed here with another declaration';
        return deps.deploymentUnknown === true && (deps.codeExtensions?.length ?? 0) === 0
          ? 'what the server has deployed is not known beside the database: name it in SAB_CODE_EXTENSIONS, or import through the server'
          : 'not deployed here';
      }
      return versions.get(digest)?.kind === 'code' && versions.get(digest)?.extensionId === id
        ? undefined
        : 'deployed here and not recorded yet: read the extension list of the server, then import again';
    },
  };
}
