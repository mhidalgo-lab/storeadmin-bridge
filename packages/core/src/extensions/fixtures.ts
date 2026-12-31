// SPDX-License-Identifier: Apache-2.0
// Checks an extension without a store. Each case calls a tool through the real runtime; only the store is replaced, by
// invented answers from the tests file. A request the case does not cover is refused.
import { z } from 'zod';
import { createStores } from '../commerce/stores.ts';
import { createBudget, DEFAULT_LIMITS, systemClock, type ToolContext, webCryptoRandom } from '../context.ts';
import { ERROR_META_KEY, ErrorCode, toToolErrorResult } from '../errors.ts';
import { silentLogger } from '../logger.ts';
import type { FetchLike } from '../outbound.ts';
import { envelopeRenderer, newEnvelopeId } from '../output/envelope.ts';
import { forTerminal } from '../output/hidden.ts';
import { Secret } from '../secret.ts';
import { parseInput } from '../server.ts';
import type { ToolDefinition, ToolOutput } from '../tool.ts';
import { storeViews } from '../tools/shared.ts';
import {
  labelName,
  type ManifestOperation,
  platformsOf,
  type RestOperation,
  servedName,
  shownName,
} from './manifest.ts';
import { extensionPack } from './runtime.ts';
import { type Extension, readYaml } from './text.ts';

/** Name of the store views in `answers`, unless the manifest has an operation of that name. */
const VIEWS = 'store_views';
const INVENTED_VIEWS = [
  { id: 1, code: 'default' },
  { id: 2, code: 'fr' },
];
const BODYLESS: ReadonlySet<number> = new Set([204, 205, 304]);

type Row = Record<string, unknown>;
const isObject = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

const reply = z.strictObject({ http_status: z.number().int().min(200).max(599), body: z.unknown() });
/** A plain value is the body of a 200. Another status is written `{ http_status: 404, body: ... }`. */
const answer = z.unknown().transform((v, ctx) => {
  if (!isObject(v) || !Object.hasOwn(v, 'http_status')) return { status: 200, body: v };
  const parsed = reply.safeParse(v);
  if (parsed.success) return { status: parsed.data.http_status, body: parsed.data.body ?? null };
  ctx.addIssue('an answer with http_status has a status from 200 to 599 and at most a body');
  return z.NEVER;
});

const texts = z.array(z.string().min(1)).default([]);
const caseSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(120)
    .regex(/^\P{Cc}*$/u, 'must be one line'),
  tool: z.string().max(64),
  args: z.record(z.string(), z.unknown()).default({}),
  customer_data: z.boolean().default(false),
  answers: z.record(z.string(), answer).default({}),
  expect: z
    .strictObject({
      rows: z.number().int().min(0).optional(),
      error: z.enum(Object.values(ErrorCode) as [ErrorCode, ...ErrorCode[]]).optional(),
      shows: texts,
      hides: texts,
    })
    .prefault({}),
});
const fileSchema = z.strictObject({ cases: z.array(caseSchema).min(1).max(200) });
type Case = z.infer<typeof caseSchema>;

export interface FixtureCase {
  readonly name: string;
  /** Empty when the case passes. */
  readonly failures: readonly string[];
}

export interface FixtureReport {
  /** Why the tests file is refused. No case runs then. */
  readonly errors: readonly string[];
  readonly cases: readonly FixtureCase[];
  /** What the cases do not cover. */
  readonly warnings: readonly string[];
}

/** Whether a REST path, with or without a store view, is this template. */
const pathOf = (rest: string): RegExp =>
  new RegExp(`^(?:/rest(?:/[A-Za-z]\\w*)?|/invented)${rest.slice(4).replace(/\{\w+\}/g, '[^/]+')}$`);

const literals = (rest: string): number => rest.split('/').filter((s) => !s.startsWith('{')).length;

