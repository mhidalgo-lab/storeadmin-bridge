// SPDX-License-Identifier: Apache-2.0
// `/admin/extensions`: the library, the review of a manifest and one installed version. The text of a manifest is hostile
// until it is installed: views escape it, and what is installed is the text whose digest was reviewed.
import {
  type ExtensionReviewView,
  extensionPage,
  extensionReviewPage,
  type Inspection,
  type LibraryVersion,
  libraryPage,
} from '@storeadmin-bridge/admin-ui';
import { MAX_MANIFEST_CHARS } from '@storeadmin-bridge/core';
import { invalid } from '../../admin/errors.ts';
import type { Form, Problem, Screens, View } from '../frame.ts';
import { html, redirect } from '../http.ts';
import { confirmed, done, frameOf } from './common.ts';

const LIBRARY = '/admin/extensions';
/** A character takes at most four bytes, line ends included; the rest of the form needs little. */
const MAX_UPLOAD_BYTES = 4 * MAX_MANIFEST_CHARS + 16_384;

type Version = LibraryVersion &
  Inspection & {
    readonly characters: number;
    readonly warnings: readonly string[];
    readonly usedIn: readonly { readonly id: string; readonly name: string }[];
  };

/**
 * The manifest of a form, from a file or a text area. Line ends become LF: a browser turns those of a text area into
 * CRLF, and the text reviewed must be the text installed.
 */
async function manifestOf(form: Form): Promise<string> {
  const value = form.fields.get('manifest');
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value !== null) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(await value.arrayBuffer());
    } catch {
      throw invalid('manifest', 'the file is not UTF-8 text', 'Save it as UTF-8 and send it again.');
    }
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what tells a binary file
  if (/[\u0000-\u0008\u000E-\u001A\u001C-\u001F]/.test(text))
    throw invalid('manifest', 'this is not a text file', 'Send a YAML or JSON manifest saved as UTF-8.');
  if (text.trim() === '') throw invalid('manifest', 'choose a file or paste a manifest');
  return text.replace(/\r\n?/g, '\n');
}

async function library(view: View, problem?: Problem): Promise<string> {
  const page = await view.run<{ items: LibraryVersion[]; next?: string }>('GET', '/extensions', {
    query: { after: view.query.get('after') ?? undefined },
  });
  return libraryPage({ ...frameOf(view, problem), versions: page.items, next: page.next });
}

async function version(view: View, digest: string, problem?: Problem): Promise<string> {
  const found = await view.run<Version>('GET', '/extensions/:digest', { params: { digest } });
  return extensionPage({
    ...frameOf(view, problem),
    version: found,
    characters: found.characters,
    warnings: found.warnings,
    inspection: found,
    usedIn: found.usedIn,
  });
}

export function extensionScreens(on: Screens): void {
  on.page(LIBRARY, (view) => library(view));
  // Where a new sign-in comes back to after a refused install: the text is gone, so start over.
  on.page(`${LIBRARY}/review`, async () => redirect(LIBRARY));
  on.page(`${LIBRARY}/:digest`, (view) => version(view, view.param('digest')));

  on.form(
    `${LIBRARY}/review`,
    async (form) => {
      const manifest = await manifestOf(form);
      const review = await form.run<ExtensionReviewView>('POST', '/extensions/review', {
        body: { manifest },
      });
      return html(extensionReviewPage({ ...frameOf(form), manifest, review }));
    },
    { maxBytes: MAX_UPLOAD_BYTES, again: (form, problem) => library(form, problem) },
  );

  on.form(
    LIBRARY,
    async (form) => {
      const digest = form.text('digest');
      // The API takes a manifest without one; from a page, only what was reviewed is installed.
      if (digest === undefined) throw invalid('digest', 'review the manifest first');
      await form.run('POST', '/extensions', { body: { manifest: await manifestOf(form), digest } });
      return done(LIBRARY, 'installed');
    },
    { maxBytes: MAX_UPLOAD_BYTES, again: (form, problem) => library(form, problem) },
  );

  on.form(
    `${LIBRARY}/:digest/delete`,
    async (form) => {
      confirmed(form);
      await form.run('DELETE', '/extensions/:digest', { params: { digest: form.param('digest') } });
      return done(LIBRARY, 'deleted');
    },
    { again: (form, problem) => version(form, form.param('digest'), problem) },
  );
}
