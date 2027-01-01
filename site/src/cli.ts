// SPDX-License-Identifier: Apache-2.0
// The command pages, from what the built CLI prints. A command added to the help gets a page without a change here.

export interface Command {
  readonly name: string;
  /** Its lines of the main help, unindented. */
  readonly usage: string;
}

export function parseCommands(help: string): Command[] {
  const lines = help.split('\n');
  const from = lines.indexOf('Usage:');
  if (from === -1) throw new Error('the CLI help has no "Usage:" block');
  const found = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(from + 1)) {
    if (line.trim() === '') break;
    const name = /^ {2}storeadmin-bridge \[?([a-z-]+)/.exec(line)?.[1];
    if (name !== undefined) {
      current = found.get(name) ?? [];
      found.set(name, current);
    }
    // The help aligns descriptions in a far column, which a narrow page would cut off.
    current?.push(
      name === undefined ? `      ${line.trim()}` : line.slice(2).replace(/(\S) {2,}/, '$1\n      '),
    );
  }
  if (found.size === 0) throw new Error('the CLI help lists no command');
  return [...found].map(([name, usage]) => ({ name, usage: usage.join('\n') }));
}

/** How to get the longer help of a command that has one. */
export const DETAILED_HELP: Readonly<Record<string, readonly string[]>> = {
  admin: ['admin', 'help'],
  keychain: ['keychain', 'help'],
  extension: ['extension'],
  // Prints its usage only when the arguments are wrong.
  doctor: ['doctor', '--help'],
};

/** Where the guides say more. Repository paths; a command without an entry has no "See also". */
export const GUIDES: Readonly<Record<string, readonly string[]>> = {
  stdio: ['docs/guide/getting-started.md', 'docs/reference/configuration.md'],
  serve: ['docs/guide/self-hosting.md', 'docs/guide/cloudflare.md'],
  admin: ['docs/guide/self-hosting.md', 'docs/guide/admin-panel.md', 'docs/guide/moving-a-server.md'],
  login: ['docs/reference/configuration.md'],
  doctor: ['docs/guide/getting-started.md', 'docs/reference/configuration.md'],
  keychain: ['docs/reference/configuration.md'],
  config: ['docs/reference/clients.md', 'docs/guide/connect-apps.md'],
  extension: ['docs/guide/extensions.md', 'docs/guide/code-extensions.md'],
};