/** The operation of a request. Of two that fit, the one with more fixed parts, then the one the case answers. */
function operationOf(
  operations: Readonly<Record<string, ManifestOperation>>,
  url: URL,
  body: unknown,
  answers: Case['answers'],
): string | undefined {
  const fits = Object.entries(operations).flatMap(([name, op]) => {
    const score =
      'rest' in op
        ? body === undefined && pathOf(op.rest).test(url.pathname)
          ? literals(op.rest)
          : undefined
        : isObject(body) && body['query'] === op.graphql
          ? 0
          : undefined;
    return score === undefined ? [] : [{ name, score: score * 2 + (Object.hasOwn(answers, name) ? 1 : 0) }];
  });
  return fits.sort((a, b) => b.score - a.score)[0]?.name;
}

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** A store that answers from one case, and notes what was wrong with the requests. */
function storeOf(extension: Extension, test: Case, called: Set<string>) {
  const { operations } = extension.manifest;
  const failures = new Set<string>();
  /** A retry is the same request again, and the declared cost does not count it. */
  const requests = new Set<string>();
  let refused = false;
  const respond = (status: number, body: unknown) =>
    new Response(BODYLESS.has(status) ? null : JSON.stringify(body), { status });
  const noRoute = (failure: string) => {
    failures.add(failure);
    return respond(404, { message: 'Request does not match any route.' });
  };
  const fetch: FetchLike = async (address, init) => {
    const url = new URL(address);
    const body: unknown = init.body === undefined ? undefined : JSON.parse(String(init.body));
    let name = operationOf(operations, url, body, test.answers);
    const views = name === undefined && pathOf((storeViews as RestOperation).rest).test(url.pathname);
    if (views) name = VIEWS;
    // After a 401 the server asks for the modules, to tell a bad credential from a missing permission.
    if (name === undefined && refused && url.pathname.endsWith('/V1/modules')) return respond(200, []);
    requests.add(`${address} ${init.body ?? ''}`);
    if (name === undefined)
      return noRoute(`a request that no operation declares: ${init.method ?? 'GET'} ${url.pathname}`);
    called.add(name);
    const given = Object.hasOwn(test.answers, name) ? test.answers[name] : undefined;
    if (given === undefined) {
      if (views) return respond(200, INVENTED_VIEWS);
      return noRoute(`the case has no answer for the operation "${name}"`);
    }
    refused ||= given.status === 401;
    const format = views ? undefined : operations[name]?.answer?.format;
    if (format === 'json-string' && given.status === 200) {
      const text = given.body;
      if (typeof text !== 'string' || (test.expect.error === undefined && !isJson(text)))
        failures.add(
          `answers.${name}: this store answers with JSON inside a string, so write the answer as a text, such as '{"id": 1}'`,
        );
    }
    return respond(given.status, given.body);
  };
  return { fetch, failures, requests };
}

/** The rows of an answer; a single record is one. */
function rowsOf(out: ToolOutput | undefined): Row[] {
  const structured = (out?.structured ?? {}) as { items?: Row[]; record?: Row };
  return structured.items ?? (structured.record === undefined ? [] : [structured.record]);
}

async function runCase(
  extension: Extension,
  tool: ToolDefinition,
  test: Case,
  called: Set<string>,
): Promise<{ readonly failures: string[]; readonly rows: readonly Row[] }> {
  const store = storeOf(extension, test, called);
  const stores = createStores(
    [
      {
        name: 'fixtures',
        ...(platformsOf(extension.manifest).includes('self-managed')
          ? {
              url: 'https://store.example.com',
              platform: 'self-managed',
              credential: { kind: 'bearer', token: new Secret('invented-token') },
            }
          : {
              url: 'https://fixtures.api.commerce.adobe.com/invented',
              platform: 'saas',
              credential: {
                kind: 'ims',
                clientId: 'invented-client',
                orgId: 'INVENTED@AdobeOrg',
                token: new Secret('invented-adobe-token'),
              },
            }),
        customerData: test.customer_data,
        extensions: [extension.manifest.id],
      },
    ],
    'fixtures',
    { fetch: store.fetch, loginHint: () => '' },
  );
  const ctx: ToolContext = {
    requestId: '0000000000000000',
    clock: systemClock,
    random: webCryptoRandom,
    logger: silentLogger,
    budget: createBudget(DEFAULT_LIMITS.callBudget),
    limits: DEFAULT_LIMITS,
    stores,
    grantedTools: [tool.name],
  };
  const unknown = Object.keys(test.args).filter((a) => !Object.hasOwn(tool.inputSchema.shape, a));
  let out: ToolOutput | undefined;
  let text: string;
  let code: string | undefined;
  try {
    out = await tool.handler(parseInput(tool, test.args), ctx);
    text = out.text;
  } catch (error) {
    const result = toToolErrorResult(error, ctx.requestId, {
      renderUntrusted: envelopeRenderer(newEnvelopeId(ctx.random)),
    });
    text = (result.content[0] as { text: string }).text;
    code = (result._meta?.[ERROR_META_KEY] as { code: string } | undefined)?.code;
  }

  const { expect } = test;
  const rows = rowsOf(out);
  const failures = [...store.failures];
  for (const a of unknown) failures.push(`args.${a}: the tool has no such argument`);
  for (const name of Object.keys(test.answers))
    if (name !== VIEWS && !Object.hasOwn(extension.manifest.operations, name))
      failures.push(`answers.${name}: there is no operation of this name`);
  if (store.requests.size > tool.cost)
    failures.push(`${store.requests.size} requests, more than the declared cost of ${tool.cost}`);
  if (code !== expect.error)
    failures.push(
      expect.error === undefined
        ? `the tool failed: ${text.split('\n')[0]}`
        : `expected ${expect.error}, but ${code === undefined ? 'the tool answered' : text.split('\n')[0]}`,
    );
  else if (expect.rows !== undefined && rows.length !== expect.rows)
    failures.push(`expected ${expect.rows} row(s), got ${rows.length}`);
  for (const s of expect.shows)
    if (!text.includes(s)) failures.push(`the answer does not show ${JSON.stringify(s)}`);
  // Hidden means hidden from both forms of the answer.
  const structured = JSON.stringify(out?.structured ?? {});
  for (const s of expect.hides)
    if (text.includes(s) || structured.includes(JSON.stringify(s).slice(1, -1)))
      failures.push(`the answer shows ${JSON.stringify(s)}, which it must not`);
  return { failures, rows };
}

