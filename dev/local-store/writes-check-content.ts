// SPDX-License-Identifier: Apache-2.0
// The write tools for content and coupons against a throwaway local store, from the source, every approval given by this
// script. It makes records of its own, changes them, reads them back and deletes them:
// node dev/local-store/writes-check-content.ts [commerce]
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  buildMcpServer,
  builtInRegistry,
  createBudget,
  createStores,
  DEFAULT_LIMITS,
  MemoryWriteApprovals,
  outboundFetch,
  Secret,
  silentLogger,
  systemClock,
  webCryptoRandom,
} from '../../packages/core/src/index.ts';
import { base, call, edition, need } from './client.ts';

// This script changes records: never anywhere but on this machine.
if (!['localhost', '127.0.0.1'].includes(new URL(base).hostname))
  throw new Error('Only a store on the loopback address.');

type Row = Record<string, unknown>;

const stores = createStores(
  [
    {
      name: 'local',
      url: base,
      platform: 'self-managed',
      customerData: false,
      packs: ['promotion-writes', 'content-writes'],
      writes: {},
      credential: {
        kind: 'oauth',
        consumerKey: new Secret(need('LOCAL_CONSUMER_KEY')),
        consumerSecret: new Secret(need('LOCAL_CONSUMER_SECRET')),
        accessToken: new Secret(need('LOCAL_ACCESS_TOKEN')),
        accessTokenSecret: new Secret(need('LOCAL_ACCESS_TOKEN_SECRET')),
      },
    },
  ],
  'local',
  { fetch: outboundFetch, loginHint: () => '' },
);
const approvals = new MemoryWriteApprovals({
  clock: systemClock,
  random: webCryptoRandom,
  logger: silentLogger,
  dailyLimit: 100,
});
const server = buildMcpServer({
  tools: builtInRegistry()
    .list()
    .filter((t) => t.pack === 'promotion-writes' || t.pack === 'content-writes'),
  contextFor: () => ({
    requestId: '0123456789abcdef',
    clock: systemClock,
    random: webCryptoRandom,
    logger: silentLogger,
    budget: createBudget(DEFAULT_LIMITS.callBudget),
    limits: DEFAULT_LIMITS,
    stores,
    grantedTools: [],
    writes: approvals,
  }),
  sessionful: true,
});
const client = new Client(
  { name: 'check', version: '0.0.0' },
  { capabilities: { elicitation: { form: {} } } },
);
let boxes: string[] = [];
client.setRequestHandler('elicitation/create', async (request) => {
  const { requestedSchema } = request.params as unknown as { requestedSchema: { properties: Row } };
  boxes = Object.keys(requestedSchema.properties);
  return { action: 'accept', content: Object.fromEntries(boxes.map((k) => [k, true])) } as never;
});
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
await client.connect(clientSide);

let wrong = 0;
const check = (what: string, ok: boolean, detail: unknown = '') => {
  if (!ok) wrong++;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${edition} ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
};
const tool = async (name: string, args: Row) => {
  boxes = [];
  const r = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { ok: r.isError !== true, text: r.content[0]?.text ?? '' };
};
/** For what the script itself sets up and reads back. */
const rest = async (method: string, path: string, json?: unknown): Promise<unknown> => {
  const r = await call(method, path, 'oauth', json);
  if (r.status !== 200)
    throw new Error(
      `${method} ${path}: ${r.status} ${(r.body as { message?: string } | null)?.message ?? ''}`,
    );
  return r.body;
};
const found = async (
  path: string,
  filters: ReadonlyArray<readonly [string, string | number]>,
): Promise<Row[]> => {
  const query = filters
    .map(
      ([field, value], i) =>
        `searchCriteria[filterGroups][${i}][filters][0][field]=${field}&searchCriteria[filterGroups][${i}][filters][0][value]=${encodeURIComponent(value)}`,
    )
    .join('&');
  return (
    (
      (await rest('GET', `/rest/all/V1/${path}?${query}&searchCriteria[pageSize]=200`)) as {
        items: Row[] | null;
      }
    ).items ?? []
  );
};

const run = Date.now().toString(36);
// With carriage returns, spaces at a line end and a character that an approval writes out.
const HTML = '<h1>Check</h1>\r\n<p>Open 9 to 5.  </p>\r\n<p>Call\u00AD us.</p>\r\n';
const made: Array<() => Promise<unknown>> = [];

