// SPDX-License-Identifier: Apache-2.0
// The text of the page of each tool, from its definition: the built-in packs and the extensions that come with the
// package. A description is data: src/render.ts shows its HTML and directives as written.
import {
  ACCESS,
  inputJsonSchema,
  type Pack,
  type StoreScope,
  type ToolDefinition,
  WRITE_ACCESS,
} from '../../packages/core/src/index.ts';

interface Prop {
  readonly type?: string | string[];
  readonly description?: string;
  readonly enum?: unknown[];
}

/** Text inside a table cell. */
const cell = (text: string): string => text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function typeOf(p: Prop): string {
  if (p.enum) return p.enum.map((v) => `\`${cell(String(v))}\``).join(' \\| ');
  return Array.isArray(p.type) ? p.type.join(' \\| ') : (p.type ?? 'object');
}

export const ACCESS_OF: Readonly<Record<ToolDefinition['kind'], string>> = {
  read: 'reads',
  write: 'changes the store, after approval',
  destructive: 'makes a change that cannot be taken back, after approval',
};

const SCOPES: Readonly<Record<StoreScope, string>> = {
  filter: 'results are narrowed to them, and others are refused before any request',
  check: 'the store of a record is checked after reading it; another one answers "not found"',
  global: 'the same for every store',
  hidden: 'cannot be narrowed, so the tool is not offered to a person with a limit',
};

/** The names in the Admin of the store of what the tool needs (System > Extensions > Integrations > API). */
function permissions(name: string): string[] {
  const found = [...ACCESS, ...WRITE_ACCESS].filter((a) => a.tools.includes(name)).map((a) => a.permission);
  return [...new Set(found)];
}

function argumentTable(t: ToolDefinition): string[] {
  const schema = inputJsonSchema(t) as { properties?: Record<string, Prop>; required?: string[] };
  const props = Object.entries(schema.properties ?? {});
  if (props.length === 0) return ['No arguments.'];
  return [
    '| Argument | Type | Required | Description |',
    '|---|---|---|---|',
    ...props.map(
      ([name, p]) =>
        `| \`${name}\` | ${typeOf(p)} | ${schema.required?.includes(name) ? 'yes' : ''} | ${cell(p.description ?? '')} |`,
    ),
  ];
}

/** The page of one tool, without its title. */
export function toolBody(t: ToolDefinition, pack: Pack): string {
  const packed =
    pack.extension !== undefined
      ? `the extension \`${pack.id}\`: off until it is named`
      : `\`${pack.id}\`: ${pack.byDefault ? 'on by default' : 'off until it is named'}`;
  const needed = permissions(t.name);
  const facts = [
    '| Fact | Value |',
    '|---|---|',
    `| Access | ${ACCESS_OF[t.kind]} |`,
    `| Pack | ${packed} |`,
    `| Most requests to the store per call, retries not counted | ${t.cost} |`,
    ...(t.limitedCost === undefined
      ? []
      : [`| The same for a person limited to some stores | ${t.limitedCost} |`]),
    `| For a person limited to some websites or store views | ${SCOPES[t.storeScope]} |`,
    ...(needed.length === 0 ? [] : [`| Permissions in the store | ${needed.map(cell).join('; ')} |`]),
  ];
  return [
    `**${t.title}.** ${t.description}`,
    '',
    '## Arguments',
    '',
    ...argumentTable(t),
    '',
    '## Facts',
    '',
    ...facts,
  ].join('\n');
}

/** The tools of one pack as a table; `href` says where the name of a tool points. */
export function packTable(pack: Pack, href: (name: string) => string): string[] {
  return [
    '| Tool | What it does | Access |',
    '|---|---|---|',
    ...pack.tools.map(
      (t) => `| [\`${t.name}\`](${href(t.name)}) | ${cell(t.title)} | ${ACCESS_OF[t.kind]} |`,
    ),
    '',
  ];
}
