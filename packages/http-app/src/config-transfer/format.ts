// SPDX-License-Identifier: Apache-2.0
// The configuration file (ADR-0031): strict shape, hard caps and references. Records name each other (a store, a
// credential, a workspace slug, a person's email), never by id, so a file fits any server. The field rules are those of
// the admin API. The file is hostile input, and a message names a place in it and never a value of it.
import { z } from 'zod';
import {
  extensionId as anyExtensionId,
  code,
  Digest,
  email,
  extensionIds,
  grantQuota,
  label,
  packs,
  quota,
  role,
  storeLimit,
  text,
  userName,
  workspace as workspaceFields,
} from '../admin/schemas.ts';

export const CONFIG_FILE_FORMAT = 'storeadmin-bridge-config';
export const CONFIG_FILE_VERSION = 1;
/** Below the most a request of the admin API may be (1 MiB), with room for the escaping of a text in JSON. */
export const CONFIG_FILE_MAX_BYTES: number = 768 * 1024;
export const CONFIG_FILE_MAX = Object.freeze({
  people: 1000,
  stores: 100,
  credentials: 500,
  extensions: 100,
  workspaces: 200,
  grants: 2000,
});
const MAX_DEPTH = 8;

/** A problem with a configuration file. The message is safe to print. */
export class ConfigFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigFileError';
  }
}

const bad = (where: string, what: string): never => {
  throw new ConfigFileError(`Invalid configuration file: ${where}: ${what}.`);
};

const extensionId = anyExtensionId.max(64);
const pin = z.strictObject({ id: extensionId, digest: Digest, writes: z.boolean() });
const pins = z.array(pin).max(50);
/** Of code, the version too: it is what a person deploys. */
const codePins = z.array(pin.extend({ version: z.string().min(1).max(32) })).max(50);
/** Every figure is written: a file that leaves one out is refused, never read as "no limit". */
const allQuotas = <S extends z.ZodType>(value: S) =>
  z.strictObject({
    callsPerDay: value,
    callsPerMonth: value,
    upstreamPerDay: value,
    upstreamPerMonth: value,
  });

const person = z.strictObject({ email, name: userName, role, disabled: z.boolean() });
const store = z.strictObject({ name: label, url: z.string().min(1).max(500) });
const credential = z.strictObject({
  store: label,
  name: label,
  authKind: z.enum(['oauth', 'bearer', 'admin', 'ims', 'ims-app']),
});
const extension = z.strictObject({
  id: extensionId,
  version: z.string().min(1).max(32),
  digest: Digest,
  manifest: z.string().min(1).max(524_288),
});
const workspace = z.strictObject({
  slug: workspaceFields.slug,
  name: workspaceFields.name,
  store: label,
  mode: z.enum(['shared', 'personal']),
  credential: label.optional(),
  storeView: code.optional(),
  storeAdminUrl: text(200).optional(),
  packs,
  customerData: z.boolean(),
  writes: z.boolean(),
  writesExperimental: z.boolean(),
  writeApproval: z.enum(['panel', 'client']),
  quotas: allQuotas(z.union([quota, z.literal('unlimited')])),
  extensions: pins,
  /** Code that has to be deployed on the server (ADR-0024): named, never carried. */
  codeExtensions: codePins,
});
const grant = z.strictObject({
  workspace: workspaceFields.slug,
  email,
  packs,
  extensions: extensionIds,
  customerData: z.boolean(),
  writes: z.boolean(),
  /** Always written: nothing left out means the whole store. */
  storeLimit: z.union([z.literal('all'), storeLimit]),
  /** `workspace`: the grant follows the figure of the workspace. */
  quotas: allQuotas(z.union([grantQuota, z.literal('workspace')])),
});

/** The shape of the file: part of the public contract (ADR-0031). */
export const CONFIG_FILE_SCHEMA = z.strictObject({
  format: z.literal(CONFIG_FILE_FORMAT),
  version: z.literal(CONFIG_FILE_VERSION),
  createdAt: z.number().int().min(0),
  people: z.array(person).max(CONFIG_FILE_MAX.people),
  stores: z.array(store).max(CONFIG_FILE_MAX.stores),
  credentials: z.array(credential).max(CONFIG_FILE_MAX.credentials),
  extensions: z.array(extension).max(CONFIG_FILE_MAX.extensions),
  workspaces: z.array(workspace).max(CONFIG_FILE_MAX.workspaces),
  grants: z.array(grant).max(CONFIG_FILE_MAX.grants),
});

