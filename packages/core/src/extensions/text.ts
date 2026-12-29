// SPDX-License-Identifier: Apache-2.0
// From the text of a manifest to an extension. YAML can do more than a manifest needs (aliases that grow without end,
// tags that build other types), so everything beyond plain values is refused before `parseManifest` sees it.
import { isAlias, isMap, parseDocument, visit } from 'yaml';
import { type Manifest, parseManifest } from './manifest.ts';

export const MAX_MANIFEST_CHARS = 131_072;

/** A manifest that was read and accepted, with the digest that identifies this version of it. */
export interface Extension {
  readonly manifest: Manifest;
  /** `sha256:` and 64 hex digits. */
  readonly digest: string;
}

export interface ExtensionCheck {
  readonly extension?: Extension;
  /** Why it is refused. Empty when `extension` is present. */
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** JSON with sorted keys: the same data always gives the same text. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  const entries = Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
}

/**
 * Identifies what a manifest says, as it was written: comments, layout and the order of keys do not count, anything
 * else does. Defaults are not filled in, so a later version of this server gives the same digest.
 */
export async function manifestDigest(source: unknown): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(source)));
  return `sha256:${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** The plain data in a YAML text, or why it is refused. Never repeats the text. */
export function readYaml(text: string): { readonly data: unknown } | { readonly problem: string } {
  if (text.length > MAX_MANIFEST_CHARS) return { problem: `is larger than ${MAX_MANIFEST_CHARS / 1024} KB` };
  try {
    const doc = parseDocument(text, {
      version: '1.2',
      schema: 'core',
      merge: false,
      resolveKnownTags: false,
      stringKeys: true,
      // Not 'silent': that also hides that there is a second document, which nobody would load.
      logLevel: 'error',
    });
    const wrong = doc.errors[0] ?? doc.warnings[0];
    if (wrong !== undefined) {
      const line = wrong.linePos?.[0]?.line;
      return { problem: `is not plain YAML${line === undefined ? '' : ` (line ${line})`}` };
    }
    let problem: string | undefined;
    visit(doc, (_key, node) => {
      const n = node as { anchor?: string; tag?: string } | null;
      if (n === null || typeof n !== 'object') return undefined;
      if (isAlias(node)) problem = 'uses an alias (*name)';
      else if (n.anchor !== undefined) problem = 'uses an anchor (&name)';
      else if (n.tag !== undefined) problem = 'uses a tag (!name)';
      return problem === undefined ? undefined : visit.BREAK;
    });
    if (problem !== undefined) return { problem };
    if (!isMap(doc.contents)) return { problem: 'is not a manifest: it has no keys' };
    return { data: doc.toJS({ maxAliasCount: 0 }) };
  } catch {
    // Such as nesting deeper than the stack.
    return { problem: 'cannot be read as YAML' };
  }
}

/** Reads the text of an `extension.yaml`. Never throws. */
export async function parseExtension(text: string): Promise<ExtensionCheck> {
  const read = readYaml(text);
  if ('problem' in read) return { errors: [`manifest: ${read.problem}`], warnings: [] };
  const { manifest, errors, warnings } = parseManifest(read.data);
  if (manifest === undefined) return { errors, warnings };
  return { extension: { manifest, digest: await manifestDigest(read.data) }, errors, warnings };
}
