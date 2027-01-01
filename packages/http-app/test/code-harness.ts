// SPDX-License-Identifier: Apache-2.0
// An invented code extension over the invented store, in the variants that a deployment could bring.
import { type CodeExtension, parseCodeExtension } from '@storeadmin-bridge/core';
import type { Handler } from '../../core/test/harness/fake-store.ts';
import { createApp } from '../src/index.ts';
import { PUBLIC_URL, type TestApp } from './helpers.ts';

export interface Variant {
  readonly id?: string;
  readonly version?: string;
  /** Of the reading tool: another text is another declaration. */
  readonly description?: string;
  /** Marked as customer data. */
  readonly personal?: boolean;
  /** What the reading function does in place of reading. */
  readonly run?: () => unknown;
}

export async function codeExtension(v: Variant = {}): Promise<CodeExtension> {
  const { extension, errors } = await parseCodeExtension({
    apiVersion: 'storeadmin-bridge/code-v1',
    id: v.id ?? 'acme-tags',
    version: v.version ?? '1.0.0',
    title: 'Tags for Acme (unofficial)',
    operations: {
      tags: { rest: 'GET /V1/acme/tags', search: {} },
      save: {
        rest: 'PUT /V1/things/{id}',
        params: { id: { type: 'integer' } },
        body: { 'thing.label': { type: 'string' } },
      },
    },
    tools: {
      list_tags: {
        title: 'List tags',
        description: v.description ?? 'Lists every tag of the invented module, for tests.',
        input: {},
        reads: { tags: { fields: ['id'], ...(v.personal ? { personalData: ['id'] } : {}) } },
        maxRequests: 1,
        storeScope: 'global',
        async run(_input: unknown, store: { read(name: string): Promise<{ rows: unknown[] }> }) {
          if (v.run !== undefined) return v.run();
          return { tables: [{ name: 'tags', rows: (await store.read('tags')).rows }] };
        },
      },
      set_label: {
        title: 'Set a label',
        description: 'Changes the label of one invented thing, for the tests of writes.',
        input: { id: { type: 'integer' }, label: { type: 'string' } },
        maxRequests: 0,
        storeScope: 'hidden',
        write: { operation: 'save', scope: 'all' },
        plan: (input: { id: number; label: string }) => ({
          params: { id: input.id },
          body: { thing: { label: input.label } },
        }),
      },
    },
  });
  if (extension === undefined) throw new Error(errors.join('; '));
  return extension;
}

export const TAGS = 'acme_tags_list_tags';
export const SET = 'acme_tags_set_label';

export const tagStore: Handler = (r) => {
  if (r.path === '/rest/V1/acme/tags') return [200, { items: [{ id: 'blue' }], total_count: 1 }];
  if (r.path === '/rest/V1/things/7') return [200, { thing: { label: 'old' } }];
  return undefined;
};

/** The same database behind the app of another deployment. */
export function deployment(t: TestApp, codeExtensions: readonly CodeExtension[]): TestApp {
  const deps = { ...t.deps, codeExtensions };
  const app = createApp(deps);
  return {
    ...t,
    app,
    deps,
    post: async (slug, token, body, init = {}) =>
      app.request(`${PUBLIC_URL}/w/${slug}/mcp`, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        ...init,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
      }),
  };
}