const hasValue = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== '' && (!Array.isArray(v) || v.some(hasValue));

/** Runs the cases of a tests file against an extension. Never throws. */
export async function runFixtures(extension: Extension, text: string): Promise<FixtureReport> {
  const refuse = (errors: string[]): FixtureReport => ({
    errors: errors.map(forTerminal),
    cases: [],
    warnings: [],
  });
  const read = readYaml(text);
  if ('problem' in read) return refuse([`tests: ${read.problem}`]);
  const parsed = fileSchema.safeParse(read.data);
  if (!parsed.success)
    return refuse(
      parsed.error.issues
        .slice(0, 20)
        .map((i) => `${i.path.map(String).join('.') || 'tests'}: ${i.message.slice(0, 200)}`),
    );

  const { manifest } = extension;
  const tools = new Map(extensionPack(extension).tools.map((t) => [t.name, t]));
  const called = new Set<string>();
  /** For each tool with a case, the columns that some answer filled. */
  const filled = new Map<string, Set<string>>();
  const cases: FixtureCase[] = [];
  for (const test of parsed.data.cases) {
    const tool = tools.get(servedName(manifest.id, test.tool));
    if (tool === undefined) {
      cases.push({ name: test.name, failures: [`there is no tool "${test.tool}"`] });
      continue;
    }
    const { failures, rows } = await runCase(extension, tool, test, called);
    cases.push({ name: test.name, failures });
    const columns = filled.get(test.tool) ?? new Set<string>();
    filled.set(test.tool, columns);
    for (const row of rows)
      for (const [column, v] of Object.entries(row)) if (hasValue(v)) columns.add(column);
  }

  const warnings: string[] = [];
  for (const [name, tool] of Object.entries(manifest.tools)) {
    const columns = filled.get(name);
    if (columns === undefined) {
      warnings.push(`tools.${name}: no case`);
      continue;
    }
    const empty = tool.fields.filter((f) => !columns.has(shownName(f)));
    if (empty.length > 0)
      warnings.push(`tools.${name}: no case answered ${empty.join(', ')} with a value that is shown`);
    const unlabelled = tool.fields.filter(
      (f) => Object.hasOwn(manifest.lookups ?? {}, f) && !columns.has(labelName(f)),
    );
    if (unlabelled.length > 0)
      warnings.push(`tools.${name}: no case showed a label for ${unlabelled.join(', ')}`);
  }
  for (const name of Object.keys(manifest.operations))
    if (!called.has(name)) warnings.push(`operations.${name}: no case calls it`);
  const safe = cases.map((c) => ({ name: forTerminal(c.name), failures: c.failures.map(forTerminal) }));
  return { errors: [], cases: safe, warnings };
}
