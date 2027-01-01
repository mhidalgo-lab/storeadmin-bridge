// SPDX-License-Identifier: Apache-2.0
// Runs `main` in process with captured output.
import { Readable } from 'node:stream';
import { main } from '../src/main.ts';

export async function cli(args: readonly string[], env: Record<string, string> = {}, stdin?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(
    args,
    {
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      stdin: Readable.from([stdin ?? '']),
    },
    env,
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}