export type ConfigDocument = z.output<typeof CONFIG_FILE_SCHEMA>;
export type FileWorkspace = ConfigDocument['workspaces'][number];
export type FileGrant = ConfigDocument['grants'][number];

/**
 * What `JSON.parse` accepts and a configuration may not hold: a key twice (the last would win unseen), a key that names
 * the prototype, and deep nesting. `text` has parsed already.
 */
function refuseHidden(json: string): void {
  /** One entry for each open object or list; an object has the keys seen in it. */
  const open: (Set<string> | undefined)[] = [];
  let keyNext = false;
  for (let at = 0; at < json.length; at++) {
    const c = json[at];
    if (c === '{' || c === '[') {
      open.push(c === '{' ? new Set() : undefined);
      if (open.length > MAX_DEPTH) bad('the file', 'is nested too deeply');
      keyNext = c === '{';
    } else if (c === '}' || c === ']') {
      open.pop();
      keyNext = false;
    } else if (c === ',') keyNext = open.at(-1) !== undefined;
    else if (c === '"') {
      let end = at + 1;
      while (json[end] !== '"') end += json[end] === '\\' ? 2 : 1;
      if (keyNext) {
        const key = JSON.parse(json.slice(at, end + 1)) as string;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype')
          bad('the file', 'has a key that is not allowed');
        const seen = open.at(-1) as Set<string>;
        if (seen.has(key)) bad('the file', 'has a key twice');
        seen.add(key);
        keyNext = false;
      }
      at = end;
    }
  }
}

/** Control, format (bidi, zero width) and line separator characters. */
const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * A manifest is not held to this: its rule is the one of installing it (`manifests.ts`), which looks at what it says
 * and lets a byte order mark or a joiner in a comment pass. What installs must also move.
 */
function refuseCharacters(value: unknown, key = ''): void {
  if (typeof value === 'string') {
    if (key !== 'manifest' && UNSAFE_RE.test(value))
      bad('the file', 'has a text with control or direction characters');
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) refuseCharacters(v, Array.isArray(value) ? key : k);
}

/** The extension a place in the file is about, when its id is one: ids are safe to repeat. */
function namedExtension(value: unknown, path: ReadonlyArray<PropertyKey>): string {
  const [list, at] = path;
  if (list !== 'extensions' || typeof at !== 'number') return '';
  const id = (value as { extensions?: Array<{ id?: unknown }> }).extensions?.[at]?.id;
  return extensionId.safeParse(id).success ? ` (extension "${String(id)}")` : '';
}

const KNOWN = new Set(
  [CONFIG_FILE_SCHEMA, person, store, credential, extension, workspace, grant, pin]
    .flatMap((s) => Object.keys(s.shape))
    .concat(['websites', 'storeViews', 'callsPerDay', 'callsPerMonth', 'upstreamPerDay', 'upstreamPerMonth']),
);

/** `workspaces[3].packs`: only our own field names; anything else in a path comes from the file and is not repeated. */
function place(path: ReadonlyArray<PropertyKey>): string {
  let out = '';
  for (const part of path) {
    if (typeof part === 'number') out += `[${part}]`;
    else if (typeof part === 'string' && KNOWN.has(part)) out += out === '' ? part : `.${part}`;
    else break;
  }
  return out === '' ? 'the file' : out;
}

function unique(list: string, keys: readonly string[]): void {
  const seen = new Set<string>();
  const at = keys.findIndex((k) => seen.size === seen.add(k).size);
  if (at >= 0) bad(`${list}[${at}]`, 'appears twice');
}

