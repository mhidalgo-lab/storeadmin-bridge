// SPDX-License-Identifier: Apache-2.0
// The write runner (ADR-0023): the only code that has a change sent. One tool call goes plan → propose → (a person
// approves, in the client or on the panel) → plan again → claim → send once → outcome → read back. Whatever can refuse
// does so before anything is sent; an approval is for one caller, one fingerprint and one attempt.
import { type InputRequiredResult, inputRequired } from '@modelcontextprotocol/server';
import { sendWrite } from '../commerce/write.ts';
import type { ToolContext } from '../context.ts';
import { ErrorCode, isSabError, SabError } from '../errors.ts';
import { shapeResult } from '../output/result.ts';
import { withoutStoreDetails } from '../store-tool.ts';
import type { ToolDefinition, ToolOutput } from '../tool.ts';
import { EXPERIMENTAL_LINE } from './common.ts';
import { writesOff } from './errors.ts';
import { fingerprint } from './fingerprint.ts';
import { approvalMessage, MAX_APPROVAL_CHARS } from './render.ts';
import { issueTicket } from './ticket.ts';
import type {
  PendingWrite,
  PreparedWrite,
  PreviewChange,
  Proposal,
  WriteApprovals,
  WritePlan,
  WriteRound,
} from './types.ts';

/** The key of the question in `inputRequests` and `inputResponses`. */
export const APPROVAL_INPUT_KEY = 'approval';
export const PENDING_ID_RE: RegExp = /^[0-9a-f]{32}$/;
const CONFIRMATION_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;
const COLUMNS = ['change', 'before', 'after'] as const;

const rowsOf = (changes: readonly PreviewChange[]): Record<string, unknown>[] =>
  changes.map((c) => ({
    change: c.label,
    before: c.before ?? '',
    // Shown so that a person knows what is there: it stays.
    after: c.after === undefined ? '(stays)' : (c.after ?? ''),
  }));

const invalid = (message: string, tool: string, hint?: string): SabError =>
  new SabError(ErrorCode.ApprovalInvalid, `${message} Nothing was sent.`, {
    hint: hint ?? `Call ${tool} again without approval_id for a new preview.`,
  });
const usedUp = (tool: string): SabError =>
  invalid(
    'That approval was already used.',
    tool,
    `Read the present state first. If another change is needed, call ${tool} without approval_id.`,
  );
const limitReached = (): SabError =>
  new SabError(ErrorCode.WriteLimit, 'The changes allowed for today are used up. Nothing was sent.', {
    hint: 'Try again tomorrow, or ask the person who manages this server to raise the limit.',
  });
/** One plan on one store: what is proposed, and with it what is approved. */
interface Planned {
  readonly def: ToolDefinition;
  readonly prepared: PreparedWrite;
  readonly proposal: Proposal;
}

function checkPlan(def: ToolDefinition, plan: WritePlan): void {
  if (!def.needs?.includes(plan.operation))
    throw new Error(`${def.name}: plans an operation that it does not declare`);
  const keys = (plan.confirmations ?? []).map((c) => c.key);
  if (keys.some((k) => !CONFIRMATION_KEY_RE.test(k) || k === 'approve') || new Set(keys).size !== keys.length)
    throw new Error(`${def.name}: bad confirmation keys`);
  if (def.kind === 'destructive' && keys.length === 0)
    throw new Error(`${def.name}: what cannot be taken back needs a box of its own`);
  if (plan.changes.length === 0) throw new Error(`${def.name}: a plan without changes`);
}

