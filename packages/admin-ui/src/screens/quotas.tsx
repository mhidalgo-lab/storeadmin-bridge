// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// Quota screens (ADR-0028): the quota form of a workspace and of a grant, and the usage page of a workspace. Numbers,
// ids and the names admins typed only.
import {
  Button,
  DataTable,
  Form,
  Layout,
  LinkButton,
  nextHref,
  type PageFrame,
  PageHeader,
  TextField,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';

const enc = encodeURIComponent;

export interface QuotaValues {
  readonly callsPerDay?: number | 'unlimited' | undefined;
  readonly callsPerMonth?: number | 'unlimited' | undefined;
  readonly upstreamPerDay?: number | 'unlimited' | undefined;
  readonly upstreamPerMonth?: number | 'unlimited' | undefined;
}

export const QUOTA_LABELS: Readonly<Record<keyof QuotaValues, string>> = {
  callsPerDay: 'Tool calls per day',
  callsPerMonth: 'Tool calls per month',
  upstreamPerDay: 'Store requests per day',
  upstreamPerMonth: 'Store requests per month',
};

/** `grant`: the values are one person's own, over the workspace's defaults. */
export function QuotaForm(props: {
  readonly action: string;
  readonly csrf: string;
  readonly values: QuotaValues | undefined;
  readonly grant?: { readonly defaults: QuotaValues | undefined } | undefined;
  /** For an admin on a workspace: a quota that is set can be lowered, not raised or removed. */
  readonly lowerOnly?: boolean | undefined;
}) {
  const ceiling = (field: keyof QuotaValues): number | undefined => {
    const set = props.values?.[field];
    return props.lowerOnly === true && typeof set === 'number' ? set : undefined;
  };
  const hint = (field: keyof QuotaValues): string => {
    const most = ceiling(field);
    if (most !== undefined) return `At most ${most}: only an owner can raise or remove it.`;
    if (props.grant === undefined) return 'Leave empty for no quota.';
    const own = props.grant.defaults?.[field];
    return `Leave empty to use the workspace's (${own ?? 'no quota'}), or write unlimited.`;
  };
  return (
    <section aria-label="Quotas">
      <h2>Quotas</h2>
      <p class="hint">
        {props.grant === undefined
          ? 'What each person may use of this workspace. A person can be given their own on their access page.'
          : 'What this person may use of this workspace.'}{' '}
        Days and months are UTC. Counting starts when a quota is first set.
      </p>
      {props.lowerOnly === true ? (
        <p class="hint">
          Only an owner can raise or remove a quota. You can set one where there is none, or lower one.
        </p>
      ) : null}
      <Form action={props.action} csrf={props.csrf} label="Quotas">
        {(Object.keys(QUOTA_LABELS) as (keyof QuotaValues)[]).map((field) => {
          const most = ceiling(field);
          return (
            <TextField
              name={field}
              label={QUOTA_LABELS[field]}
              maxlength={10}
              value={props.values?.[field]}
              hint={hint(field)}
              {...(most === undefined ? {} : { type: 'number' as const, min: 1, max: most, required: true })}
            />
          );
        })}
        <Button>Save quotas</Button>
      </Form>
    </section>
  );
}

export interface UsageRow {
  readonly userId: string;
  readonly person: string;
  readonly quotas: QuotaValues;
  readonly usage?:
    | {
        readonly callsDay: number;
        readonly callsMonth: number;
        readonly upstreamDay: number;
        readonly upstreamMonth: number;
      }
    | undefined;
}

export interface QuotaUsageProps extends PageFrame {
  readonly workspace: { readonly id: string; readonly name: string };
  readonly rows: readonly UsageRow[];
  readonly next?: string | undefined;
  readonly dayResetsAt: number;
  readonly monthResetsAt: number;
}

export function quotaUsagePage(props: QuotaUsageProps): string {
  const back = `/admin/workspaces/${enc(props.workspace.id)}`;
  const cell = (r: UsageRow, used: keyof NonNullable<UsageRow['usage']>, limit: keyof QuotaValues) =>
    r.usage === undefined
      ? 'not counted'
      : r.quotas[limit] === undefined
        ? String(r.usage[used])
        : `${r.usage[used]} of ${r.quotas[limit]}`;
  return renderPage(
    <Layout
      title="Quota usage"
      user={props.user}
      current="/admin/workspaces"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title={`Quota usage of ${props.workspace.name}`}
        actions={
          <LinkButton href={back} variant="secondary">
            Back to the workspace
          </LinkButton>
        }
      />
      <p>
        Today's counts start again at <Time at={props.dayResetsAt} />, this month's at{' '}
        <Time at={props.monthResetsAt} />. Only people with a quota are counted.
      </p>
      <DataTable
        caption="Usage"
        rows={props.rows}
        next={nextHref(`${back}/usage`, {}, props.next)}
        empty="Nobody has access yet."
        columns={[
          {
            header: 'Person',
            cell: (r) => <a href={`${back}/grants/${enc(r.userId)}`}>{r.person}</a>,
          },
          { header: 'Calls today', cell: (r) => cell(r, 'callsDay', 'callsPerDay') },
          { header: 'Calls this month', cell: (r) => cell(r, 'callsMonth', 'callsPerMonth') },
          { header: 'Store requests today', cell: (r) => cell(r, 'upstreamDay', 'upstreamPerDay') },
          { header: 'Store requests this month', cell: (r) => cell(r, 'upstreamMonth', 'upstreamPerMonth') },
        ]}
      />
    </Layout>,
  );
}
