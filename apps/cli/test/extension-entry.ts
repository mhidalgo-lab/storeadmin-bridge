// SPDX-License-Identifier: Apache-2.0
// `extension ...` and `doctor` from the sources, as a process of its own: modules of code are loaded by Node itself, not by vitest.
import { doctor } from '../src/doctor.ts';
import { extension } from '../src/extension/index.ts';

const io = {
  out: (text: string) => process.stdout.write(`${text}\n`),
  err: (text: string) => process.stderr.write(`${text}\n`),
};
const argv = process.argv.slice(2);
process.exitCode =
  argv[0] === 'doctor'
    ? await doctor(undefined, { env: process.env, io })
    : await extension(argv, { env: process.env, io, fetch });
