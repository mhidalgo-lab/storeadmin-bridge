// SPDX-License-Identifier: Apache-2.0
// pnpm smoke:stdio: the built CLI as an MCP client would run it. Run after `pnpm build`.
import { fileURLToPath } from 'node:url';
import { smoke } from './smoke.ts';

await smoke(process.execPath, [fileURLToPath(new URL('../apps/cli/dist/index.mjs', import.meta.url))]);
console.log('smoke:stdio: OK');
