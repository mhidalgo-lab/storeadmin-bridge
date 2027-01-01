// SPDX-License-Identifier: Apache-2.0
// Code extensions (ADR-0024) in a configuration file: named by id and digest, never their code. Everything an export or
// import needs to know about them is here. A team server loads none yet, so nothing is code and nothing is deployed.
import type { AppDeps } from '../deps.ts';

export interface CodeExtensions {
  /** Is this version of the library code? An export then names it and writes no text of it. */
  isCode(digest: string): boolean;
  /** Is there code with this id on this server? A manifest may not take its id. */
  has(id: string): boolean;
  /** Is this very declaration deployed here, and recorded in the library, so that a workspace can be pinned to it? */
  deployed(id: string, digest: string): boolean;
}

export const NO_CODE: CodeExtensions = { isCode: () => false, has: () => false, deployed: () => false };

export function codeExtensions(_deps: AppDeps): CodeExtensions {
  return NO_CODE;
}
