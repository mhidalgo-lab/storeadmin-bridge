// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// `/admin`: where things are, and the next step of a new server.
import { Badge, Layout, type PageFrame, PageHeader } from '../components.tsx';
import { renderPage } from '../render.ts';

export interface OverviewProps extends PageFrame {
  readonly has: {
    readonly store: boolean;
    readonly credential: boolean;
    readonly workspace: boolean;
    /** Somebody besides the viewer. */
    readonly person: boolean;
    readonly grant: boolean;
  };
}

const STEPS = [
  ['store', 'Add a store', '/admin/stores'],
  ['credential', 'Add a credential for the store', '/admin/credentials'],
  ['workspace', 'Create a workspace', '/admin/workspaces'],
  ['person', 'Add a person', '/admin/users'],
  ['grant', 'Give a person access: open a workspace and pick them', '/admin/workspaces'],
] as const;

export function overviewPage(props: OverviewProps): string {
  // A server with personal workspaces only needs no credential.
  const has = { ...props.has, credential: props.has.credential || props.has.workspace };
  const next = STEPS.find(([key]) => !has[key]);
  return renderPage(
    <Layout title="Overview" user={props.user} current="/admin" flash={props.flash} problem={props.problem}>
      <PageHeader title="Overview" />
      {next === undefined ? (
        <p>This server is set up. Use the menu to change it.</p>
      ) : (
        <p class="flash flash-info">
          Next step: <a href={next[2]}>{next[1]}</a>.
        </p>
      )}
      <h2>Setup</h2>
      <ol>
        {STEPS.map(([key, label, href]) => (
          <li>
            <a href={href}>{label}</a>{' '}
            <Badge tone={has[key] ? 'ok' : 'muted'}>{has[key] ? 'done' : 'to do'}</Badge>
          </li>
        ))}
      </ol>
      <p class="hint">
        A personal workspace needs no credential: each person signs in to the store themself.
      </p>
    </Layout>,
  );
}
