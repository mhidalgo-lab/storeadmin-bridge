// SPDX-License-Identifier: Apache-2.0
// An extension tool through the Worker, its manifest read from D1.
import { describe, expect, it } from 'vitest';
import { CLAIMS } from '../../../packages/core/test/harness/extension.ts';
import { world } from './world.ts';

describe('an extension on the Worker', () => {
  it('serves a tool of it, in an isolate that has to read the manifest from D1', async () => {
    const w = await world();
    const digest = await w.addExtension(CLAIMS);
    const token = await w.person(['acme-warranty']);
    const fresh = await w.restart();
    const answer = await fresh.call(token, 'acme_warranty_list_tags');
    expect(answer).toContain('blue');
    expect(answer).not.toContain('"isError":true');
    const [row] = (await fresh.runtime.deps.storage.audit.list()).items;
    expect(row).toMatchObject({ action: 'acme_warranty_list_tags', extensionDigest: digest, outcome: 'ok' });
  });

  it('leaves out one whose stored text does not match its digest', async () => {
    const w = await world();
    await w.addExtension(CLAIMS);
    const token = await w.person(['acme-warranty']);
    await w.env.DB?.prepare(
      "UPDATE extension_versions SET manifest = replace(manifest, 'List tags', 'Changed')",
    ).run();
    const fresh = await w.restart();
    const answer = await fresh.call(token, 'acme_warranty_list_tags');
    expect(answer).not.toContain('blue');
    expect(fresh.logs.join()).toContain('does not match the digest');
  });
});
