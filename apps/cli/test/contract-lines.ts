// SPDX-License-Identifier: Apache-2.0
// The public contract of ADR-0033 as sorted text lines, built from the registries the product itself runs on. One line
// per promised thing, so a removal or a narrowing shows as a missing line. `contract.test.ts` compares the lines with
// docs/reference/contract.txt.
import { readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  BUILT_IN_PACKS,
  CODE_SERVER_ARGUMENTS,
  CODE_TIMEOUT_MS,
  codeDeclarationJsonSchema,
  DEFAULT_ITEMS,
  DEFAULT_LIMITS,
  DEFAULT_MAX_NUMBER,
  DEFAULT_TEXT,
  DEFAULT_WRITE_TEXT,
  ERROR_META_KEY,
  ErrorCode,
  type Extension,
  extensionPack,
  fixtureFileJsonSchema,
  inputJsonSchema,
  MAX_CATALOGUE_CHARS,
  MAX_CODE_REQUESTS,
  MAX_ITEMS,
  MAX_MANIFEST_CHARS,
  manifestJsonSchema,
  PROMPTS,
  parseExtension,
  RESOURCES,
  RESULT_META_KEY,
  SERVER_ARGUMENTS,
  type ToolDefinition,
} from '../../../packages/core/src/index.ts';
import { ADMIN_PATH, operations } from '../../../packages/http-app/src/admin/index.ts';
import * as adminSchemas from '../../../packages/http-app/src/admin/schemas.ts';
import { HttpCode } from '../../../packages/http-app/src/codes.ts';
import {
  CONFIG_FILE_FORMAT,
  CONFIG_FILE_SCHEMA,
  CONFIG_FILE_VERSION,
} from '../../../packages/http-app/src/config-transfer/format.ts';
import { MIGRATIONS } from '../../../packages/storage/src/index.ts';
import { WORKER_ENV_KEYS } from '../../worker/src/env.ts';
import { type FlagSpec, GLOBAL_FLAGS } from '../src/admin/args.ts';
import { COMMANDS } from '../src/admin/commands.ts';
import { LOCAL_COMMAND_FLAGS } from '../src/admin/index.ts';
import { ADMIN_ENV_KEYS } from '../src/admin/transport.ts';
import { DOCTOR_FLAGS } from '../src/checks/command.ts';
import { ENV_KEYS, FILE_CONNECTION_KEYS, FILE_CREDENTIAL_KEYS, FILE_KEYS } from '../src/config.ts';
import { EXTENSION_COMMANDS, RUN_CODE_FLAG } from '../src/extension/index.ts';
import { BUNDLED, bundledFile } from '../src/extension/load.ts';
import { KEYCHAIN_VERBS, STORE_FLAGS } from '../src/keychain/command.ts';
import { KINDS } from '../src/keychain/keychain.ts';
import { COMMAND_ALIASES, COMMAND_NAMES } from '../src/main.ts';
import { SERVE_ENV_KEYS } from '../src/serve/env.ts';
import { CLIENTS } from '../src/snippets.ts';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');

type Schema = Record<string, unknown>;

/** Keywords that limit what a caller may send; wording (`description`, `title`, `examples`) is not part of it. */
const LIMITS = [
  'const',
  'format',
  'pattern',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'additionalProperties',
] as const;

/** One line per property, required name and allowed value of a JSON Schema, at every depth. */
export function schemaLines(prefix: string, schema: Schema, path = ''): string[] {
  const at = path === '' ? '.' : path;
  const out: string[] = [];
  const limits = LIMITS.filter((k) => schema[k] !== undefined && typeof schema[k] !== 'object').map(
    (k) => `${k}=${JSON.stringify(schema[k])}`,
  );
  // A changed default changes what a caller gets, so it is part of the line.
  if (schema['default'] !== undefined) limits.push(`default=${JSON.stringify(schema['default'])}`);
  out.push([`${prefix} field ${at} type=${String(schema['type'] ?? 'any')}`, ...limits].join(' '));
  for (const value of (schema['enum'] ?? []) as unknown[])
    out.push(`${prefix} field ${at} value ${JSON.stringify(value)}`);
  for (const name of (schema['required'] ?? []) as string[])
    out.push(`${prefix} field ${at} requires ${name}`);
  const child = (node: unknown, where: string): void => {
    if (typeof node === 'object' && node !== null) out.push(...schemaLines(prefix, node as Schema, where));
  };
  for (const [name, node] of Object.entries((schema['properties'] ?? {}) as Record<string, Schema>))
    child(node, path === '' ? name : `${path}.${name}`);
  // A map with names of its own (`operations`, `tools`): `*` stands for any name.
  child(schema['additionalProperties'], `${path}.*`);
  child(schema['propertyNames'], `${path}.*name`);
  child(schema['items'], `${path}[]`);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const)
    for (const [i, node] of ((schema[key] ?? []) as Schema[]).entries()) child(node, `${at}|${key}${i}`);
  return out;
}

