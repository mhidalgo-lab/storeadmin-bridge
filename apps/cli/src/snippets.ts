// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge config <client>`: what to add to an MCP client. Placeholders only, never a real value.
export const CLIENTS = ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'codex', 'gemini-cli'] as const;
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
    case 'cursor':
    case 'gemini-cli':
      return json({ mcpServers: { storeadmin: { ...NPX, env: ENV } } });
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
