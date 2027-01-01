// SPDX-License-Identifier: Apache-2.0
// What `extension check` prints of a code extension: all that it declares, with the words the model and a person read.
// What its functions do cannot be shown, and is said first.
import { type CodeExtension, isWrite, servedDescription, servedName } from '@storeadmin-bridge/core';
import type { Io } from '../main.ts';
import { details } from './check.ts';

type Declaration = CodeExtension['declaration'];
type Tool = Declaration['tools'][string];

function argument(name: string, a: Tool['input'][string]): string {
  const bounds = Object.entries(a).filter(
    ([k]) => !['type', 'description', 'optional', 'values'].includes(k),
  );
  const type = a.type === 'enum' ? `one of ${a.values.join(', ')}` : a.type;
  return [
    `${name}: ${type}${a.optional ? ', may be left out' : ''}`,
    ...bounds.map(([k, v]) => `, ${k} ${String(v)}`),
    a.description === undefined ? '' : `. ${a.description}`,
  ].join('');
}

function describeWrites(d: Declaration, io: Io): void {
  const writes = Object.entries(d.tools).filter(([, t]) => t.write !== undefined);
  if (writes.length === 0) return;
  io.out('\n!! THIS EXTENSION CAN CHANGE THE STORE, where its writes are allowed:');
  for (const [name, t] of writes) {
    const w = t.write;
    const op = w === undefined ? undefined : d.operations[w.operation];
    if (w === undefined || op === undefined || !('rest' in op)) continue;
    io.out(`  ${servedName(d.id, name)}: ${op.rest}`);
    for (const [path, f] of Object.entries(op.body ?? {}))
      io.out(
        `    may send ${path}: ${'value' in f ? `always ${JSON.stringify(f.value)}` : `${'enum' in f ? `one of ${f.enum.join(', ')}` : f.type}${f.optional ? ', or not at all' : ''}`}`,
      );
    io.out(
      `    applies to: ${w.scope === 'all' ? 'the whole store' : 'the store view of the argument store_view'}`,
    );
    const labels = Object.entries(w.shows ?? {}).map(([key, label]) => `${key} as "${label}"`);
    if (labels.length > 0) io.out(`    its code may also show: ${labels.join(', ')}`);
    for (const c of w.confirm ?? [])
      io.out(`    box of its own${c.when === undefined ? '' : ` when ${c.when} is true`}: ${c.title}`);
    if (w.irreversible) io.out('    cannot be taken back: box of its own');
    // A failure that the answer reports is shown as it comes.
    for (const line of details(op)) io.out(`    ${line}`);
  }
  io.out('  Its code chooses the values. A person approves each change, and sees every value that is sent.');
}

export function describeCode({ declaration: d, digest }: CodeExtension, io: Io): void {
  io.out(`${d.id} ${d.version}: ${d.title}`);
  io.out(digest);
  io.out(
    '\n!! THIS EXTENSION IS CODE. It runs in the server with all its rights, secrets included, and is not sandboxed.\n' +
      '   What follows is what it declares. Only reading its source, and that of what it imports, says what it does.',
  );
  if (d.requires !== undefined) io.out(`For ${d.requires.modules.join(', ')}`);
  describeWrites(d, io);
  io.out('\nReads:');
  for (const [name, op] of Object.entries(d.operations)) {
    if (isWrite(op)) continue;
    io.out(`  ${name}: ${'rest' in op ? op.rest : op.graphql.replace(/\s+/g, ' ')}`);
    if ('rest' in op && op.search !== undefined)
      io.out(
        `    search by: ${Object.entries(op.search)
          .map(([f, c]) => `${f} (${c.join(', ')})`)
          .join(', ')}`,
      );
    if ('rest' in op && op.sort !== undefined) io.out(`    sort by: ${op.sort.join(', ')}`);
    for (const line of details(op)) io.out(`    ${line}`);
  }
  io.out('\nTools, as the model sees them:');
  for (const [name, t] of Object.entries(d.tools)) {
    const args = Object.entries(t.input).map(([k, a]) => (a.optional ? `[${k}]` : k));
    io.out(`  ${servedName(d.id, name)}(${args.join(', ')})`);
    io.out(`    ${t.title}. ${servedDescription(d, t.description).replace(/\s+/g, ' ')}`);
    for (const [k, a] of Object.entries(t.input)) io.out(`    ${argument(k, a)}`);
    for (const [op, read] of Object.entries(t.reads)) {
      io.out(`    reads ${op}: ${read.fields.join(', ')}`);
      if (read.personalData?.length) io.out(`      customer data: ${read.personalData.join(', ')}`);
    }
    if (t.write !== undefined) io.out('    changes the store: see above');
    io.out(`    at most ${t.maxRequests} request(s) a call. store scope: ${t.storeScope}`);
  }
}
