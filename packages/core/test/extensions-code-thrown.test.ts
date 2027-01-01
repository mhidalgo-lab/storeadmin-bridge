// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { describeThrown } from '../src/extensions/code/thrown.ts';

const thrown = (message: string, ...lines: string[]): Error => {
  const error = new TypeError(message);
  error.stack = [`TypeError: ${message}`, ...lines].join('\n');
  return error;
};

describe('what is logged of a thrown error', () => {
  it('keeps the places of the stack, on every system, and nothing else', () => {
    const frames = [
      '    at run (file:///srv/own.ts:12:5)',
      '    at file:///srv/own.ts:3:1',
      '    at async Object.plan [as x] (C:\\srv\\own.ts:7:20)',
      '    at /srv/own.js:1:2',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
    ];
    const text = describeThrown(thrown('no order for jane@example.com', ...frames, '  of jane@example.com'));
    expect(text).toBe(['TypeError', ...frames].join('\n'));
  });

  it('takes no time over a stack made to be slow', () => {
    const error = thrown('x', `\tat /${'(/'.repeat(200_000)}`, `    at (/${':1'.repeat(400)}x`);
    const started = performance.now();
    expect(describeThrown(error)).toBe('TypeError');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
