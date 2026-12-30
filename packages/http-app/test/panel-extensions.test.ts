// SPDX-License-Identifier: Apache-2.0
// The extension library in the panel: review, install exactly what was reviewed, switch on in a workspace, and a hostile
// manifest that stays text.
import { MAX_MANIFEST_CHARS } from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { expectSafe, HOSTILE } from '../../admin-ui/test/helpers.ts';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { countStorage, PAGE_CALLS } from './panel-count.ts';
import { type Client, type Panel, panelApp, type Step } from './panel-harness.ts';

let t: Panel;
afterEach(() => t.close());

const NEXT = CLAIMS.replace('version: 1.0.0', 'version: 1.1.0').replace(
  'Lists every job of the warranty module',
  'Lists each job of the warranty module',
);

async function setup() {
  t = await panelApp();
  const owner = await t.session('owner');
  return { owner, admin: await t.session('admin') };
}

/** As a browser reads an escaped text node. */
const unescaped = (s: string): string =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');

const installFields = (page: Step) => ({
  // A browser drops the first line end of a text area.
  manifest: unescaped(/<textarea name="manifest"[^>]*>\n([\s\S]*?)<\/textarea>/.exec(page.text)?.[1] ?? ''),
  digest: /name="digest" value="([^"]+)"/.exec(page.text)?.[1] ?? '',
});

const paste = (who: Client, manifest: string) =>
  who.submit('/admin/extensions/review', { manifest }, { multipart: true });

/** A file as a browser uploads it. */
async function upload(who: Client, bytes: BlobPart): Promise<Step> {
  const body = new FormData();
  body.append('_csrf', await who.csrf('/admin/extensions'));
  body.append('manifest', new Blob([bytes]), 'extension.yaml');
  return who.fetch('/admin/extensions/review', { method: 'POST', body });
}

async function install(who: Client, manifest: string): Promise<string> {
  const fields = installFields(await paste(who, manifest));
  const res = await who.submit('/admin/extensions', fields, { multipart: true });
  expect(res.location, res.text).toBe('/admin/extensions?flash=installed');
  return fields.digest;
}

