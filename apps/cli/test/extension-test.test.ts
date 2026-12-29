// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUNDLED } from '../src/extension/load.ts';
import { test } from '../src/extension/test.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-extension-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const write = (name: string, text: string): string => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
async function command(...args: string[]) {
  const lines: string[] = [];
  const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
  return { code: await test(args, { env: {}, io }), text: lines.join('\n') };
}

const MANIFEST = `
apiVersion: storeadmin-bridge/v1
id: acme-notes
version: 1.0.0
title: Notes for Acme (unofficial)
operations:
  notes: { rest: GET /V1/acme/notes, search: {} }
tools:
  list_notes:
    title: List notes
    description: Lists every note of the module, for tests. Paged.
    operation: notes
    fields: [id]
    storeScope: global
`;
const cases = (rows: number) => `
cases:
  - name: lists notes
    tool: list_notes
    answers: { notes: { items: [{ id: 1 }], total_count: 1 } }
    expect: { rows: ${rows} }
`;

describe('extension test', () => {
  it.each(BUNDLED)('passes the cases of %s, which leave nothing out', async (id) => {
    const r = await command(id);
    expect(r.text).not.toMatch(/^(?:fail|warning|error)/m);
    expect(r.code).toBe(0);
  });

  it('reads tests.yaml next to the manifest, or the file it is given', async () => {
    const manifest = write('extension.yaml', MANIFEST);
    write('tests.yaml', cases(1));
    expect(await command(manifest)).toMatchObject({
      code: 0,
      text: 'ok       lists notes\n\n1 of 1 cases passed.',
    });
    const wrong = await command(manifest, write('other.yaml', cases(2)));
    expect(wrong.code).toBe(1);
    expect(wrong.text).toMatch(/fail {5}lists notes\n {11}expected 2 row\(s\), got 1\n\n0 of 1/);
  });

  it('fails on a file it cannot use, and explains how it is called', async () => {
    const manifest = write('extension.yaml', MANIFEST);
    for (const [args, code, message] of [
      [[manifest, join(dir, 'none.yaml')], 1, /cannot be read/],
      [[manifest, write('bad.yaml', 'cases: []')], 1, /^error {4}cases:/],
      [[write('broken.yaml', 'id: x')], 1, /^error/],
      [[], 2, /Usage/],
      [['a', 'b', 'c'], 2, /Usage/],
    ] as const) {
      const r = await command(...args);
      expect(r.code).toBe(code);
      expect(r.text).toMatch(message);
    }
  });
});
