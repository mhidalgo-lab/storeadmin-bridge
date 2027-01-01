// SPDX-License-Identifier: Apache-2.0
// What `check` and `test` are given: a manifest, or a module that is only loaded when the person says so.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CodeCheck } from '@storeadmin-bridge/core';
import { CODE_FILE_RE, isCodePath, PACKAGE_RE } from '../config.ts';
import { openCode } from './code.ts';
import { BUNDLED } from './load.ts';

export type Target = CodeCheck & { readonly file: string };

const refused = (file: string, why: string): Target => ({ file, errors: [why], warnings: [] });

/**
 * Undefined: a manifest. A module is not loaded without `runCode`, because loading it runs it with the rights of this
 * command.
 */
export async function openTarget(target: string, runCode: boolean): Promise<Target | undefined> {
  const isFile = CODE_FILE_RE.test(target) && (isCodePath(target) || existsSync(target));
  const isPackage =
    !isFile &&
    PACKAGE_RE.test(target) &&
    !/\.ya?ml$/i.test(target) &&
    !(BUNDLED as readonly string[]).includes(target) &&
    !existsSync(target);
  if (!isFile && !isPackage) return undefined;
  if (!runCode)
    return refused(
      target,
      `${isFile ? `${target} is code` : `${target} is not a file here. If it is a package of code`}: loading it runs it, with all that this command may do. Read it first, then run again with --run-code.`,
    );
  const opened = await openCode(isFile ? resolve(target) : target, resolve('.'));
  return 'kind' in opened
    ? refused(
        target,
        `it cannot be loaded (${opened.kind}): ${opened.detail}${opened.hint ? ` ${opened.hint}` : ''}`,
      )
    : opened;
}
