// SPDX-License-Identifier: Apache-2.0
// Loads code extensions (ADR-0024): modules of the operator that run in this process, with its rights. Nothing is ever
// installed or fetched. `serve` uses this too.
import { Console } from 'node:console';
import { existsSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type CodeCheck,
  createLogger,
  describeThrown,
  parseCodeExtension,
  redact,
} from '@storeadmin-bridge/core';
import { ConfigError } from '../config.ts';

const SDK = 'storeadmin-bridge/sdk';
const PACKAGE = 'sab-code-package:';

/** In the package next to the program; in the repository in core. */
function ownSdk(): string {
  const packed = new URL('./sdk.mjs', import.meta.url);
  return existsSync(fileURLToPath(packed))
    ? packed.href
    : new URL('../../../../packages/core/src/extensions/code/sdk.ts', import.meta.url).href;
}

/** Where a name of a package was looked up from, and what was found. */
const packages = new Map<string, { readonly name: string; readonly from: string; url?: string }>();

let prepared = false;

/** Before any module of an extension is evaluated. */
function prepare(): void {
  if (prepared) return;
  prepared = true;
  // stdout is the protocol: whatever writes with `console`, now and later, writes to stderr.
  const toStderr = new Console({ stdout: process.stderr, stderr: process.stderr });
  const own = toStderr as unknown as Record<string, unknown>;
  const global = console as unknown as Record<string, unknown>;
  for (const key of Object.keys(global)) if (typeof own[key] === 'function') global[key] = own[key];
  syncBuiltinESMExports();
  registerHooks({
    resolve(specifier, context, next) {
      const wanted = packages.get(specifier);
      if (wanted !== undefined) {
        const found = next(wanted.name, { ...context, parentURL: wanted.from });
        wanted.url = found.url;
        return found;
      }
      if (specifier !== SDK) return next(specifier, context);
      try {
        return next(specifier, context);
      } catch {
        // A folder of extensions, such as one mounted into a container, needs no node_modules for it.
        return { url: ownSdk(), shortCircuit: true };
      }
    },
  });
  // A promise that an extension leaves behind must not end the server.
  const logger = createLogger({ level: 'error' });
  process.on('unhandledRejection', (reason) => {
    logger.error('a promise was rejected and nobody waited for it', { reason: describeThrown(reason) });
  });
  // Thrown from a timer, say. Node would print its words, which may be a customer's, and end: here it only ends.
  process.on('uncaughtException', (error) => {
    // Our own messages about a wrong setting hold no data.
    const reason = error instanceof ConfigError ? error.message : describeThrown(error);
    logger.error('an error that nobody caught ended the server', { reason });
    process.exit(1);
  });
}

/** The kind of an error, without its words: they could hold anything of the environment. */
function kindOf(error: unknown): string {
  try {
    const { code, name } = error as { code?: unknown; name?: unknown };
    const kind = typeof code === 'string' ? code : name;
    return typeof kind === 'string' && /^[A-Za-z_]{1,60}$/.test(kind) ? kind : 'an error';
  } catch {
    return 'an error';
  }
}

export type OpenedCode =
  | (CodeCheck & {
      /** The file of the module. */
      readonly file: string;
    })
  | {
      /** Why it could not be loaded: its kind, and for a person at a terminal its words. */
      readonly kind: string;
      readonly detail: string;
      /** What to do, in our words. */
      readonly hint?: string;
    };

const COMMONJS_RE = /^(?:Cannot use import statement outside a module|Unexpected token 'export')/;
const COMMONJS_HINT =
  'Node read it as CommonJS: name it .mts (or .mjs), or put "type": "module" in the package.json next to it.';

/** Evaluates a module, which runs it, and checks its default export. `ref`: a full path or the name of a package. */
export async function openCode(ref: string, base: string): Promise<OpenedCode> {
  prepare();
  // A file has its full path by now; anything else is the name of a package.
  const isFile = isAbsolute(ref);
  let specifier: string;
  if (isFile) specifier = pathToFileURL(ref).href;
  else {
    specifier = `${PACKAGE}${packages.size}`;
    packages.set(specifier, { name: ref, from: pathToFileURL(join(base, 'extensions.js')).href });
  }
  let module: { default?: unknown };
  try {
    module = await import(/* @vite-ignore */ specifier);
  } catch (error) {
    let detail = '';
    try {
      detail = redact(String((error as Error).message)).slice(0, 1_000);
    } catch {
      // Its kind is said all the same.
    }
    const commonjs = error instanceof SyntaxError && COMMONJS_RE.test(detail);
    return { kind: kindOf(error), detail, ...(commonjs ? { hint: COMMONJS_HINT } : {}) };
  }
  const url = isFile ? specifier : packages.get(specifier)?.url;
  const file = url?.startsWith('file:') ? fileURLToPath(url) : ref;
  return { ...(await parseCodeExtension(module.default)), file };
}

/** One that cannot be used stops the start, as any other wrong setting. */
export async function loadCodeExtension(ref: string, base: string) {
  const where = `The code extension "${ref}"`;
  const opened = await openCode(ref, base);
  if ('kind' in opened)
    throw new ConfigError(
      `${where} cannot be loaded (${opened.kind}). ${opened.hint ?? '"storeadmin-bridge extension check <it> --run-code" shows why.'}`,
    );
  const { extension, errors } = opened;
  if (extension === undefined)
    throw new ConfigError(
      `${where} cannot be used: ${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}. "storeadmin-bridge extension check <it> --run-code" shows everything.`,
    );
  return extension;
}