try {
  // Assigned to one store view, and to all of them.
  for (const [kind, path] of [
    ['page', 'cmsPage'],
    ['block', 'cmsBlock'],
  ] as const)
    for (const view of ['default', 'all']) {
      const what = `${kind} of ${view}`;
      const identifier = `check-${kind}-${view}-${run}`;
      const extra =
        kind === 'page'
          ? {
              page_layout: '2columns-left',
              content_heading: 'Heading',
              meta_title: 'Meta',
              meta_keywords: 'a,b',
              meta_description: 'About',
              sort_order: 7,
              custom_theme: '2',
              custom_theme_from: '2030-01-01',
              custom_theme_to: '2030-02-01',
              custom_root_template: '1column',
            }
          : {};
      const { id } = (await rest('POST', `/rest/${view}/V1/${path}`, {
        [kind]: { identifier, title: `Check ${identifier}`, content: HTML, active: true, ...extra },
      })) as { id: number };
      made.push(() => rest('DELETE', `/rest/all/V1/${path}/${id}`));
      const read = async () => (await rest('GET', `/rest/all/V1/${path}/${id}`)) as Row;
      // The search by store view finds what is assigned to exactly that one.
      const views = async () => {
        const has: number[] = [];
        for (const store of [0, 1, 2])
          if (
            (
              await found(`${path}/search`, [
                ['identifier', identifier],
                ['store_id', store],
              ])
            ).length > 0
          )
            has.push(store);
        return has.join();
      };
      const before = await read();
      const assigned = await views();
      // The default store view is 1, all store views are 0.
      check(`${what}: is assigned as made`, assigned === (view === 'all' ? '0' : '1'), assigned);
      const unchanged = async (step: string, changed: Row) => {
        const after = await read();
        const want = { ...before, ...changed, update_time: after['update_time'] };
        const differs = Object.keys({ ...want, ...after }).filter(
          (k) => JSON.stringify((want as Row)[k]) !== JSON.stringify(after[k]),
        );
        check(`${what}: ${step}`, differs.length === 0, differs);
        check(
          `${what}: ${step}, same store views (${assigned})`,
          (await views()) === assigned,
          await views(),
        );
      };

      let r = await tool('update_content', {
        kind,
        id,
        replacements: [
          { find: '9 to 5.  </p>\n', replace: '8 to 6.</p>\n<p>Daily.</p>\n' },
          { find: '<h1>Check</h1>', replace: '<h1>Checked</h1>' },
        ],
      });
      const content = HTML.replace('9 to 5.  </p>', '8 to 6.</p>\r\n<p>Daily.</p>').replace(
        '>Check<',
        '>Checked<',
      );
      check(`${what}: replacements accepted`, r.ok && r.text.includes('as approved'), r.text);
      await unchanged('only the replaced text changed', { content });

      r = await tool('update_content', { kind, id, title: `New ${identifier}`, active: false });
      check(`${what}: title and switch accepted, with its box`, r.ok && boxes.includes('switch_off'), r.text);
      await unchanged('only title and switch changed', {
        content,
        title: `New ${identifier}`,
        active: false,
      });

      const whole = '<p onclick="a()">{{store url=""}}</p>\n';
      r = await tool('update_content', { kind, id, content: whole });
      check(
        `${what}: whole text accepted, with a box for new code`,
        r.ok && boxes.includes('new_code'),
        r.text,
      );
      await unchanged('only the text changed', {
        content: whole.replaceAll('\n', '\r\n'),
        title: `New ${identifier}`,
        active: false,
      });

      r = await tool('update_content', { kind, id, content: '<script>a()</script>' });
      check(`${what}: a script element is refused before approval`, !r.ok && boxes.length === 0, r.text);
      const direct = await call('PUT', `/rest/all/V1/${path}/${id}`, 'oauth', {
        [kind]: { id, identifier, content: '<script>a()</script>' },
      });
      check(`${what}: and the store refuses it too`, direct.status === 400, direct.status);
    }

  const rule = async (name: string, auto: boolean) => {
    const { rule_id } = (await rest('POST', '/rest/all/V1/salesRules', {
      rule: {
        name: `Check ${name} ${run}`,
        is_active: false,
        website_ids: [1],
        customer_group_ids: [0],
        coupon_type: 'SPECIFIC_COUPON',
        use_auto_generation: auto,
        simple_action: 'by_percent',
        discount_amount: 5,
        uses_per_coupon: 3,
        uses_per_customer: 2,
        stop_rules_processing: false,
        sort_order: 99,
      },
    })) as { rule_id: number };
    // Its coupons go with it.
    made.push(() => rest('DELETE', `/rest/all/V1/salesRules/${rule_id}`));
    return rule_id;
  };
  const codes = (rule_id: number) => found('coupons/search', [['rule_id', rule_id]]);

  const specific = await rule('specific', false);
  for (const [code, primary] of [
    [`CHECK-A-${run}`, true],
    [`CHECK-B-${run}`, false],
  ] as const) {
    const r = await tool('create_coupon', { rule_id: specific, code });
    check(`coupon ${primary ? 'as the code of the rule' : 'added beside it'}`, r.ok, r.text);
    const c = (await codes(specific)).find((x) => x['code'] === code);
    check(
      'it is there, with the limits of the rule',
      c?.['usage_limit'] === 3 && c['usage_per_customer'] === 2 && (c['is_primary'] === true) === primary,
      c,
    );
  }
  const twice = await tool('create_coupon', { rule_id: specific, code: `check-a-${run}` });
  check(
    'the same code in another case is refused before approval',
    !twice.ok && boxes.length === 0,
    twice.text,
  );

  const auto = await rule('auto', true);
  for (const format of ['alphanum', 'alpha', 'num'] as const) {
    const before = new Set((await codes(auto)).map((c) => c['code']));
    const r = await tool('generate_coupons', {
      rule_id: auto,
      quantity: 3,
      format,
      prefix: 'CHECK-',
      suffix: '-Z',
    });
    const added = (await codes(auto)).filter((c) => !before.has(c['code']));
    check(
      `three ${format} codes generated, with their box, all in the answer`,
      r.ok &&
        boxes.includes('codes') &&
        added.length === 3 &&
        added.every((c) => r.text.includes(String(c['code']))),
      r.text,
    );
  }
} finally {
  for (const remove of made.reverse()) await remove();
  console.log(`${edition}: what the script made is deleted again (${made.length} records).`);
  await client.close();
}
process.exitCode = wrong === 0 ? 0 : 1;
