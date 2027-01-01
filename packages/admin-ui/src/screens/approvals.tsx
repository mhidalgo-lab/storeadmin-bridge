// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The approval pages (ADR-0023): a signed-in person sees all of a change that an assistant proposed in their name, and
// approves or declines that one change. Its values come from the store or from the assistant: they are shown escaped,
// whole, with what a person cannot see written out (`renderPage` does that for every page).
import {
  Badge,
  Button,
  Checkbox,
  DataTable,
  Facts,
  Form,
  Layout,
  LinkButton,
  type PageFrame,
  PageHeader,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';

const APPROVALS = '/account/approvals';

/** Fields of the decision form. */
export const APPROVAL_DECISION_FIELD = 'decision';
export const APPROVAL_CONFIRM_PREFIX = 'confirm_';

export interface ApprovalRow {
  readonly id: string;
  readonly summary: string;
  readonly workspaceName: string;
  readonly expiresAt: number;
}

export interface ApprovalsProps extends PageFrame {
  /** False: changes are switched off on this server. */
  readonly enabled: boolean;
  readonly rows: readonly ApprovalRow[];
}

export function approvalsPage(props: ApprovalsProps): string {
  return renderPage(
    <Layout
      title="Approvals"
      user={props.user}
      current={APPROVALS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Approvals"
        lead="Changes that an assistant proposed in your name. Nothing is sent to a store until you approve it."
      />
      {props.enabled ? null : <p>Changes are switched off on this server.</p>}
      <DataTable
        caption="Waiting for your decision"
        rows={props.rows}
        empty="Nothing waits for your decision."
        columns={[
          {
            header: 'Change',
            cell: (a: ApprovalRow) => <a href={`${APPROVALS}/${encodeURIComponent(a.id)}`}>{a.summary}</a>,
          },
          { header: 'Workspace', cell: (a) => a.workspaceName },
          { header: 'Until', cell: (a) => <Time at={a.expiresAt} /> },
        ]}
      />
    </Layout>,
  );
}

export type ApprovalState = 'pending' | 'approved' | 'declined' | 'executing' | 'done' | 'expired';

type Value = string | number | boolean | null | undefined;

export interface ApprovalProps extends PageFrame {
  readonly id: string;
  readonly state: ApprovalState;
  readonly outcome?: 'ok' | 'error' | 'unknown' | undefined;
  readonly tool: string;
  readonly summary: string;
  readonly changes: ReadonlyArray<{
    readonly label: string;
    readonly before?: Value;
    readonly after?: Value;
  }>;
  readonly confirmations: ReadonlyArray<{ readonly key: string; readonly title: string }>;
  readonly notes: readonly string[];
  readonly workspaceName?: string | undefined;
  readonly store?: { readonly name: string; readonly url: string } | undefined;
  /** The device or app that asked. */
  readonly device?: string | undefined;
  readonly expiresAt: number;
  /** Whole minutes left to decide. */
  readonly minutesLeft: number;
  /** False: a switch of the server is off, so it can only be declined. */
  readonly possible: boolean;
  /** Why it is not: the extension is paused. */
  readonly paused?: boolean | undefined;
}

const STATE: Readonly<Record<ApprovalState, readonly [string, 'ok' | 'info' | 'error' | 'muted', string]>> = {
  pending: ['waiting for your decision', 'info', ''],
  approved: [
    'approved, not sent yet',
    'ok',
    'Go back to the assistant and tell it that you approved: it then sends the change.',
  ],
  declined: ['declined', 'muted', 'Nothing was sent. You can go back to the assistant.'],
  executing: ['being sent', 'info', 'Go back to the assistant for the result.'],
  done: ['sent', 'ok', 'Go back to the assistant for the result.'],
  expired: [
    'expired',
    'muted',
    'Nothing was sent. Ask the assistant to propose it again if you still want it.',
  ],
};

/** Refused by the store, or it never got there. Either way the approval is used up. */
const NOT_MADE = [
  'not made',
  'error',
  'The change was not made, and this approval is used up. Go back to the assistant for the reason.',
] as const;

const OUTCOME = {
  ok: 'The store accepted the change.',
  error: 'Nothing changed in the store.',
  unknown: 'The store gave no clear answer: it may or may not have made the change. Check it in the store.',
} as const;

/** A value as it will be sent: all of it, with its line breaks. The first line break of a `pre` is not part of it. */
function Shown(props: { readonly value: Exclude<Value, undefined> }) {
  const v = props.value;
  if (v === null) return <span class="muted">(no value)</span>;
  if (v === '') return <span class="muted">(empty text)</span>;
  return <pre class="verbatim">{`\n${String(v)}`}</pre>;
}

export function approvalPage(props: ApprovalProps): string {
  const csrf = props.user.csrf;
  const action = `${APPROVALS}/${encodeURIComponent(props.id)}`;
  const [state, tone, next] = props.outcome === 'error' ? NOT_MADE : STATE[props.state];
  const open = props.state === 'pending';
  // Its text is removed once it is over.
  const removed = props.summary === '';
  return renderPage(
    <Layout
      title="Approve a change"
      user={props.user}
      current={APPROVALS}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Approve a change"
        lead={removed ? 'The details were removed when this change ended.' : props.summary}
        actions={
          <LinkButton href={APPROVALS} variant="secondary">
            All approvals
          </LinkButton>
        }
      />
      {props.store === undefined ? null : (
        <p>
          <strong>
            Store: {props.store.name} at <code>{props.store.url}</code>
          </strong>
        </p>
      )}
      <Facts
        items={[
          ['State', <Badge tone={tone}>{state}</Badge>],
          ['Workspace', props.workspaceName ?? 'deleted'],
          ['Asked by', props.device ?? 'a device that is gone'],
          ['Tool', <code>{props.tool}</code>],
          [
            open ? 'Time left' : 'Until',
            open ? (
              <>
                {`${props.minutesLeft} min, until `}
                <Time at={props.expiresAt} />
              </>
            ) : (
              <Time at={props.expiresAt} />
            ),
          ],
        ]}
      />
      {next === '' ? null : <p role="status">{next}</p>}
      {props.outcome === undefined ? null : <p>{OUTCOME[props.outcome]}</p>}
      {removed ? null : (
        <section aria-labelledby="changes-h">
          <h2 id="changes-h">What changes</h2>
          {props.notes.length === 0 ? null : (
            <ul>
              {props.notes.map((n) => (
                <li>{n}</li>
              ))}
            </ul>
          )}
          <dl class="facts">
            {props.changes.map((c) => (
              <>
                <dt>{c.label}</dt>
                <dd>
                  {/* With one value alone nothing goes away: it is what is sent, or what is there and stays. */}
                  {c.before === undefined || c.after === undefined ? null : (
                    <>
                      <span class="muted">Now</span>
                      <Shown value={c.before} />
                      <span class="muted">After the change</span>
                    </>
                  )}
                  <Shown value={c.after ?? (c.after === undefined ? c.before : null) ?? null} />
                </dd>
              </>
            ))}
          </dl>
        </section>
      )}
      {open ? (
        <section aria-labelledby="decide-h">
          <h2 id="decide-h">Your decision</h2>
          <p>
            <strong>Approve only what you asked for yourself.</strong> Text above can come from the store or
            from the assistant. A character you could not see is written out as &lt;U+...&gt;.
          </p>
          {props.possible ? null : (
            <p>
              {props.paused === true
                ? 'The extension that proposed this is paused: its declaration changed, or it is not deployed.'
                : 'Changes are switched off on this server:'}
              {props.paused === true ? ' The change can only be declined.' : ' it can only be declined.'}
            </p>
          )}
          <Form action={action} csrf={csrf} label="Approve or decline this change">
            {props.possible
              ? props.confirmations.map((c) => (
                  <Checkbox name={`${APPROVAL_CONFIRM_PREFIX}${c.key}`} value="yes" label={c.title} />
                ))
              : null}
            {/* Enter in a form presses its first submit button: a stray key never approves. */}
            <div class="actions">
              <Button name={APPROVAL_DECISION_FIELD} value="decline" variant="secondary">
                Decline
              </Button>
              {props.possible ? (
                <Button name={APPROVAL_DECISION_FIELD} value="approve">
                  Approve this change
                </Button>
              ) : null}
            </div>
          </Form>
        </section>
      ) : null}
    </Layout>,
  );
}
