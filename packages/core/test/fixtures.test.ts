// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { type Extension, parseExtension, runFixtures } from '../src/index.ts';
import { CLAIMS } from './harness/extension.ts';

const extensionOf = async (yaml: string): Promise<Extension> => {
  const { extension, errors } = await parseExtension(yaml);
  if (extension === undefined) throw new Error(errors.join('; '));
  return extension;
};
const run = async (cases: unknown[], manifest = CLAIMS) =>
  runFixtures(await extensionOf(manifest), JSON.stringify({ cases }));
/** The failures of one case. */
const failures = async (one: Record<string, unknown>, manifest = CLAIMS) =>
  (await run([{ name: 'a', ...one }], manifest)).cases[0]?.failures;

const CLAIM = { id: 1, status: 1, store_id: 1, email: 'ada@example.com', owner: { name: 'Ada' } };
const search = {
  tool: 'search_claims',
  answers: {
    claims: { items: [CLAIM], total_count: 1 },
    statuses: { items: [{ id: 1, label: 'Open' }], total_count: 1 },
  },
};

describe('the cases of an extension', () => {
  it('run through the tools, with labels, store views and customer data', async () => {
    const report = await run([
      { name: 'hidden', ...search, expect: { rows: 1, shows: ['Open'], hides: ['ada@example.com', 'Ada'] } },
      { name: 'shown', ...search, customer_data: true, expect: { shows: ['ada@example.com', 'Ada'] } },
      { name: 'in a view', ...search, args: { store_view: 'default' } },
      { name: 'graphql', tool: 'list_notes', answers: { notes: { data: { acmeNotes: { items: [] } } } } },
    ]);
    expect(report.cases.flatMap((c) => c.failures)).toEqual([]);
    expect(report.errors).toEqual([]);
  });

  it('take other store views, and other statuses', async () => {
    const args = { store_view: 'de' };
    const views = [{ id: 1, code: 'de' }];
    expect(await failures({ ...search, args, answers: { ...search.answers, store_views: views } })).toEqual(
      [],
    );
    for (const [http_status, error] of [
      [401, 'SAB_UPSTREAM_FORBIDDEN'],
      [404, 'SAB_NOT_FOUND'],
    ] as const)
      expect(
        await failures({
          tool: 'get_claim',
          args: { claim_id: 9 },
          answers: { statuses: search.answers.statuses, claim: { http_status, body: { message: 'No.' } } },
          expect: { error },
        }),
      ).toEqual([]);
  });

  it('say what does not match', async () => {
    expect(await failures({ ...search, expect: { rows: 2, shows: ['Closed'], hides: ['Open'] } })).toEqual([
      'expected 2 row(s), got 1',
      'the answer does not show "Closed"',
      'the answer shows "Open", which it must not',
    ]);
    expect((await failures({ ...search, expect: { error: 'SAB_NOT_FOUND' } }))?.[0]).toMatch(
      /^expected SAB_NOT_FOUND, but the tool answered/,
    );
    expect((await failures({ ...search, args: { colour: 'red' } }))?.[0]).toMatch(/colour: the tool has no/);
    expect((await failures({ ...search, args: { limit: 0 } }))?.[0]).toMatch(/SAB_INPUT_INVALID/);
    expect(await failures({ tool: 'nope' })).toEqual(['there is no tool "nope"']);
  });

  it('refuse a request they do not cover', async () => {
    const got = await failures({ tool: 'list_jobs', answers: { job: [] } });
    expect(got).toContain('the case has no answer for the operation "jobs"');
    expect(got).toContain('answers.job: there is no operation of this name');
  });

  it('do not count a retry against the declared cost', async () => {
    const answers = { tags: { http_status: 503, body: {} } };
    expect(
      await failures({ tool: 'list_tags', answers, expect: { error: 'SAB_UPSTREAM_UNAVAILABLE' } }),
    ).toEqual([]);
  });

  it('explain an answer that should be JSON inside a string', async () => {
    const manifest = CLAIMS.replace(
      'tags: { rest: GET /V1/acme/tags }',
      'tags: { rest: GET /V1/acme/tags, answer: { format: json-string } }',
    );
    const tags = (answer: unknown) => failures({ tool: 'list_tags', answers: { tags: answer } }, manifest);
    expect(await tags('[{"id": 1}]')).toEqual([]);
    for (const wrong of [[{ id: 1 }], 'id: 1'])
      expect((await tags(wrong))?.[0]).toMatch(
        /^answers\.tags: this store answers with JSON inside a string/,
      );
  });

  it('warn about what they never cover', async () => {
    const report = await run([{ name: 'a', ...search }]);
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        'tools.search_claims: no case answered email, owner.name with a value that is shown',
        'tools.get_claim: no case',
        'operations.claim: no case calls it',
      ]),
    );
    expect(report.warnings.join()).not.toMatch(/operations\.(?:claims|statuses)/);
  });

  it.each([
    ['not YAML', 'cases: [', /not plain YAML/],
    ['no cases', 'cases: []', /^cases:/],
    ['an unknown key', 'cases: [{ name: a, tool: b, expects: {} }]', /expects/],
    ['an unknown code', 'cases: [{ name: a, tool: b, expect: { error: SAB_NO } }]', /expect\.error/],
    [
      'a wrong status',
      'cases: [{ name: a, tool: b, answers: { c: { http_status: 9 } } }]',
      /status from 200/,
    ],
  ])('refuse a file with %s', async (_what, text, message) => {
    const report = await runFixtures(await extensionOf(CLAIMS), text);
    expect(report.cases).toEqual([]);
    expect(report.errors.join('; ')).toMatch(message);
  });
});
