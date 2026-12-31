// SPDX-License-Identifier: Apache-2.0
// Types of the write pipeline (ADR-0023): what a write tool plans, what a host keeps while a person decides, and the port
// through which the runner asks the host to propose, approve, claim and finish one write.
import type { WriteOperation } from '../commerce/write-operation.ts';
import type { ToolContext } from '../context.ts';
import type { StoreCall } from '../store-tool.ts';

/** A value shown in a preview. Text may come from the store: whatever shows it quotes and cleans it. */
export type PreviewValue = string | number | boolean | null;

/** One line of a preview: our label, and the value before and after (absent: not applicable). */
export interface PreviewChange {
  /** Our words, never text of the store or of the caller. */
  readonly label: string;
  readonly before?: PreviewValue;
  readonly after?: PreviewValue;
}

/** A box of its own for what a person could miss. Our words only. */
export interface WriteConfirmation {
  /** Lowercase letters, digits and `_`. */
  readonly key: string;
  /** What the person confirms: "Send an e-mail to the customer". */
  readonly title: string;
}

/** The exact request and how to show it. Planning never writes. */
export interface WritePlan {
  readonly operation: WriteOperation;
  /** Values of the parameters in the path. */
  readonly params?: Readonly<Record<string, string | number>>;
  /** Exactly as it is sent. */
  readonly body: unknown;
  /** The code of the store view that is written in, or `all`. Never left to the default of the connection. */
  readonly scope: string;
  /** One line, our words. Ids and codes that match a strict pattern are fine; text of the store is not. */
  readonly summary: string;
  /** Everything that changes. The runner puts the store and the scope before it. */
  readonly changes: readonly PreviewChange[];
  readonly confirmations?: readonly WriteConfirmation[];
  /** Our words: what the store does with the change, and what it does not cover. */
  readonly notes?: readonly string[];
  /** Ids of what changes, for the audit. No personal data. */
  readonly targets: readonly string[];
}

export type WriteOutcome = 'ok' | 'error' | 'unknown';

/** A planned write on an open store. Made again for each round of a call. */
export interface PreparedWrite {
  readonly plan: WritePlan;
  readonly call: StoreCall;
  /** What the store looks like now, after a write that worked. */
  readonly readBack?: (response: unknown) => Promise<readonly PreviewChange[]>;
  /** Facts from the answer of the store. `notes`: our words. */
  readonly result?: (response: unknown) => {
    readonly notes?: readonly string[];
    readonly data?: Readonly<Record<string, unknown>>;
  };
}

/** What makes a tool a write tool. The runner owns approval, limits, audit and sending. */
export interface WriteSpec {
  readonly prepare: (input: Record<string, unknown>, ctx: ToolContext) => Promise<PreparedWrite>;
  readonly planCost: number;
  readonly readBackCost: number;
  /** `needs` holds several write operations of which the plan picks one: the store has to offer one of them. */
  readonly alternatives?: true;
}

/** In the client (MCP elicitation), or on the page of a team server. */
export type ApprovalRoute = 'client' | 'panel';

export type PendingStatus = 'pending' | 'approved' | 'declined' | 'executing' | 'done';

/** What is kept of a write whatever its state. */
export interface Proposal {
  readonly tool: string;
  readonly connection: string;
  /** Id of the write operation. */
  readonly operation: string;
  readonly fingerprint: string;
  readonly summary: string;
  readonly changes: readonly PreviewChange[];
  readonly confirmations: readonly WriteConfirmation[];
  readonly notes: readonly string[];
  readonly targets: readonly string[];
}

export interface PendingWrite extends Proposal {
  readonly id: string;
  readonly status: PendingStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly approvedVia?: ApprovalRoute;
  readonly outcome?: WriteOutcome;
}

/** Approved writes left today. Absent: no such limit. */
export interface WriteAllowance {
  /** Of the grant, or of the process with stdio. */
  readonly own?: number;
  /** Of the whole team server. */
  readonly server?: number;
}

/** `writes_off`: a switch was turned off after the change was proposed; nothing approved or counted. */
export type DecideResult = 'ok' | 'not_pending' | 'limit' | 'policy' | 'writes_off';
export type ClaimResult = 'claimed' | 'not_approved' | 'mismatch' | 'expired' | 'writes_off';

/**
 * The host's side of the pipeline, for one caller: a person with a token in a workspace, or the process with stdio.
 * Each method sees only what this caller proposed: any other id is unknown.
 */
export interface WriteApprovals {
  /** `client`: a prompt when the client can show one, else the page. `panel`: only the page. */
  readonly policy: ApprovalRoute;
  /** A price that changes by more than this many percent needs a box of its own. */
  readonly priceChangePct: number;
  /** The page of a pending write. Absent: there is none (stdio). */
  approvalUrl?(id: string): string;
  /** Keeps a pending write. Nothing is counted or sent. */
  propose(p: Proposal, ctx: ToolContext): Promise<{ readonly id: string; readonly expiresAt: number }>;
  get(id: string): Promise<PendingWrite | undefined>;
  /** A decision made in the client. Approving counts one write. `policy`: only the page may approve. */
  decide(id: string, decision: 'approve' | 'decline', ctx: ToolContext): Promise<DecideResult>;
  /** approved → executing, together with the audit row `write.intent`: no row, no claim. */
  claim(id: string, fingerprint: string, ctx: ToolContext): Promise<ClaimResult>;
  /** The write is over, whatever happened. */
  finish(id: string, outcome: WriteOutcome, errorCode: string | null, ctx: ToolContext): Promise<void>;
  remaining(): Promise<WriteAllowance>;
}

/** How the client of this request can be asked, and what it answered. None of it is verified. */
export interface WriteRound {
  readonly canElicitForm: boolean;
  readonly canElicitUrl: boolean;
  /** Id of a pending write, as the client sent it back. */
  readonly requestState?: string;
  readonly inputResponses?: Readonly<Record<string, unknown>>;
}
