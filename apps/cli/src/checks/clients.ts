// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge doctor --clients` (ADR-0032): read the client files, report on the entries that are ours. Strictly
// read-only, no network, and nothing from a file is printed except an entry's name when it is plainly a name.
import { cleanText } from '@storeadmin-bridge/core';
import { checkEntry, type Deprecation, entryKind, type Finding } from './entries.ts';
import { type ConfigFile, configFiles, type Host } from './locations.ts';
import { readConfigFile } from './read.ts';

/** How many entries of ours are reported for one file. */
const MAX_ENTRIES = 500;
/** How many findings are printed, of one entry and of one file. All of them are counted. */
const MAX_ENTRY_FINDINGS = 20;
const MAX_FILE_FINDINGS = 200;
const ORDER = { problem: 0, warning: 1, note: 2 } as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A path for the screen: control, bidi and zero-width characters and line breaks removed. */
export const printable = (text: string): string => cleanText(text).replace(/[\n\t]/g, ' ');

/** An entry's name when it looks like a label; anything else could be a secret pasted in the wrong place. */
function entryName(name: string, index: number): string {
  const label =
    /^[A-Za-z0-9 _.:-]{1,32}$/.test(name) && !/sab[a-z]_/i.test(name) && !/[A-Za-z0-9]{24}/.test(name);
  return label ? `"${name}"` : `number ${index + 1}`;
}

/** Every server entry of a parsed file, those of Claude Code's per-project settings included. */
function entriesOf(file: ConfigFile, document: unknown): Array<{ name: string; entry: unknown }> {
  const out: Array<{ name: string; entry: unknown }> = [];
  const collect = (container: unknown): void => {
    if (!isObj(container)) return;
    for (const key of file.keys) {
      const servers = container[key];
      if (!isObj(servers)) continue;
      for (const [name, entry] of Object.entries(servers)) out.push({ name, entry });
    }
  };
  collect(document);
  if (file.client === 'claude-code' && isObj(document) && isObj(document['projects'])) {
    for (const project of Object.values(document['projects'])) collect(project);
  }
  return out;
}

export async function checkClients(
  host: Host,
  out: (line: string) => void,
  deprecated?: readonly Deprecation[],
): Promise<number> {
  let files = 0;
  let entries = 0;
  let problems = 0;
  let warnings = 0;
  out('Client configuration files (read only; no value from them is printed):');
  const count = ({ level }: Finding): void => {
    if (level === 'problem') problems++;
    else if (level === 'warning') warnings++;
  };
  const report = (finding: Finding, indent: string): void => {
    count(finding);
    out(`${indent}${finding.level}: ${finding.message}`);
  };
  const checkFile = async (file: ConfigFile): Promise<void> => {
    const read = await readConfigFile(file);
    if (read.kind === 'absent') return;
    files++;
    const title = `\n${printable(file.path)} (${file.label})`;
    if (read.kind !== 'parsed') {
      out(title);
      report(
        read.kind === 'broken'
          ? { level: 'problem', message: `The file is ${read.why}: the client cannot read its servers.` }
          : { level: 'warning', message: `The file was not checked: ${read.why}.` },
        '  ',
      );
      return;
    }
    let mine = 0;
    let printed = 0;
    let left = 0;
    for (const [index, { name, entry }] of entriesOf(file, read.document).entries()) {
      const kind = entryKind(entry);
      if (kind === undefined) continue;
      if (mine === MAX_ENTRIES) {
        report(
          { level: 'warning', message: `Only the first ${MAX_ENTRIES} entries of this file were checked.` },
          '  ',
        );
        break;
      }
      if (mine === 0) out(title);
      mine++;
      entries++;
      const found = checkEntry(entry, kind, file.client, deprecated);
      // Claude Code refuses an address without a type.
      const claude = file.client === 'claude-code' || file.label === 'project, Claude Code';
      if (claude && isObj(entry) && typeof entry['url'] === 'string' && entry['type'] === undefined)
        found.push({
          level: 'problem',
          message: 'Claude Code needs "type": "http" next to a server address.',
        });
      const ok = found.every((f) => f.level === 'note');
      out(`  entry ${entryName(name, index)} (${kind})${ok ? ': ok' : ''}`);
      // Problems first, so that what is left out is the least of it.
      found.sort((a, b) => ORDER[a.level] - ORDER[b.level]);
      const shown = Math.min(found.length, MAX_ENTRY_FINDINGS, MAX_FILE_FINDINGS - printed);
      for (const finding of found.slice(0, shown)) report(finding, '    ');
      for (const finding of found.slice(shown)) count(finding);
      printed += shown;
      const more = found.length - shown;
      if (more > 0 && shown > 0) out(`    and ${more} more`);
      else left += more;
    }
    if (left > 0) out(`  and ${left} more findings in this file`);
  };
  for (const file of configFiles(host)) {
    try {
      await checkFile(file);
    } catch {
      // One file of unexpected content does not stop the others. The error is not repeated: it may quote the file.
      out(`\n${printable(file.path)} (${file.label})`);
      report({ level: 'problem', message: 'This file could not be checked.' }, '  ');
    }
  }
  out(
    files === 0
      ? '\nNo client configuration file was found in the known places.'
      : `\nRead ${files} file(s), ${entries} storeadmin-bridge entr${entries === 1 ? 'y' : 'ies'}: ${problems} problem(s), ${warnings} warning(s).`,
  );
  return problems === 0 ? 0 : 1;
}
