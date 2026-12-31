// SPDX-License-Identifier: Apache-2.0
// The stdio server from the sources, as a process of its own.
import { loadConfig } from '../src/config.ts';
import { startStdio } from '../src/stdio.ts';

await startStdio(loadConfig(process.env), process.env);