/** Every name the file uses is a record of the file. Names hold no space, so a space separates the parts of a key. */
function references(doc: ConfigDocument): void {
  unique(
    'people',
    doc.people.map((p) => p.email),
  );
  unique(
    'stores',
    doc.stores.map((s) => s.name),
  );
  unique(
    'credentials',
    doc.credentials.map((c) => `${c.store} ${c.name}`),
  );
  unique(
    'extensions',
    doc.extensions.map((e) => e.digest),
  );
  unique(
    'extensions',
    doc.extensions.map((e) => `${e.id} ${e.version}`),
  );
  unique(
    'workspaces',
    doc.workspaces.map((w) => w.slug),
  );
  unique(
    'grants',
    doc.grants.map((g) => `${g.workspace} ${g.email}`),
  );
  const people = new Set(doc.people.map((p) => p.email));
  const stores = new Set(doc.stores.map((s) => s.name));
  const credentials = new Map(doc.credentials.map((c) => [`${c.store} ${c.name}`, c]));
  const extensions = new Set(doc.extensions.map((e) => `${e.id} ${e.digest}`));
  const workspaces = new Map(doc.workspaces.map((w) => [w.slug, w]));
  const manifestIds = new Set(doc.extensions.map((e) => e.id));
  doc.credentials.forEach((c, n) => {
    if (!stores.has(c.store)) bad(`credentials[${n}].store`, 'names no store of the file');
  });
  doc.workspaces.forEach((w, n) => {
    const at = `workspaces[${n}]`;
    if (!stores.has(w.store)) bad(`${at}.store`, 'names no store of the file');
    if ((w.mode === 'shared') !== (w.credential !== undefined))
      bad(`${at}.credential`, 'belongs to shared workspaces, and only to them');
    if (w.credential !== undefined) {
      const c = credentials.get(`${w.store} ${w.credential}`);
      if (c === undefined) bad(`${at}.credential`, 'names no credential of that store in the file');
      else if (c.authKind === 'ims-app')
        bad(`${at}.credential`, 'is an Adobe app, which signs in for no workspace');
    }
    unique(
      `${at}.extensions`,
      [...w.extensions, ...w.codeExtensions].map((e) => e.id),
    );
    if (w.extensions.some((e) => !extensions.has(`${e.id} ${e.digest}`)))
      bad(`${at}.extensions`, 'names an extension version that is not in the file');
    if (w.codeExtensions.some((e) => manifestIds.has(e.id)))
      bad(`${at}.codeExtensions`, 'names the id of a manifest of the file');
  });
  doc.grants.forEach((g, n) => {
    const w = workspaces.get(g.workspace);
    if (w === undefined) bad(`grants[${n}].workspace`, 'names no workspace of the file');
    else {
      const on = new Set([...w.extensions, ...w.codeExtensions].map((e) => e.id));
      if (g.extensions.some((e) => !on.has(e)))
        bad(`grants[${n}].extensions`, 'names an extension that is not on in its workspace');
    }
    if (!people.has(g.email)) bad(`grants[${n}].email`, 'names nobody in the file');
  });
}

/** Size, JSON, hidden things, shape, caps and references. Throws `ConfigFileError` on the first problem. */
export function parseConfigFile(file: string): ConfigDocument {
  if (file.length > CONFIG_FILE_MAX_BYTES || new TextEncoder().encode(file).length > CONFIG_FILE_MAX_BYTES)
    throw new ConfigFileError(`The file is larger than ${CONFIG_FILE_MAX_BYTES} bytes.`);
  let value: unknown;
  try {
    value = JSON.parse(file);
  } catch {
    // Never the message of the parser: it quotes the file.
    throw new ConfigFileError('The file is not JSON.');
  }
  refuseHidden(file);
  const head = (value !== null && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  if (head['format'] !== CONFIG_FILE_FORMAT)
    throw new ConfigFileError('This is not a storeadmin-bridge configuration file.');
  if (head['version'] !== CONFIG_FILE_VERSION)
    throw new ConfigFileError('This configuration file has a version this release does not read.');
  refuseCharacters(value);
  const result = CONFIG_FILE_SCHEMA.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const what =
      issue === undefined
        ? 'is not valid'
        : issue.code === 'unrecognized_keys'
          ? 'has unknown fields'
          : issue.message;
    return bad(`${place(issue?.path ?? [])}${namedExtension(value, issue?.path ?? [])}`, what);
  }
  references(result.data);
  return result.data;
}
