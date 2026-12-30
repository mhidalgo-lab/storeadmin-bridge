// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The audit log: names, ids and counts only.
import type { Child } from 'hono/jsx';
import {
  Badge,
  Button,
  DataTable,
  Layout,
  LinkButton,
  nextHref,
  type PageFrame,
  PageHeader,
  QueryForm,
  SelectField,
  TextField,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';

const AUDIT = '/admin/audit';

export interface NamedId {
  readonly id: string;
  readonly name?: string | undefined;
}

export interface AuditRow {
  readonly seq: number;
  readonly at: number;
  readonly kind: 'tool' | 'admin' | 'auth';
  readonly action: string;
  readonly outcome: 'ok' | 'error' | 'refused';
  readonly user?: NamedId | undefined;
  readonly tokenId?: string | undefined;
  readonly workspace?: NamedId | undefined;
  readonly targetId?: string | undefined;
  readonly extensionId?: string | undefined;
  readonly extensionVersion?: string | undefined;
  readonly extensionDigest?: string | undefined;
  readonly previousDigest?: string | undefined;
  readonly argNames?: readonly string[] | undefined;
  readonly errorCode?: string | undefined;
  readonly upstreamRequests?: number | undefined;
  readonly durationMs?: number | undefined;
}

export interface AuditProps extends PageFrame {
  readonly rows: readonly AuditRow[];
  /** The values of the form, named as in the query. `since` is a date, `YYYY-MM-DD`. */
  readonly filters: {
    readonly workspace?: string | undefined;
    readonly user?: string | undefined;
    readonly extension?: string | undefined;
    readonly since?: string | undefined;
  };
  readonly workspaces: readonly NamedId[];
  readonly people: readonly NamedId[];
  readonly next?: string | undefined;
}

const TONE = { ok: 'ok', error: 'error', refused: 'muted' } as const;

const who = (v: NamedId | undefined): Child =>
  v === undefined ? (
    '-'
  ) : (
    <>
      {v.name} <code>{v.id}</code>
    </>
  );

function Details(props: { readonly row: AuditRow }) {
  const r = props.row;
  const parts = [
    r.targetId === undefined ? undefined : `target ${r.targetId}`,
    r.extensionId === undefined
      ? undefined
      : `extension ${[r.extensionId, r.extensionVersion, r.extensionDigest].filter(Boolean).join(' ')}`,
    r.previousDigest === undefined ? undefined : `was ${r.previousDigest}`,
    r.errorCode === undefined ? undefined : `code ${r.errorCode}`,
    r.upstreamRequests === undefined ? undefined : `${r.upstreamRequests} upstream`,
    r.durationMs === undefined ? undefined : `${r.durationMs} ms`,
    r.argNames === undefined || r.argNames.length === 0 ? undefined : `arguments ${r.argNames.join(', ')}`,
  ].filter((p) => p !== undefined);
  return <span class="verbatim">{parts.join('; ')}</span>;
}

const options = (rows: readonly NamedId[], any: string) => [
  { value: '', label: any },
  ...rows.map((r) => ({ value: r.id, label: r.name ?? r.id })),
];

export function auditPage(props: AuditProps): string {
  const f = props.filters;
  const filtered = Object.values(f).some((v) => v !== undefined && v !== '');
  return renderPage(
    <Layout title="Audit" user={props.user} current={AUDIT} flash={props.flash} problem={props.problem}>
      <PageHeader
        title="Audit"
        lead="Tool calls, changes and refused requests, newest first. Never an argument value or anything of a store."
      />
      <QueryForm action={AUDIT} label="Filter the audit">
        <SelectField
          name="workspace"
          label="Workspace"
          value={f.workspace ?? ''}
          options={options(props.workspaces, 'Any workspace')}
        />
        <SelectField
          name="user"
          label="Person"
          value={f.user ?? ''}
          options={options(props.people, 'Anyone')}
        />
        <TextField
          name="extension"
          label="Extension id"
          value={f.extension}
          maxlength={64}
          spellcheck={false}
        />
        <TextField name="since" label="Since (UTC)" type="date" value={f.since} />
        <Button variant="secondary">Filter</Button>
        {filtered ? (
          <LinkButton href={AUDIT} variant="secondary">
            Clear
          </LinkButton>
        ) : null}
      </QueryForm>
      <DataTable
        caption="Audit rows"
        rows={props.rows}
        empty={filtered ? 'Nothing matches this filter.' : 'Nothing has happened yet.'}
        next={nextHref(AUDIT, { ...f }, props.next)}
        columns={[
          { header: 'When', cell: (r: AuditRow) => <Time at={r.at} /> },
          {
            header: 'Action',
            cell: (r) => (
              <>
                <code>{r.action}</code> {r.kind}
              </>
            ),
          },
          { header: 'Outcome', cell: (r) => <Badge tone={TONE[r.outcome]}>{r.outcome}</Badge> },
          { header: 'Person', cell: (r) => who(r.user) },
          { header: 'Workspace', cell: (r) => who(r.workspace) },
          { header: 'Details', cell: (r) => <Details row={r} /> },
        ]}
      />
    </Layout>,
  );
}
