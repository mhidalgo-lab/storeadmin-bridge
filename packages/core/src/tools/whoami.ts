// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import {
  type Connection,
  connectionKey,
  describeConnection,
  signInOf,
  writesTo,
} from '../commerce/connection.ts';
import type { StoreProfile } from '../commerce/profile.ts';
import type { QuotaStatus, ToolContext } from '../context.ts';
import { shapeResult } from '../output/result.ts';
import { defineTool, type ToolDefinition } from '../tool.ts';
import { VERSION } from '../version.ts';

const time = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

const QUOTA_WORDS = { calls: 'tool calls', upstream: 'requests to the store' } as const;

/** The caller's quotas in our words, this call counted (with its declared cost until it ends). */
function describeQuota(quota: readonly QuotaStatus[]) {
  const at = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
  const parts = quota.map(
    (q) =>
      `${q.remaining} of ${q.limit} ${QUOTA_WORDS[q.metric]} left this ${q.period} (resets ${at(q.resetsAt)})`,
  );
  return {
    note: `Your quota on this server: ${parts.join('; ')}. This call is counted, with up to its declared requests.`,
    structured: quota.map((q) => ({
      metric: q.metric,
      period: q.period,
      limit: q.limit,
      remaining: q.remaining,
      resetsAt: at(q.resetsAt),
    })),
  };
}

function profileLine(p: StoreProfile | undefined): string {
  if (p === undefined) return 'Not looked at yet: that happens on first use, or with refresh.';
  const what =
    p.product === undefined
      ? 'Product unknown'
      : `${p.product}${p.version === undefined ? ', version unknown' : ` ${p.version}`}`;
  const parts = [
    `${what}, looked at ${time(p.checkedAt)}.`,
    p.reads === undefined
      ? 'The store does not say which endpoints it has, so a tool may turn out not to work there.'
      : '',
    p.graphql === 'closed' ? 'GraphQL is not open to this server.' : '',
  ];
  const c = p.changed;
  if (c !== undefined)
    parts.push(
      `Last change seen ${time(c.at)}: ${c.fromVersion === undefined ? '' : `version was ${c.fromVersion}, `}modules +${c.modulesAdded} -${c.modulesRemoved}, endpoints +${c.endpointsAdded} -${c.endpointsRemoved}.`,
    );
  const failed = Object.entries(p.problems).map(([source, code]) => `${source} (${code})`);
  if (failed.length > 0) parts.push(`Could not read: ${failed.join(', ')}.`);
  return parts.filter((x) => x !== '').join(' ');
}

function describe(ctx: ToolContext, c: Connection) {
  const p = ctx.toolset?.profiles?.get(connectionKey(c));
  const unavailable = ctx.toolset?.unavailable(c) ?? [];
  const limit = c.storeLimit;
  return {
    ...describeConnection(c),
    // The default view may be one they may not see: its code is only said when the limit names it.
    ...(limit === undefined
      ? {}
      : {
          ...(c.storeView === undefined || limit.storeViews.includes(c.storeView)
            ? {}
            : { storeView: '(not shown)' }),
          storeLimit: { websites: limit.websites, storeViews: limit.storeViews },
        }),
    signIn: signInOf(c),
    store:
      p === undefined
        ? null
        : {
            product: p.product ?? null,
            version: p.version ?? null,
            modules: p.modules?.length ?? null,
            readableEndpoints: p.reads?.length ?? null,
            graphql: p.graphql ?? 'unknown',
            checkedAt: new Date(p.checkedAt).toISOString(),
            problems: p.problems,
            lastChange: p.changed ?? null,
          },
    unavailableTools: unavailable,
    writes: writesTo(c),
    writeExtensions: c.writes?.extensions ?? [],
    packsOff: (ctx.toolset?.packsOff(c) ?? []).map((k) => ({ id: k.id, title: k.title })),
    extensions: (ctx.toolset?.extensions(c) ?? []).map((e) => ({
      id: e.id,
      version: e.version,
      digest: e.digest,
      // It runs code in this server (ADR-0024).
      ...(e.code ? { code: true } : {}),
      unavailableTools: e.unavailable,
      reason: e.reason ?? null,
      writes: e.writes ?? null,
    })),
    // Granted and on, with no tools: a team server says why.
    ...((ctx.toolset?.leftOut.length ?? 0) === 0 ? {} : { extensionsLeftOut: ctx.toolset?.leftOut }),
    suggestedExtensions: (ctx.toolset?.suggested(c) ?? []).map((e) => ({ id: e.id, modules: e.found })),
  };
}

function unavailableNotes(name: string, d: ReturnType<typeof describe>): string[] {
  const ofExtensions = new Set(d.extensions.flatMap((e) => e.unavailableTools));
  const builtIn = d.unavailableTools.filter((t) => !ofExtensions.has(t));
  return [
    ...(builtIn.length === 0
      ? []
      : [
          `${name} cannot run: ${builtIn.join(', ')}. The store does not have what they need, or the credential has no permission for it.`,
        ]),
    ...d.extensions
      .filter((e) => e.unavailableTools.length > 0)
      .map((e) => `${name} cannot run: ${e.unavailableTools.join(', ')}. ${e.reason}`),
  ];
}

/** Extensions that could change the store and are only reading. */
function writesOffNote(
  { name, storeLimit }: Connection,
  extensions: ReadonlyArray<{ readonly id: string; readonly writes: string | null }>,
): string[] {
  const off = extensions.filter((e) => e.writes === 'off').map((e) => e.id);
  // A person with a limit never writes through an extension, whoever allows it.
  if (off.length === 0 || storeLimit !== undefined) return [];
  return [
    `On ${name} these extensions could also make changes, which is not allowed here, so they only read: ${off.join(', ')}. The person who manages this server decides that.`,
  ];
}

