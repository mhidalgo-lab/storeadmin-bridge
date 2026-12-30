// SPDX-License-Identifier: Apache-2.0
// Runs the wrangler of apps/worker without a shell: Node starts its JavaScript entry, the same on every system.
// Everything that reaches Cloudflare goes through `Wrangler`, so tests put a fake in its place.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WranglerResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `wrangler <args>` in apps/worker. `stdin` is the only way a secret reaches it: every process on the machine can
 * read the arguments of another.
 */
export type Wrangler = (args: readonly string[], stdin?: string) => Promise<WranglerResult>;

const WORKER_DIR = fileURLToPath(new URL('../../apps/worker/', import.meta.url));

function installedEntry(): string {
  const path = createRequire(join(WORKER_DIR, 'package.json')).resolve('wrangler/package.json');
  const { bin } = JSON.parse(readFileSync(path, 'utf8')) as { bin: { wrangler: string } };
  return join(dirname(path), bin.wrangler);
}

export function localWrangler(entry: string = installedEntry(), cwd: string = WORKER_DIR): Wrangler {
  return (args, stdin) =>
    new Promise((resolve, reject) => {
      // Piped streams also tell wrangler that nobody can answer a question of its own.
      const child = spawn(process.execPath, [entry, ...args], { cwd, stdio: 'pipe', windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (d: string) => {
        stdout += d;
      });
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin ?? '');
    });
}