async function planned(
  def: ToolDefinition,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<Planned> {
  if (def.write === undefined) throw new Error(`${def.name} is not a write tool`);
  const prepared = await def.write.prepare(input, ctx);
  const { connection } = prepared.call;
  // Where the store goes first and the scope next: a person must notice when it is the live one.
  const plan: WritePlan = {
    ...prepared.plan,
    changes: [
      { label: 'Store', after: `${connection.name} (${connection.url})` },
      {
        label: 'Applies to',
        after: prepared.plan.scope === 'all' ? 'the whole store' : `store view ${prepared.plan.scope}`,
      },
      ...prepared.plan.changes,
    ],
    notes: [...(connection.platform === 'saas' ? [EXPERIMENTAL_LINE] : []), ...(prepared.plan.notes ?? [])],
  };
  checkPlan(def, prepared.plan);
  const proposal: Proposal = {
    tool: def.name,
    connection: connection.name,
    operation: plan.operation.id,
    fingerprint: await fingerprint(def.name, connection, plan),
    summary: plan.summary,
    changes: plan.changes,
    confirmations: plan.confirmations ?? [],
    notes: plan.notes ?? [],
    targets: plan.targets,
  };
  if (approvalMessage({ ...proposal, expiresAt: 0 }, {}, 0).length > MAX_APPROVAL_CHARS)
    throw new SabError(ErrorCode.InputInvalid, 'This change is too large for a person to read and approve.', {
      hint: 'Propose smaller changes, one after the other.',
    });
  return { def, prepared: { ...prepared, plan }, proposal };
}

const approvalSchema = (p: Proposal) => {
  const box = (title: string) => ({ type: 'boolean' as const, title, default: false });
  const properties = {
    approve: box('Approve this change'),
    ...Object.fromEntries(p.confirmations.map((c) => [c.key, box(c.title)])),
  };
  return { type: 'object' as const, properties, required: Object.keys(properties) };
};

/** What the person answered in the client. Approved only with every box ticked. */
function clientAnswer(round: WriteRound, pending: PendingWrite): 'approve' | 'decline' | 'none' {
  const r = round.inputResponses?.[APPROVAL_INPUT_KEY];
  if (r === null || typeof r !== 'object') return 'none';
  const { action, content } = r as { action?: unknown; content?: unknown };
  if (action === 'decline' || action === 'cancel') return 'decline';
  if (action !== 'accept') return 'none';
  const ticked = (content ?? {}) as Record<string, unknown>;
  const keys = ['approve', ...pending.confirmations.map((c) => c.key)];
  return keys.every((k) => Object.hasOwn(ticked, k) && ticked[k] === true) ? 'approve' : 'decline';
}

/** One call of a write tool: an answer, or a question for a person. */
export async function runWrite(
  def: ToolDefinition,
  input: Record<string, unknown>,
  ctx: ToolContext,
  round: WriteRound,
): Promise<ToolOutput | InputRequiredResult> {
  const approvals = ctx.writes;
  if (approvals === undefined)
    throw new SabError(ErrorCode.WritesOff, 'Changes are switched off on this server.', {
      hint: 'The person who manages this server decides about it: see docs/guide/writes.md.',
    });
  const id = round.requestState ?? (input['approval_id'] as string | undefined);
  const route = approvals.policy === 'client' && round.canElicitForm ? 'client' : 'panel';
  if (id === undefined) return propose(await planned(def, input, ctx), approvals, route, round, ctx);

  // What the pending write says by itself comes before any request to the store.
  let pending = PENDING_ID_RE.test(id) ? await approvals.get(id) : undefined;
  if (pending === undefined || pending.tool !== def.name)
    throw invalid('That approval is unknown, expired or not yours.', def.name);
  const settled = settle(def, pending, ctx);
  if (settled !== undefined) return settled;

  const p = await planned(def, input, ctx);
  if (pending.fingerprint !== p.proposal.fingerprint)
    throw invalid(
      'The change is not the one that was proposed: the arguments or the store changed since.',
      def.name,
    );
  // Only an answer to a form counts: "accept" of a link means that the page was opened.
  if (route === 'client' && round.requestState !== undefined && pending.status === 'pending') {
    const answer = clientAnswer(round, pending);
    if (answer !== 'none') {
      const r = await approvals.decide(pending.id, answer, ctx);
      if (r === 'limit') throw limitReached();
      if (r === 'writes_off') throw writesOff(pending.connection);
      if (answer === 'decline') return declined(ctx, pending);
      pending = (await approvals.get(pending.id)) ?? pending;
      const now = settle(def, pending, ctx);
      if (now !== undefined) return now;
    }
  }
  return pending.status === 'approved'
    ? execute(p, approvals, pending, ctx)
    : askOnPanel(p, approvals, pending, round, ctx);
}

/** The answer when a pending write is over, or an error when it cannot be used. */
function settle(def: ToolDefinition, pending: PendingWrite, ctx: ToolContext): ToolOutput | undefined {
  if (pending.status === 'declined') return declined(ctx, pending);
  if (pending.status === 'executing' || pending.status === 'done') throw usedUp(def.name);
  if (ctx.clock.now() >= pending.expiresAt) throw invalid('That approval expired.', def.name);
  return undefined;
}

async function propose(
  p: Planned,
  approvals: WriteApprovals,
  route: 'client' | 'panel',
  round: WriteRound,
  ctx: ToolContext,
): Promise<ToolOutput | InputRequiredResult> {
  if (route === 'panel' && approvals.approvalUrl === undefined)
    throw new SabError(
      ErrorCode.ApprovalUnavailable,
      'A person must approve this change, and this client cannot ask one. Nothing was sent.',
      {
        hint: 'Use a client that supports MCP elicitation, or a team server, where people approve on a page.',
      },
    );
  const left = await approvals.remaining();
  if (left.own === 0 || left.server === 0) throw limitReached();
  const { id, expiresAt } = await approvals.propose(p.proposal, ctx);
  if (route === 'panel') return askOnPanel(p, approvals, { id, expiresAt }, round, ctx);
  return inputRequired({
    inputRequests: {
      [APPROVAL_INPUT_KEY]: inputRequired.elicit({
        message: approvalMessage({ ...p.proposal, expiresAt }, left, ctx.clock.now()),
        requestedSchema: approvalSchema(p.proposal),
      }),
    },
    requestState: id,
  });
}

/** Sends the person to the page: by the client when it can open one, else with the link in the answer. */
function askOnPanel(
  { def, proposal }: Planned,
  approvals: WriteApprovals,
  { id, expiresAt }: Pick<PendingWrite, 'id' | 'expiresAt'>,
  round: WriteRound,
  ctx: ToolContext,
): ToolOutput | InputRequiredResult {
  const url = approvals.approvalUrl?.(id);
  if (url === undefined)
    throw new SabError(
      ErrorCode.ApprovalUnavailable,
      'This change still waits for a person. Nothing was sent.',
      { hint: 'Use a client that supports MCP elicitation.' },
    );
  if (round.canElicitUrl && round.inputResponses === undefined && round.requestState === undefined)
    return inputRequired({
      inputRequests: {
        [APPROVAL_INPUT_KEY]: inputRequired.elicitUrl({
          message: `Approve or decline this change on its page: ${proposal.summary}`,
          url,
        }),
      },
      requestState: id,
    });
  const items = rowsOf(proposal.changes);
  const minutes = Math.max(1, Math.round((expiresAt - ctx.clock.now()) / 60_000));
  return shapeResult(ctx, {
    summary: `Not sent yet, a person must approve it: ${proposal.summary}`,
    notes: [
      `Ask the person to open ${url} and to approve or decline there. It works for ${minutes} more minute${minutes === 1 ? '' : 's'}.`,
      `After that, call ${def.name} again with the same arguments and approval_id "${id}".`,
      ...proposal.notes,
    ],
    blocks: [{ source: 'proposed change', rows: items, columns: COLUMNS }],
    structured: {
      status: 'approval_required',
      approvalId: id,
      approvalUrl: url,
      expiresAt: new Date(expiresAt).toISOString(),
      items,
    },
  });
}

const declined = (ctx: ToolContext, pending: PendingWrite): ToolOutput =>
  shapeResult(ctx, {
    summary: 'Declined. Nothing was sent to the store.',
    notes: ['The person declined, or did not tick every box. Do not propose it again unless they ask.'],
    structured: { status: 'declined', approvalId: pending.id },
  });

async function execute(
  { def, prepared, proposal }: Planned,
  approvals: WriteApprovals,
  pending: PendingWrite,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const { plan, call } = prepared;
  // Before the claim, so that a call without requests left does not use the approval up.
  if (!ctx.budget.canSpend())
    throw new SabError(ErrorCode.BudgetExhausted, 'No request was left to send the change.', {
      hint: `Call ${def.name} again with the same arguments and approval_id "${pending.id}".`,
    });
  const claim = await approvals.claim(pending.id, proposal.fingerprint, ctx);
  if (claim === 'writes_off') throw writesOff(proposal.connection);
  if (claim !== 'claimed')
    throw claim === 'expired'
      ? invalid('That approval expired.', def.name)
      : invalid('That approval cannot be used: it is not for this change, or was already used.', def.name);

  const sent = await sendWrite(ctx, call.session, issueTicket(), plan.operation, {
    ...(plan.params === undefined ? {} : { params: plan.params }),
    body: plan.body,
    scope: plan.scope,
  });
  const failure = 'error' in sent ? sent.error : undefined;
  const errorCode = sent.outcome === 'ok' ? null : isSabError(failure) ? failure.code : ErrorCode.Internal;
  try {
    await approvals.finish(pending.id, sent.outcome, errorCode, ctx);
  } catch (error) {
    ctx.logger.error('the outcome of a write was not recorded', {
      approvalId: pending.id,
      outcome: sent.outcome,
      error,
    });
  }
  if (sent.outcome === 'ok') return report(prepared, proposal, pending, sent.response, ctx);
  if (sent.outcome === 'error')
    throw call.connection.storeLimit === undefined ? failure : withoutStoreDetails(failure);
  ctx.logger.warn('unknown outcome of a write', { approvalId: pending.id, error: failure });
  throw new SabError(
    ErrorCode.WriteOutcomeUnknown,
    'The change was sent, but the store gave no clear answer: it may or may not have been made.',
    {
      hint: 'Read the present state and tell the person. Do not propose the change again before that.',
      details: { approvalId: pending.id, cause: errorCode },
      localDetails: true,
    },
  );
}

/** The change is made: whatever fails from here on must not read as if nothing had happened. */
async function report(
  { readBack, result }: PreparedWrite,
  proposal: Proposal,
  pending: PendingWrite,
  response: unknown,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const summary = `Done: ${proposal.summary}`;
  const base = { status: 'done', approvalId: pending.id, targets: proposal.targets };
  const notes: string[] = [];
  let now: Record<string, unknown>[] | undefined;
  if (readBack !== undefined)
    try {
      now = rowsOf(await readBack(response));
    } catch (error) {
      notes.push('The change was made, but reading the state back failed: check it with a read tool.');
      ctx.logger.info('reading back failed', { approvalId: pending.id, error });
    }
  try {
    const more = result?.(response);
    const items = rowsOf(proposal.changes);
    return shapeResult(ctx, {
      summary,
      notes: [...notes, ...(more?.notes ?? []), ...proposal.notes],
      blocks: [
        { source: 'change made', rows: items, columns: COLUMNS },
        ...(now === undefined ? [] : [{ source: 'state now', rows: now, columns: ['change', 'after'] }]),
      ],
      structured: { ...base, items, ...(now === undefined ? {} : { now }), ...(more?.data ?? {}) },
    });
  } catch (error) {
    ctx.logger.error('the result of a write could not be shown', { approvalId: pending.id, error });
    return shapeResult(ctx, {
      summary,
      notes: ['The store accepted the change, but its result cannot be shown: check it with a read tool.'],
      structured: base,
    });
  }
}