const zodLines = (prefix: string, schema: z.ZodType): string[] =>
  schemaLines(prefix, z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Schema);

/** What a caller of a tool depends on. Descriptions are not part of it. */
export function toolLines(prefix: string, tools: readonly ToolDefinition[]): string[] {
  return tools.flatMap((t) => {
    const p = `${prefix} ${t.name}`;
    return [
      `${p} pack=${t.pack} kind=${t.kind} storeScope=${t.storeScope}`,
      ...schemaLines(p, inputJsonSchema(t)),
    ];
  });
}

/** The text between the brackets that open at `from`, and where they close. */
function bracketed(text: string, from: number): { inner: string; end: number } {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if ('{([<'.includes(text[i] as string)) depth++;
    else if ('})]>'.includes(text[i] as string) && !(text[i] === '>' && text[i - 1] === '=')) {
      depth--;
      if (depth === 0) return { inner: text.slice(from + 1, i), end: i };
    }
  }
  throw new Error('unbalanced brackets in the SDK');
}

const tidy = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .replace(/([([{<]) /g, '$1')
    .replace(/[;,]? ?([)\]}>])(?!=)/g, '$1')
    .replace(/= \| /g, '= ')
    .trim();

/** The members of the body of an interface: cut at `;` outside brackets. */
function members(body: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if ('{([<'.includes(body[i] as string)) i = bracketed(body, i).end;
    else if (body[i] === ';') {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  return [...out, body.slice(start)].map(tidy).filter((m) => m !== '');
}

/**
 * One line per exported name of `storeadmin-bridge/sdk`, and per member of an interface, from its source: the file that
 * is published imports nothing, so its text says all of its types. Types that are not exported but make up exported
 * ones are listed too.
 */
export function sdkLines(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$|(?<=[;{,] )\/\/.*$/gm, '');
  const out: string[] = [];
  const starts = [...code.matchAll(/^(export )?(const|type|interface|function) (\w+)/gm)];
  for (const [i, m] of starts.entries()) {
    const [, exported, kind, name] = m;
    const text = code.slice(m.index, starts[i + 1]?.index ?? code.length);
    const label = `sdk ${exported === undefined ? 'local ' : ''}${kind} ${name}`;
    if (kind === 'interface') {
      let open = 0;
      while (text[open] !== '{') open = text[open] === '<' ? bracketed(text, open).end + 1 : open + 1;
      out.push(`${label}: ${tidy(text.slice(0, open).replace(/^export /, ''))}`);
      out.push(...members(bracketed(text, open).inner).map((line) => `${label} . ${line}`));
    } else if (kind === 'function') {
      let open = 0;
      while (text[open] !== '(') open = text[open] === '<' ? bracketed(text, open).end + 1 : open + 1;
      const body = text.indexOf('{', bracketed(text, open).end);
      out.push(`${label}: ${tidy(text.slice(0, body).replace(/^export /, ''))}`);
    } else {
      out.push(`${label}: ${tidy(text.replace(/^export /, '').replace(/;\s*$/, ''))}`);
    }
  }
  return out;
}

const flagLines = (command: string, spec: FlagSpec): string[] => [
  `cli ${command}`,
  ...Object.entries(spec).map(([flag, kind]) => `cli ${command} --${flag} ${kind}`),
];

function cliLines(): string[] {
  return [
    ...COMMAND_NAMES.map((c) => `cli ${c}`),
    ...Object.entries(COMMAND_ALIASES).map(([alias, c]) => `cli ${c} alias ${alias}`),
    ...flagLines('admin', GLOBAL_FLAGS),
    ...COMMANDS.flatMap((c) => [
      ...flagLines(`admin ${c.words}`, c.flags ?? {}),
      `cli admin ${c.words} arguments=${c.args ?? 0}`,
    ]),
    ...Object.entries(LOCAL_COMMAND_FLAGS).flatMap(([name, spec]) => flagLines(`admin ${name}`, spec)),
    ...KEYCHAIN_VERBS.map((verb) => `cli keychain ${verb}`),
    ...flagLines('keychain store', STORE_FLAGS),
    ...KINDS.map((k) => `cli keychain store --kind value ${k}`),
    ...flagLines('doctor', DOCTOR_FLAGS),
    ...EXTENSION_COMMANDS.map((c) => `cli extension ${c}`),
    `cli extension check --${RUN_CODE_FLAG}`,
    `cli extension test --${RUN_CODE_FLAG}`,
    ...['from-store', 'module', 'out'].map((f) => `cli extension init --${f}`),
    'cli config <client> --remote',
    ...CLIENTS.map((c) => `cli config ${c}`),
  ];
}

function adminApiLines(): string[] {
  return [
    // What `adminApi` serves: the panel's own operations are not part of it.
    ...[...operations().values()]
      .filter((o) => o.spec.own !== true)
      .map((o) => `admin-api route ${o.method} ${ADMIN_PATH}${o.path}`),
    ...Object.entries(adminSchemas).flatMap(([name, schema]) =>
      schema instanceof z.ZodType ? zodLines(`admin-api request ${name}`, schema) : [],
    ),
  ];
}

/**
 * `storeadmin-bridge/sdk` as it is published: what the entry says itself, and the file that it passes on. A name that the
 * entry no longer passes on shows as removed lines.
 */
function publishedSdkLines(): string[] {
  const entry = 'apps/cli/src/sdk.ts';
  const statements = read(entry)
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
    .split(';')
    .map(tidy)
    .filter((s) => s !== '');
  const passed = statements.flatMap((s) => {
    const from = /^export \* from '(.+)'$/.exec(s)?.[1];
    return from === undefined ? [] : sdkLines(readFileSync(new URL(from, new URL(entry, root)), 'utf8'));
  });
  const { exports } = JSON.parse(read('apps/cli/package.json')) as { exports: Record<string, unknown> };
  return [
    `sdk package export ./sdk ${JSON.stringify(exports['./sdk'])}`,
    ...statements.map((s) => `sdk entry ${s}`),
    // What the entry declares itself, next to what it passes on.
    ...sdkLines(read(entry)),
    ...passed,
  ];
}

/** The files that freeze the extension formats: one that is gone is a removed line. */
const frozenLines = (): string[] =>
  ['v1', 'code-v1'].flatMap((dir) =>
    readdirSync(new URL(`apps/cli/test/compat/${dir}/`, root)).map((f) => `extension frozen ${dir}/${f}`),
  );

/** The two extension formats (ADR-0014, ADR-0024), the tests file, and the tools of the extensions in the package. */
async function extensionLines(): Promise<string[]> {
  const bundled = await Promise.all(
    BUNDLED.map(async (id) => {
      const { extension } = await parseExtension(readFileSync(bundledFile(id), 'utf8'));
      return toolLines('extension-tool', extensionPack(extension as Extension).tools);
    }),
  );
  return [
    ...bundled.flat(),
    ...BUNDLED.map((id) => `extension bundled ${id}`),
    ...schemaLines('manifest', manifestJsonSchema()),
    ...schemaLines('code-declaration', codeDeclarationJsonSchema()),
    ...schemaLines('tests-file', fixtureFileJsonSchema()),
    ...SERVER_ARGUMENTS.map((a) => `manifest reserved-argument ${a}`),
    ...CODE_SERVER_ARGUMENTS.map((a) => `code-declaration reserved-argument ${a}`),
    ...Object.entries({
      MAX_MANIFEST_CHARS,
      MAX_CATALOGUE_CHARS,
      DEFAULT_WRITE_TEXT,
      DEFAULT_TEXT,
      DEFAULT_ITEMS,
      DEFAULT_MAX_NUMBER,
      MAX_ITEMS,
      MAX_CODE_REQUESTS,
      CODE_TIMEOUT_MS,
    }).map(([name, value]) => `extension limit ${name}=${value}`),
    ...publishedSdkLines(),
    ...frozenLines(),
  ];
}

function pluginLines(): string[] {
  const dir = 'plugins/storeadmin-bridge';
  const manifest = JSON.parse(read(`${dir}/.claude-plugin/plugin.json`)) as {
    name: string;
    userConfig: Record<string, { type: string; required?: boolean; sensitive?: boolean }>;
  };
  const servers = JSON.parse(read(`${dir}/.mcp.json`)) as { mcpServers: Record<string, unknown> };
  return [
    `plugin ${manifest.name}`,
    // Part of the names of permission rules. How it starts the server is not part of the contract.
    ...Object.keys(servers.mcpServers).map((name) => `plugin mcp-server ${name}`),
    ...Object.entries(manifest.userConfig).map(
      ([key, c]) =>
        `plugin setting ${key} type=${c.type}${c.required ? ' required' : ''}${c.sensitive ? ' sensitive' : ''}`,
    ),
    ...readdirSync(new URL(`${dir}/commands`, root)).map((f) => `plugin command ${f.replace(/\.md$/, '')}`),
    ...readdirSync(new URL(`${dir}/skills`, root)).map((f) => `plugin skill ${f}`),
  ];
}

/** What the last stage of the Dockerfile fixes for people who run the image. */
function dockerLines(): string[] {
  const text = read('docker/Dockerfile').replace(/\\\r?\n\s*/g, ' ');
  const stage = text.slice(text.lastIndexOf('\nFROM '));
  return stage.split('\n').flatMap((line) => {
    const [word = '', ...rest] = line.trim().split(/\s+/);
    if (word === 'ENV') return rest.map((pair) => `docker env ${pair}`);
    if (!['USER', 'VOLUME', 'EXPOSE', 'ENTRYPOINT', 'CMD'].includes(word)) return [];
    return [`docker ${word.toLowerCase()} ${rest.join(' ')}`];
  });
}

export async function contractLines(): Promise<string[]> {
  const env = (mode: string, keys: readonly string[]) => keys.map((k) => `env ${mode} ${k}`);
  const lines = [
    ...toolLines(
      'tool',
      BUILT_IN_PACKS.flatMap((p) => p.tools),
    ),
    ...BUILT_IN_PACKS.map((p) => `pack ${p.id}${p.byDefault ? ' default' : ''}`),
    ...Object.values(ErrorCode).map((c) => `error ${c}`),
    ...Object.values(HttpCode).map((c) => `error http ${c}`),
    `result-meta ${RESULT_META_KEY}`,
    `result-meta ${ERROR_META_KEY}`,
    ...Object.entries(DEFAULT_LIMITS).map(([k, v]) => `limit default ${k}=${v}`),
    ...env('stdio', ENV_KEYS),
    ...env('serve', SERVE_ENV_KEYS),
    ...env('admin', ADMIN_ENV_KEYS),
    ...env('worker', WORKER_ENV_KEYS),
    ...cliLines(),
    ...PROMPTS.flatMap((p) => [`prompt ${p.id}`, ...zodLines(`prompt ${p.id}`, p.arguments)]),
    ...RESOURCES.map((r) => `resource ${r.uri}`),
    ...FILE_KEYS.map((k) => `config-file key ${k}`),
    ...FILE_CONNECTION_KEYS.map((k) => `config-file key connections.*.${k}`),
    ...Object.entries(FILE_CREDENTIAL_KEYS).flatMap(([group, keys]) =>
      keys.map((k) => `config-file key connections.*.${group}.${k}`),
    ),
    `export-format ${CONFIG_FILE_FORMAT} version ${CONFIG_FILE_VERSION}`,
    ...zodLines('export-format', CONFIG_FILE_SCHEMA),
    ...MIGRATIONS.map((m) => `database migration ${m.version}`),
    ...adminApiLines(),
    ...(await extensionLines()),
    ...pluginLines(),
    ...dockerLines(),
  ];
  return [...new Set(lines)].sort();
}

export function compareContract(recorded: readonly string[], current: readonly string[]) {
  const now = new Set(current);
  const before = new Set(recorded);
  return { removed: recorded.filter((l) => !now.has(l)), added: current.filter((l) => !before.has(l)) };
}

export function contractMessage({ removed, added }: ReturnType<typeof compareContract>): string {
  const show = (sign: string, lines: readonly string[]) => lines.map((l) => `  ${sign} ${l}`).join('\n');
  return [
    'The public contract differs from docs/reference/contract.txt (ADR-0033).',
    'A removed or changed line is a removal or a narrowing: it needs an ADR and a changeset.',
    'Read the added lines too: a new "requires" or "reserved-argument" line, a new required member of an SDK interface,',
    'or "value" lines where any text was accepted, narrow as well. A pure addition needs a changeset. Then record it:',
    'UPDATE_CONTRACT=1 pnpm vitest run --project cli contract.test extension-compat',
    removed.length === 0 ? '' : `Removed:\n${show('-', removed)}`,
    added.length === 0 ? '' : `Added:\n${show('+', added)}`,
  ]
    .filter(Boolean)
    .join('\n');
}
