// SPDX-License-Identifier: Apache-2.0
// A code extension compiled into the Worker (ADR-0024): the isolate is the bundle that vitest.config.ts makes with the
// entry of `pnpm cf:setup`, on the D1 database this test fills.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import extension from './fixtures/code-extension.ts';
import { mcpRequest, world } from './world.ts';

interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

const TOOL = 'acme_bundled_count_tags';

describe('a code extension on the Worker', () => {
  it('is in the bundle, is recorded at the start and runs once it is switched on', async () => {
    const w = await world();
    const { storage, clock } = w.runtime.deps;
    const early = await w.person();
    const send = async (worker: string, token: string): Promise<string> =>
      (await (env[worker] as Fetcher).fetch(mcpRequest(token, TOOL))).text();
    expect((await storage.extensions.list()).items).toEqual([]);
    await send('ISOLATE_CODE', early);

    const [record] = (await storage.extensions.list()).items;
    expect(record).toMatchObject({ kind: 'code', extensionId: 'acme-bundled', version: '1.0.0' });
    const workspace = await storage.workspaces.bySlug('harbor');
    await storage.workspaceExtensions.set(
      { workspaceId: workspace?.id ?? '', digest: record?.digest ?? '', expect: null },
      clock.now(),
    );
    const token = await w.person(['acme-bundled']);
    expect(await send('ISOLATE_CODE', token)).toContain('The code counted 21');
    // A Worker built without it has no such tool, on the same database. It answers, and says there is no such one:
    // "not the words of the code" would hold for a Worker that does not answer at all.
    const without = await send('ISOLATE_A', token);
    expect(without).toContain(`Tool ${TOOL} not found`);
  });

  it('does not start with one it cannot use, or with a changed one under the same version', async () => {
    const modules = (value: unknown) => ({
      codeModules: [{ name: 'acme-bundled', module: { default: value } }],
    });
    await expect(world({}, modules({ apiVersion: 'nothing' }))).rejects.toThrow(/cannot be used/);
    const w = await world({}, modules(extension));
    const changed = { ...extension, title: 'Another title (unofficial)' };
    const { bootRuntime } = await import('../src/boot.ts');
    await expect(bootRuntime(w.env, modules(changed))).rejects.toThrow(/new version number/);
  });
});
