// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('only the write runner can make the right to send a change (ADR-0023)', () => {
  const src = join(import.meta.dirname, '../../packages/core/src');
  const using = (word: string) =>
    readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && readFileSync(join(src, f), 'utf8').includes(word))
      .sort();
  expect(using('issueTicket')).toEqual(['writes/runner.ts', 'writes/ticket.ts']);
  expect(using('sendWrite')).toEqual(['commerce/write.ts', 'writes/runner.ts']);
});
