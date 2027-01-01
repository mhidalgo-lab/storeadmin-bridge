// SPDX-License-Identifier: Apache-2.0
// The file that `admin config export` writes: whole or not there, and never over another one, also where the file
// system has no hard links.
import type * as fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeConfigFile } from '../src/admin/config-commands.ts';

const broken = vi.hoisted(() => ({ write: false, link: false }));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof fs>();
  const fail = (code: string) => Object.assign(new Error(code), { code });
  return {
    ...real,
    // Half of the text, then the disk is full.
    writeFileSync: (to: Parameters<typeof real.writeFileSync>[0], data: string, options?: never) => {
      if (!broken.write) return real.writeFileSync(to, data, options);
      real.writeFileSync(to, data.slice(0, 2), options);
      throw fail('ENOSPC');
    },
    linkSync: (from: string, to: string) => {
      if (broken.link) throw fail('EPERM');
      real.linkSync(from, to);
    },
  };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sab-config-file-'));
});
afterEach(() => {
  Object.assign(broken, { write: false, link: false });
  rmSync(dir, { recursive: true, force: true });
});

describe('writing a configuration file', () => {
  it.each([false, true])('leaves nothing behind when the write fails (force: %s)', (force) => {
    broken.write = true;
    expect(() => writeConfigFile(join(dir, 'c.json'), 'content', force, undefined)).toThrow('could not');
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([false, true])('never replaces a file without force (no hard links: %s)', (link) => {
    broken.link = link;
    const path = join(dir, 'c.json');
    writeConfigFile(path, 'first', false, undefined);
    expect(() => writeConfigFile(path, 'second', false, undefined)).toThrow('--force');
    expect(readFileSync(path, 'utf8')).toBe('first');
    writeConfigFile(path, 'third', true, undefined);
    expect(readFileSync(path, 'utf8')).toBe('third');
    expect(readdirSync(dir)).toEqual(['c.json']);
  });

  it.each([false, true])('leaves a file alone that it did not make (force: %s)', (force) => {
    const path = join(dir, 'c.json');
    const theirs = `${path}.${process.pid}.tmp`;
    writeFileSync(theirs, 'not ours');
    writeConfigFile(path, 'content', force, undefined);
    expect(readFileSync(theirs, 'utf8')).toBe('not ours');
    expect(readFileSync(path, 'utf8')).toBe('content');
  });

  it('keeps the file that is there when a replacement fails', () => {
    const path = join(dir, 'c.json');
    writeFileSync(path, 'first');
    broken.write = true;
    expect(() => writeConfigFile(path, 'second', true, undefined)).toThrow('could not');
    expect(readFileSync(path, 'utf8')).toBe('first');
  });
});
