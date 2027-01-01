// SPDX-License-Identifier: Apache-2.0
// A code extension that vitest.config.ts compiles into one isolate, as `pnpm cf:setup` would into a Worker.
import { defineExtension } from 'storeadmin-bridge/sdk';

export default defineExtension({
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'acme-bundled',
  version: '1.0.0',
  title: 'Bundled tags for Acme (unofficial)',
  operations: { tags: { rest: 'GET /V1/acme/tags', search: {} } },
  tools: {
    count_tags: {
      title: 'Count tags',
      description: 'Counts the tags of the invented module, for tests.',
      input: {},
      reads: { tags: { fields: ['id'] } },
      maxRequests: 1,
      storeScope: 'global',
      async run(_input, store) {
        const { rows } = await store.read('tags');
        // Only the code can say this: no manifest adds anything up.
        return { summary: `The code counted ${rows.length * 21}` };
      },
    },
  },
});
