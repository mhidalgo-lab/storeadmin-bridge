// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge extension init --from-store [connection]`: which modules of a store have something to read, and a
// first draft of the manifest for one of them. It only reads the list of modules and the REST schema.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  createBudget,
  createLogger,
  draftManifest,
  ErrorCode,
  isSabError,
  readableModules,
  readCapped,
  SabError,
  type StoreSession,
  statusError,
  systemClock,
  type ToolContext,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import { type Config, ConfigError, loadConfig } from '../config.ts';
import { explain } from '../doctor.ts';
import { createHost, LOOK } from '../stdio.ts';
import type { ExtensionDeps } from './check.ts';
import { BUNDLED, bundledFile, readExtension } from './load.ts';

const USAGE = `Usage:
  storeadmin-bridge extension init --from-store [connection]
                              List the modules of the store that have something to read
  storeadmin-bridge extension init --from-store [connection] --module Vendor_Module [--out file.yaml]
                              Draft a manifest for one of them; the file must not exist yet`;

const NO_SCHEMA = `A draft needs the REST schema of the store. One module with a wrong doc comment can break it for every
service, while all endpoints keep working: the log of the store names it. Without the schema, start by hand from the
etc/webapi.xml of the module (docs/reference/extensions.md).`;

type Look = Pick<ToolContext, 'budget' | 'clock' | 'random' | 'limits'>;

async function readJson(
  session: StoreSession,
  request: Parameters<StoreSession['get']>[0],
  ctx: Look,
): Promise<unknown> {
  const res = await session.get(request, ctx);
  const body = await readCapped(res, ctx.limits.maxResponseBytes);
  if (res.status !== 200) throw statusError(res.status);
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new SabError(ErrorCode.UpstreamError, 'The store answered with something unexpected.');
  }
}

/** Which bundled extension reads each module. */
async function covered(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of BUNDLED) {
    const { extension } = await readExtension(bundledFile(id));
    for (const module of extension?.manifest.requires?.modules ?? []) out.set(module, id);
  }
  return out;
}

function options(args: readonly string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: { 'from-store': { type: 'boolean' }, module: { type: 'string' }, out: { type: 'string' } },
      allowPositionals: true,
    });
    const { module, out } = values;
    if (!values['from-store'] || positionals.length > 1) return undefined;
    if (out !== undefined && module === undefined) return undefined;
    return { connection: positionals[0], module, out };
  } catch {
    return undefined;
  }
}

export async function init(args: readonly string[], { env, io, fetch }: ExtensionDeps): Promise<number> {
  const wanted = options(args);
  if (wanted === undefined) {
    io.err(USAGE);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    io.err(error.message);
    return 2;
  }
  const names = config.connections.map((c) => c.name);
  const name = wanted.connection ?? config.defaultConnection ?? (names.length === 1 ? names[0] : undefined);
  if (name === undefined || !names.includes(name)) {
    io.err(
      names.length === 0
        ? 'No store is configured: see docs/guide/getting-started.md.'
        : `Name one of these connections: ${names.join(', ')}.`,
    );
    return 2;
  }
  if (config.connections.find((c) => c.name === name)?.platform === 'saas') {
    io.err(
      'A draft is made from the REST schema of a store, which Adobe Commerce as a Cloud Service does not publish. Start by hand: docs/guide/extensions.md.',
    );
    return 2;
  }
  const host = createHost(config, env, createLogger({ level: 'error' }), { ...(fetch ? { fetch } : {}) });
  const session = host.contextFor().stores.session(name);
  const ctx: Look = {
    clock: systemClock,
    random: webCryptoRandom,
    budget: createBudget(LOOK.callBudget),
    limits: { ...config.limits, ...LOOK },
  };

  let modules: string[];
  try {
    const body = await readJson(session, { path: '/V1/modules' }, ctx);
    modules = Array.isArray(body) ? body.filter((m): m is string => typeof m === 'string') : [];
  } catch (error) {
    if (!isSabError(error)) throw error;
    io.err(`The list of modules could not be read. ${explain(error)}`);
    return 1;
  }
  let schema: unknown;
  try {
    schema = await readJson(session, 'schema', ctx);
  } catch (error) {
    if (!isSabError(error)) throw error;
    io.err(`The schema of the store could not be read. ${explain(error)}\n${NO_SCHEMA}`);
    return 1;
  }

  const found = readableModules(schema, modules);
  if (wanted.module === undefined) {
    if (found.length === 0) {
      io.out(`No module outside the platform has endpoints that this credential may read on ${name}.`);
      return 0;
    }
    const bundled = await covered();
    const width = Math.max(...found.map((f) => f.module.length));
    io.out(
      `Modules of ${name} with endpoints that this credential may read (those of the platform left out):`,
    );
    for (const { module, endpoints } of found) {
      const by = bundled.get(module);
      io.out(
        `  ${module.padEnd(width)}  ${String(endpoints).padStart(3)}${by === undefined ? '' : `  covered by the extension ${by}`}`,
      );
    }
    io.out(
      `\nDraft a manifest for one:\n  storeadmin-bridge extension init --from-store ${name} --module <module> --out <file>.yaml`,
    );
    return 0;
  }

  const asked = wanted.module.toLowerCase();
  const module = found.find((f) => f.module.toLowerCase() === asked)?.module;
  const draft = module === undefined ? undefined : draftManifest(schema, modules, module);
  if (draft === undefined) {
    io.err(
      module === undefined
        ? 'That module has no endpoints that this credential may read. Leave --module out to see those that have.'
        : 'Nothing of that module can be written in a manifest: the format does not take its paths or parameters.',
    );
    return 1;
  }
  if (wanted.out === undefined) {
    io.out(draft.text.trimEnd());
    return 0;
  }
  try {
    writeFileSync(wanted.out, draft.text, { flag: 'wx' });
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === 'EEXIST';
    io.err(
      exists
        ? `${wanted.out} exists already: a draft never replaces a file.`
        : `${wanted.out} cannot be written.`,
    );
    return 1;
  }
  io.out(
    `Wrote ${wanted.out} with ${draft.tools} tool(s). Fill in every TODO, then:\n  storeadmin-bridge extension check ${wanted.out} ${name}`,
  );
  return 0;
}
