// SPDX-License-Identifier: Apache-2.0
// What of this checkout is newer than the release it names. The release is the tag v<version>; while that tag does
// not exist yet (the release run creates it), the commit that last set the version stands in.
import { execFileSync } from 'node:child_process';

export interface Release {
  readonly ref: string;
  /** Repository paths that differ from the release, and whether the release had them at all. */
  readonly changed: ReadonlyMap<string, 'new' | 'changed'>;
  /** Whether code the command line is built from changed, so its help may differ from the release's. */
  readonly commandLineChanged: boolean;
  /** Whether anything under these paths differs from the release. */
  readonly differs: (...paths: string[]) => boolean;
  /** Whether a line of the release under this path matches the pattern (an extended regular expression). */
  readonly had: (pattern: string, path: string) => boolean;
}

export function release(root: string, version: string): Release {
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (git('rev-parse', '--is-shallow-repository') === 'true')
    throw new Error('The site needs the git history to mark what is newer than the release: fetch-depth: 0.');
  let ref: string;
  try {
    ref = git('rev-parse', '--verify', `refs/tags/v${version}^{commit}`);
  } catch {
    ref = git(
      'log',
      '-1',
      '--format=%H',
      '-G',
      'export const VERSION =',
      '--',
      'packages/core/src/version.ts',
    );
    if (ref === '') throw new Error(`No tag v${version} and no commit that set the version.`);
  }
  const changed = new Map<string, 'new' | 'changed'>();
  // Against the working tree, so a local build marks what is not committed too.
  for (const line of git('diff', '--name-status', '--no-renames', ref, '--', 'docs').split('\n')) {
    const [status, path] = line.split('\t');
    if (path !== undefined) changed.set(path, status === 'A' ? 'new' : 'changed');
  }
  for (const path of git('ls-files', '--others', '--exclude-standard', '--', 'docs').split('\n'))
    if (path !== '') changed.set(path, 'new');
  const differs = (...paths: string[]): boolean =>
    git('diff', '--name-only', ref, '--', ...paths) !== '' ||
    git('ls-files', '--others', '--exclude-standard', '--', ...paths) !== '';
  const commandLineChanged = differs(
    'apps/cli/src',
    'packages/*/src',
    ':(exclude)packages/core/src/version.ts',
  );
  const had = (pattern: string, path: string): boolean => {
    try {
      git('grep', '-q', '-E', pattern, ref, '--', path);
      return true;
    } catch {
      return false;
    }
  };
  return { ref, changed, commandLineChanged, differs, had };
}