describe('the library', () => {
  it('reviews a file, installs that very text and uninstalls it', async () => {
    const { owner } = await setup();
    expect((await owner.get('/admin/extensions')).text).toContain('No extension is installed');
    const text = `# Ünïcode — 保証 🧰\n${CLAIMS}`;
    const shown = await upload(owner, text);
    expect(shown.status, shown.text).toBe(200);
    expect(shown.text).toContain('GET /V1/acme/claims/{id}');
    const fields = installFields(shown);
    expect(fields.manifest).toBe(text);
    const res = await owner.submit('/admin/extensions', fields, { multipart: true });
    expect(res.location).toBe('/admin/extensions?flash=installed');
    // Byte for byte, though a browser sends a text area with CRLF.
    expect((await t.storage.extensions.byDigest(fields.digest))?.manifest).toBe(text);

    const workspace = await t.addWorkspace('harbor');
    await t.enableExtension(workspace.id, fields.digest);
    const page = await owner.get(`/admin/extensions/${encodeURIComponent(fields.digest)}`);
    expect(page.text).toContain(`href="/admin/workspaces/${workspace.id}"`);
    const path = `/admin/extensions/${encodeURIComponent(fields.digest)}/delete`;
    const used = await owner.submit(path, { confirm: 'yes' });
    expect(used.status).toBe(409);
    await t.storage.workspaceExtensions.remove(workspace.id, 'acme-warranty');
    expect((await owner.submit(path)).status).toBe(400);
    expect((await owner.submit(path, { confirm: 'yes' })).location).toBe('/admin/extensions?flash=deleted');
    expect(await t.storage.extensions.byDigest(fields.digest)).toBeUndefined();
  });

  it('takes a file with CRLF line ends', async () => {
    const { owner } = await setup();
    const fields = installFields(await upload(owner, CLAIMS.replaceAll('\n', '\r\n')));
    expect(fields.manifest).toBe(CLAIMS);
  });

  it('refuses another charset, a binary and a too large file in clear words', async () => {
    const { owner } = await setup();
    const latin1 = await upload(owner, new Uint8Array([0x61, 0x3a, 0x20, 0xe9, 0x0a]));
    expect(latin1.status).toBe(422);
    expect(latin1.text).toContain('not UTF-8 text');
    const utf16 = await upload(owner, new Uint8Array([0x61, 0x00, 0x3a, 0x00]));
    expect(utf16.text).toContain('not a text file');
    const binary = await upload(owner, new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    expect(binary.text).toContain('not a text file');
    expect((await upload(owner, '')).text).toContain('choose a file or paste');
    // Over the cap of core, under the cap of the form: core says why.
    const long = await upload(owner, `${CLAIMS}#${'x'.repeat(MAX_MANIFEST_CHARS)}\n`);
    expect(long.status).toBe(422);
    expect(long.text).toContain('larger than 128 KB');
    // The largest manifest core takes, in the widest characters, still fits.
    const widest = `${CLAIMS}#${'保'.repeat(MAX_MANIFEST_CHARS - CLAIMS.length - 2)}\n`;
    expect((await upload(owner, widest)).status).toBe(200);
    expect((await upload(owner, 'x'.repeat(600_000))).status).toBe(413);
  });

  it('installs nothing that was not reviewed', async () => {
    const { owner } = await setup();
    const fields = installFields(await paste(owner, CLAIMS));
    const other = await owner.submit('/admin/extensions', { ...fields, manifest: NEXT }, { multipart: true });
    expect(other.status).toBe(409);
    expect(other.text).toContain('not the text that was reviewed');
    const none = await owner.submit('/admin/extensions', { manifest: CLAIMS }, { multipart: true });
    expect(none.status).toBe(422);
    expect((await t.storage.extensions.list()).items).toEqual([]);
  });

  it('is for owners to change, after a recent sign-in', async () => {
    const { owner, admin } = await setup();
    expect((await admin.get('/admin/extensions')).text).not.toContain('Review a manifest');
    expect((await paste(admin, CLAIMS)).status).toBe(403);
    const fields = installFields(await paste(owner, CLAIMS));
    expect((await admin.submit('/admin/extensions', fields, { multipart: true })).status).toBe(403);

    const stale = await t.session('owner', { authenticatedAt: 0 });
    const res = await stale.submit('/admin/extensions', fields, {
      multipart: true,
      referer: `${t.base}/admin/extensions/review`,
    });
    expect(res.location).toBe('/auth/reauth?return=%2Fadmin%2Fextensions%2Freview');
    expect((await stale.get('/admin/extensions/review')).location).toBe('/admin/extensions');
    expect((await t.storage.extensions.list()).items).toEqual([]);
  });

  it('shows a hostile manifest as text, with what cannot be seen written out', async () => {
    const { owner } = await setup();
    const hostile = CLAIMS.replace(
      'title: Search claims',
      'title: "<img src=x onerror=1> javascript:a()"',
    ).replace('Lists every job', '</textarea><script>alert(1)</script> Lists every job');
    const review = await paste(owner, hostile);
    expect(review.status, review.text).toBe(200);
    expectSafe(review.text);
    expect(review.text).toContain('&lt;img src=x onerror=1&gt; javascript:a()');
    const fields = installFields(review);
    expect(fields.manifest).toBe(hostile);
    await owner.submit('/admin/extensions', fields, { multipart: true });
    expectSafe((await owner.get(`/admin/extensions/${encodeURIComponent(fields.digest)}`)).text);
    expectSafe((await owner.get('/admin/extensions')).text);

    const hidden = await paste(
      owner,
      CLAIMS.replace('title: Search claims', 'title: "Search\\u202e claims"'),
    );
    expect(hidden.status).toBe(422);
    expect(hidden.text).toContain('cannot see');
    expectSafe(hidden.text);

    await t.storage.extensions.install(
      {
        extensionId: 'hostile',
        version: '1.0.0',
        digest: `sha256:${'a'.repeat(64)}`,
        title: HOSTILE,
        manifest: HOSTILE,
      },
      0,
    );
    expectSafe((await owner.get('/admin/extensions')).text);
  });
});

describe('an extension of a workspace', () => {
  it('is previewed, switched on, updated and switched off, and a lost update is refused', async () => {
    const { owner, admin } = await setup();
    const one = await install(owner, CLAIMS);
    const two = await install(owner, NEXT);
    const workspace = await t.addWorkspace('harbor');
    const base = `/admin/workspaces/${workspace.id}`;
    const ext = `${base}/extensions/acme-warranty`;

    const preview = await admin.get(`${base}/extensions/preview?digest=${encodeURIComponent(one)}`);
    expect(preview.status, preview.text).toBe(200);
    expect(preview.text).toContain('name="expect" value=""');
    const on = await admin.submit(ext, { digest: one, expect: '' });
    expect(on.location).toBe(`${base}?flash=saved`);
    expect((await admin.get(base)).text).toContain('Search claims');

    // Two admins read the same page; the second one is told.
    expect((await admin.submit(ext, { digest: two, expect: one })).status).toBe(303);
    const late = await owner.submit(ext, { digest: one, expect: one });
    expect(late.status).toBe(409);
    expect(late.text).toContain('changed since it was read');
    expect((await t.storage.workspaceExtensions.list(workspace.id))[0]?.digest).toBe(two);
    expect((await admin.get(base)).text).toContain('Go back to the previous version (1.0.0)');

    expect((await admin.submit(`${ext}/delete`)).status).toBe(400);
    await admin.submit(`${ext}/delete`, { confirm: 'yes' });
    expect(await t.storage.workspaceExtensions.list(workspace.id)).toEqual([]);
  });

  it('shows every page with few calls', async () => {
    const { owner } = await setup();
    const workspace = await t.addWorkspace('harbor');
    let digest = '';
    for (let i = 0; i < 8; i++) {
      digest = await t.addExtension(CLAIMS.replace('id: acme-warranty', `id: acme-w${i}`));
      await t.enableExtension(workspace.id, digest);
    }
    const calls = countStorage(t);
    const base = `/admin/workspaces/${workspace.id}`;
    for (const path of [
      '/admin/extensions',
      `/admin/extensions/${encodeURIComponent(digest)}`,
      base,
      `${base}/extensions/preview?digest=${encodeURIComponent(digest)}`,
    ]) {
      const res = await owner.get(path);
      expect(res.status, path).toBe(200);
      expect(calls(), path).toBeLessThanOrEqual(PAGE_CALLS);
    }
  });
});
