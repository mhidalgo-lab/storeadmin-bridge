// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge config <client>`: what to add to an MCP client. Placeholders only, never a real value. Two forms:
// the local stdio server (here) and a team server (`--remote`, the builders of the admin panel). Sources and dates of
// each format: docs/reference/clients.md.
import { clientSnippets, serverName, TOKEN_PLACEHOLDER } from '@storeadmin-bridge/admin-ui/snippets';

export const CLIENTS = [
  'claude-code',
  'claude-desktop',
  'cursor',
  'vscode',
  'windsurf',
  'codex',
  'copilot-cli',
  'gemini-cli',
  'zed',
] as const;
export type Client = (typeof CLIENTS)[number];

const SECRETS = {
  SAB_CONSUMER_KEY: 'consumer key',
  SAB_CONSUMER_SECRET: 'consumer secret',
  SAB_ACCESS_TOKEN: 'access token',
  SAB_ACCESS_TOKEN_SECRET: 'access token secret',
} as const;
const ENV: Readonly<Record<string, string>> = {
  SAB_URL: 'https://store.example.com',
  ...Object.fromEntries(Object.entries(SECRETS).map(([k, label]) => [k, `<${label}>`])),
};
const NPX = { command: 'npx', args: ['-y', 'storeadmin-bridge'] };
const json = (value: unknown): string => JSON.stringify(value, null, 2);

export function snippet(client: Client): string {
  switch (client) {
    case 'claude-code':
      // One line and double quotes: the same in every shell, Windows included.
      return [
        'claude mcp add storeadmin',
        ...Object.entries(ENV).map(([k, v]) => `-e ${k}="${v}"`),
        '-- npx -y storeadmin-bridge',
      ].join(' ');
    case 'claude-desktop':
    case 'windsurf':
    case 'gemini-cli':
      return json({ mcpServers: { storeadmin: { ...NPX, env: ENV } } });
    case 'cursor':
      return json({ mcpServers: { storeadmin: { type: 'stdio', ...NPX, env: ENV } } });
    case 'copilot-cli':
      return json({ mcpServers: { storeadmin: { type: 'local', ...NPX, env: ENV, tools: ['*'] } } });
    case 'zed':
      return json({ context_servers: { storeadmin: { ...NPX, env: ENV } } });
    case 'codex':
      return [
        '[mcp_servers.storeadmin]',
        `command = "${NPX.command}"`,
        `args = ${JSON.stringify(NPX.args)}`,
        '',
        '[mcp_servers.storeadmin.env]',
        ...Object.entries(ENV).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
      ].join('\n');
    case 'vscode': {
      // VS Code asks for these once and keeps them itself.
      const id = (k: string) => k.toLowerCase().replaceAll('_', '-');
      return json({
        inputs: Object.entries(SECRETS).map(([k, label]) => ({
          type: 'promptString',
          id: id(k),
          description: `Integration: ${label}`,
          password: true,
        })),
        servers: {
          storeadmin: {
            type: 'stdio',
            ...NPX,
            env: {
              SAB_URL: ENV['SAB_URL'],
              ...Object.fromEntries(Object.keys(SECRETS).map((k) => [k, `\${input:${id(k)}}`])),
            },
          },
        },
      });
    }
  }
}

/** Stands for a workspace endpoint when the caller gave none. No angle brackets: it goes into a shell command. */
export const REMOTE_PLACEHOLDER_URL = 'https://bridge.example.com/w/your-workspace/mcp';

/**
 * A workspace endpoint as it may go into a snippet, or undefined: https (http for this machine only), the path of a
 * workspace, nothing else. The text ends up in a shell command and in configuration files.
 */
export function workspaceEndpoint(value: string): { url: string; slug: string } | undefined {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return undefined;
  }
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return undefined;
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return undefined;
  const slug = /^\/w\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)\/mcp$/.exec(u.pathname)?.[1];
  if (slug === undefined || !/^[A-Za-z0-9.:[\]-]+$/.test(u.host)) return undefined;
  return { url: `${u.origin}${u.pathname}`, slug };
}

/** The team server form for one client, with a placeholder where the device token goes, and where to put it. */
export function remoteSnippet(
  client: Client,
  endpoint: { url: string; slug: string },
): { code: string; where: string } {
  const found = clientSnippets({
    name: serverName(endpoint.slug),
    url: endpoint.url,
    token: TOKEN_PLACEHOLDER,
  }).find((s) => s.id === client);
  if (found === undefined) throw new Error(`no remote snippet for ${client}`);
  return { code: found.code, where: found.where };
}
