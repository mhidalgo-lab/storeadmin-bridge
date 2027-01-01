// SPDX-License-Identifier: Apache-2.0
// Code extensions in the panel (ADR-0024): shown as code, paused with its reason, and accepted from what was read.
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, recordCodeExtensions } from '../src/index.ts';
import { codeExtension, TAGS, tagStore } from './code-harness.ts';
import { type Panel, panelApp } from './panel-harness.ts';

let t: Panel;
afterEach(() => t.close());

const NOT_CONTAINED = 'Code is not contained';

describe('the panel and a code extension', () => {
  it('shows it as code, and takes a changed declaration only from the page that showed it', async () => {
    const one = await codeExtension();
    const two = await codeExtension({ version: '2.0.0', personal: true });
    // The deployment changes under the panel: the app reads the list each time.
    const deployed = [one];
    t = await panelApp({ handler: tagStore, deps: { codeExtensions: deployed } });
    await recordCodeExtensions(t.storage, [one], 1);
    const owner = await t.session('owner');
    const admin = await t.session('admin');

    const library = await owner.get('/admin/extensions');
    for (const part of [NOT_CONTAINED, 'Tags for Acme (unofficial) 1.0.0', '>code<', '>deployed<'])
      expect(library.text).toContain(part);
    const detail = await owner.get(`/admin/extensions/${encodeURIComponent(one.digest)}`);
    expect(detail.text).toContain(TAGS);
    expect(detail.text).toContain('This is code');
    expect(detail.text).not.toContain('Uninstall');

    const workspace = await t.addWorkspace('harbor');
    const page = `/admin/workspaces/${workspace.id}`;
    const preview = `${page}/extensions/preview?digest=${encodeURIComponent(one.digest)}`;
    expect((await admin.get(preview)).text).toContain(NOT_CONTAINED);
    await admin.submit(`${page}/extensions/acme-tags`, { digest: one.digest, expect: '' });
    expect((await admin.get(page)).text).toContain(NOT_CONTAINED);

    await recordCodeExtensions(t.storage, [two], 2);
    deployed[0] = two;
    // A new app, as a new deployment is: registries are built once.
    Object.assign(t, { app: createApp(t.deps) });
    const paused = await admin.get(page);
    expect(paused.text).toContain('>paused<');
    expect(paused.text).toContain('until an admin reads the difference');
    expect(paused.text).not.toContain('Allow its changes');
    const next = `${page}/extensions/preview?digest=${encodeURIComponent(two.digest)}`;
    expect(paused.text).toContain(next.replaceAll('&', '&amp;'));
    const diff = await admin.get(next);
    for (const part of ['Accept this declaration', 'personal data', 'tags.id'])
      expect(diff.text).toContain(part);
    const done = await admin.submit(`${page}/extensions/acme-tags`, {
      digest: two.digest,
      expect: one.digest,
    });
    expect(done.status, done.text).toBe(303);
    expect((await admin.get(page)).text).not.toContain('>paused<');
  });
});