function limitNote({ name, storeLimit }: Connection): string[] {
  if (storeLimit === undefined) return [];
  const codes = [
    ...(storeLimit.websites.length === 0 ? [] : [`websites ${storeLimit.websites.join(', ')}`]),
    ...(storeLimit.storeViews.length === 0 ? [] : [`store views ${storeLimit.storeViews.join(', ')}`]),
  ];
  return [`On ${name} you are limited to ${codes.join(' and ')}.`];
}

export const whoami: ToolDefinition = defineTool({
  name: 'whoami',
  title: 'Check server and connections',
  description:
    'Show the connections that are configured, the Magento product and version of each store, its last change, and which tools it cannot run. Use it when something does not work as expected, or with refresh after a store was upgraded; other tools do not need it first. Not paged.',
  kind: 'read',
  pack: 'core',
  storeScope: 'global',
  // A refresh is not paid by the call: it has its own few requests (ADR-0013).
  cost: 0,
  inputSchema: z.object({
    connection: z.string().max(40).optional().describe('Only this connection. Default: all of them'),
    refresh: z
      .boolean()
      .optional()
      .describe('Look at the store again now. Needs connection when there are several'),
  }),
  async handler(args, ctx) {
    const { connection, refresh } = args as { connection?: string; refresh?: boolean };
    const { stores, toolset } = ctx;
    const wanted =
      connection === undefined && !(refresh === true && stores.connections.length > 0)
        ? stores.connections
        : [stores.session(connection).connection];
    if (refresh === true) for (const c of wanted) await toolset?.profiles?.refresh(connectionKey(c));
    const listed = wanted.map((c) => describe(ctx, c));
    const writing = ctx.writes !== undefined && listed.some((d) => d.writes);
    const left = writing ? await ctx.writes?.remaining() : undefined;
    const n = stores.connections.length;
    const quota = ctx.quota === undefined || ctx.quota.length === 0 ? undefined : describeQuota(ctx.quota);
    return shapeResult(ctx, {
      summary:
        n === 0
          ? `storeadmin-bridge ${VERSION}: no store is configured.`
          : `storeadmin-bridge ${VERSION}: ${n} store${n === 1 ? '' : 's'} configured.`,
      notes: [
        ...(n === 0
          ? ['Set the address and the credential of a store: see docs/reference/configuration.md.']
          : wanted.flatMap((c, i) => {
              const d = listed[i] as (typeof listed)[number];
              return [
                `${c.name}${c.name === stores.defaultName ? ' (default)' : ''}: ${c.url}, signs in as ${d.signIn}. ${
                  c.credential === undefined
                    ? c.platform === 'saas'
                      ? 'It has no credential yet: set the client id, client secret and organization id of an Adobe credential. See docs/guide/cloud-service.md.'
                      : 'It has no credential yet: set the four values of an integration, or an admin user. See docs/guide/getting-started.md.'
                    : profileLine(toolset?.profiles?.get(connectionKey(c)))
                }`,
                ...(c.platform === 'saas'
                  ? [
                      `${c.name} is on Adobe Commerce as a Cloud Service. Support for it is experimental: it was built from the documentation of Adobe.`,
                    ]
                  : []),
                ...(writing && d.writes
                  ? [
                      `Changes to ${c.name} can be proposed. A person approves each one ${ctx.writes?.policy === 'client' ? 'in the client' : 'on a page of this server'}.`,
                    ]
                  : []),
                ...limitNote(c),
                ...unavailableNotes(c.name, d),
                ...(d.packsOff.length === 0
                  ? []
                  : [
                      `Not available to you on ${c.name}, although its store has what they need: ${d.packsOff.map((k) => `${k.id} (${k.title})`).join(', ')}. The person who manages this server decides which packs are on.`,
                    ]),
                ...(d.extensions.length === 0
                  ? []
                  : [
                      `${c.name} has extensions: ${d.extensions.map((e) => `${e.id} ${e.version}${e.code ? ' (code, runs in this server)' : ''}`).join(', ')}.`,
                    ]),
                ...(d.extensionsLeftOut ?? []).map(
                  (e) => `${c.name} gives no tools of the extension "${e.id}". ${e.reason}`,
                ),
                ...writesOffNote(c, d.extensions),
                ...d.suggestedExtensions.map(
                  (e) =>
                    `The store of ${c.name} has ${e.modules.join(' and ')}, and the extension "${e.id}" can read it. It is off: the owner of this server can add it, see docs/reference/configuration.md.`,
                ),
              ];
            })),
        ...(left?.own === undefined
          ? []
          : [`Changes left today: ${Math.min(left.own, left.server ?? left.own)}.`]),
        ...(quota === undefined ? [] : [quota.note]),
        `Unofficial project, not affiliated with or endorsed by Adobe.${writing ? '' : ' Read-only.'}`,
      ],
      structured: {
        version: VERSION,
        connections: listed,
        defaultConnection: stores.defaultName ?? null,
        writes: writing ? { approval: ctx.writes?.policy, leftToday: left ?? {} } : null,
        tools: toolset?.granted(ctx.grantedTools) ?? ctx.grantedTools,
        ...(quota === undefined ? {} : { quota: quota.structured }),
      },
    });
  },
});
