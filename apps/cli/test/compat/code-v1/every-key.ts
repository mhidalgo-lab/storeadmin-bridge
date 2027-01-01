// SPDX-License-Identifier: Apache-2.0
// Every key and every choice of storeadmin-bridge/code-v1 and of its types, invented. Never edited (ADR-0033): what is
// new gets a new file. It is type checked with the server, so a change of the SDK that breaks an author breaks here.
import { defineExtension, type Plan, type Result, type Store, type StoreError } from 'storeadmin-bridge/sdk';

async function names(store: Store<'notes'>, id: number): Promise<Result> {
  const { rows, total, hasMore } = await store.read('notes', {
    params: {},
    filters: [
      { field: 'note_id', condition: 'eq', value: id },
      { field: 'note_id', condition: 'in', value: [id] },
      { field: 'day', condition: 'gteq', value: '2026-01-01' },
      { field: 'day', condition: 'lteq', value: '2026-12-31' },
      { field: 'title', condition: 'like', value: 'a' },
    ],
    sort: { field: 'day', direction: 'DESC' },
    page: 1,
    limit: 10,
  });
  if (store.signal.aborted) return store.fail('Stopped.', 'Ask again.');
  store.signal.addEventListener('abort', () => undefined);
  return {
    summary: `${rows.length} of ${total ?? 'many'}`,
    notes: [hasMore ? 'More.' : 'All.'],
    record: { view: store.storeView ?? null, personal: store.customerData, list: ['a', 1, true, null] },
    tables: [{ name: 'notes', rows, columns: ['title'] }],
  };
}

const isStoreError = (e: unknown): e is StoreError => e instanceof Error && 'code' in e;

export default defineExtension({
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'every-code-key',
  version: '1.2.3',
  title: 'Every key of a declaration (unofficial)',
  requires: { modules: ['Acme_Notes'] },
  platforms: ['self-managed', 'saas'],
  operations: {
    notes: {
      rest: 'GET /V1/acme/notes',
      search: { note_id: ['eq', 'in'], day: ['gteq', 'lteq'], title: ['like'] },
      sort: ['day'],
      answer: { format: 'json', total: 'total_count', error: 'error' },
    },
    by_kind: {
      rest: 'GET /V1/acme/kinds/{kind}',
      params: {
        kind: { enum: ['open', 'closed'], argument: 'kind_name', description: 'Which kind.' },
        words: { type: 'string', in: 'query', optional: true },
        store: { use: 'store_view', in: 'query' },
        page: { use: 'page', in: 'query' },
        size: { use: 'limit', in: 'query' },
      },
      answer: { format: 'json-string', rows: 'data.items', keyed: true, total: 'data.total' },
    },
    things: {
      graphql: 'query ($id: Int) { acmeThings(id: $id) { items { uid } } }',
      params: { id: { type: 'integer' } },
      answer: { rows: 'data.acmeThings.items' },
    },
    save_note: {
      rest: 'PUT /V1/acme/notes/{noteId}',
      params: { noteId: { type: 'integer', argument: 'note_id' } },
      body: {
        'note.title': {
          type: 'string',
          maxLength: 1000,
          optional: true,
          // Accepted by the server, as in a manifest, though the types do not name them and nothing reads them.
          ...({ argument: 'title', description: 'The new title.' } as object),
        },
        'note.count': { type: 'integer' },
        'note.weight': { type: 'number' },
        'note.notify': { type: 'boolean' },
        'note.state': { enum: ['open', 'closed'], optional: true },
        'note.source': { value: 'assistant' },
        'note.ratio': { value: 2.5 },
      },
      answer: { error: 'errors' },
    },
    add_note: { rest: 'POST /V1/acme/notes', body: { 'note.text': { type: 'string' } } },
  },
  tools: {
    count_notes: {
      title: 'Count notes',
      description: 'Takes every kind of argument that a declaration has, with its bounds.',
      input: {
        text: { type: 'string', minLength: 2, maxLength: 20, description: 'Words.' },
        id: { type: 'integer', min: 1, max: 1000 },
        share: { type: 'number', min: 0.5, max: 1.5, optional: true },
        all: { type: 'boolean', optional: true },
        tags: { type: 'string[]', maxItems: 5, maxLength: 10, optional: true },
        state: { type: 'enum', values: ['open', 'closed'], optional: true },
      },
      reads: {
        notes: { fields: ['note_id', 'title', 'author.email'], personalData: ['author.email'] },
        by_kind: { fields: ['uid'] },
        things: { fields: ['uid'] },
      },
      maxRequests: 5,
      storeScope: 'global',
      async run(input, store) {
        const text: string = input.text;
        const share: number | undefined = input.share;
        const all: boolean | undefined = input.all;
        const tags: readonly string[] | undefined = input.tags;
        const state: 'open' | 'closed' | undefined = input.state;
        try {
          return await names(store, input.id);
        } catch (error) {
          if (!isStoreError(error)) throw error;
          return { summary: `${error.code} ${text} ${share} ${all} ${tags?.length} ${state}` };
        }
      },
    },
    update_note: {
      title: 'Update a note',
      description: 'Proposes a change of one note, with every part of a write.',
      input: { note_id: { type: 'integer' }, notify: { type: 'boolean' } },
      maxRequests: 2,
      storeScope: 'hidden',
      write: {
        operation: 'save_note',
        scope: 'all',
        confirm: [{ title: 'Send a message', when: 'note.notify' }, { title: 'Count it again' }],
        irreversible: true,
        shows: { author: 'Written by' },
      },
      plan(input, store): Plan {
        return {
          params: { id: input.note_id },
          body: { note: { count: 1, weight: 1, notify: input.notify, source: 'assistant', ratio: 2.5 } },
          before: { 'note.title': store.storeView ?? null },
          shows: { author: null },
        };
      },
    },
    add_note: {
      title: 'Add a note',
      description: 'Proposes a new note in one store view, and reads nothing first.',
      input: { text: { type: 'string' } },
      maxRequests: 2,
      storeScope: 'hidden',
      write: { operation: 'add_note', scope: 'store_view' },
      plan: (input) => ({ body: { note: { text: input.text } } }),
    },
  },
});
