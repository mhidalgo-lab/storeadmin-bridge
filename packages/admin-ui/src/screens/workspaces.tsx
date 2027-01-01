// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// Workspaces: which store, what its people can get, and who they are.

import {
  Badge,
  Button,
  Checkbox,
  DangerForm,
  DataTable,
  EmptyState,
  Facts,
  Form,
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
import type { WorkspaceMode } from './account.tsx';
import { CODE_IS_NOT_CONTAINED } from './extensions.tsx';
import { QuotaForm, type QuotaValues } from './quotas.tsx';

const WORKSPACES = '/admin/workspaces';
const enc = encodeURIComponent;

export interface WorkspaceRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly mode: WorkspaceMode;
  readonly storeName: string;
  readonly credentialName?: string | undefined;
  readonly customerData: boolean;
  /** Its people may propose changes to the store (ADR-0023). */
  readonly writes?: boolean | undefined;
}

const ADMIN_URL_LABEL = 'Address of the Admin';
const ADMIN_URL_HINT =
  'With it, answers link to records there, such as https://store.example.com/admin. Empty: no links.';

export interface WorkspacesProps extends PageFrame {
  readonly rows: readonly WorkspaceRow[];
  readonly next?: string | undefined;
}

export function workspacesPage(props: WorkspacesProps): string {
  const owner = props.user.role === 'owner';
  return renderPage(
    <Layout
      title="Workspaces"
      user={props.user}
      current={WORKSPACES}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Workspaces"
        lead="One project's connection to one store, at its own address."
        actions={owner ? <LinkButton href={`${WORKSPACES}/new`}>Create a workspace</LinkButton> : null}
      />
      <DataTable
        caption="Workspaces"
        rows={props.rows}
        next={nextHref(WORKSPACES, {}, props.next)}
        empty={
          owner
            ? 'No workspace yet. Create one: it needs a store, and a credential unless each person signs in themself.'
            : 'No workspace yet. An owner can create one.'
        }
        columns={[
          { header: 'Name', cell: (w: WorkspaceRow) => <a href={`${WORKSPACES}/${enc(w.id)}`}>{w.name}</a> },
          { header: 'Address', cell: (w) => <code>{`/w/${w.slug}/mcp`}</code> },
          { header: 'Store', cell: (w) => w.storeName },
          {
            header: 'Sign-in',
            cell: (w) => (w.mode === 'personal' ? 'each person' : (w.credentialName ?? 'shared')),
          },
          { header: 'Customer data', cell: (w) => (w.customerData ? 'on' : 'off') },
          {
            header: 'Changes',
            cell: (w) => (w.writes === true ? <Badge tone="info">can change the store</Badge> : 'off'),
          },
        ]}
      />
    </Layout>,
  );
}

const WRITES_LABEL = 'Allow changes to the store';
const WRITES_HINT =
  'Experimental. An assistant may propose changes, and a person approves each one. Only when the grant and the device allow it too.';
const CLOUD_LABEL = 'Allow changes on Adobe Commerce as a Cloud Service';
const CLOUD_HINT = 'Experimental: no change was ever checked on such a store.';
const APPROVAL_LABEL = 'Who can approve a change';
const APPROVAL_HINT =
  'Page: only the person, signed in to this server. Client: a client that can ask may approve too. This server cannot tell a person from a client that answers by itself, so a device or app can then change the store by itself.';
const APPROVAL_OPTIONS = [
  { value: 'panel', label: 'Only on the approval page' },
  { value: 'client', label: 'In the client, or on the page' },
] as const;

export interface PackChoice {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
}

export interface WorkspaceCreateProps extends PageFrame {
  readonly stores: readonly { readonly id: string; readonly name: string }[];
  readonly credentials: readonly {
    readonly id: string;
    readonly name: string;
    readonly storeName: string;
  }[];
  readonly packs: readonly (PackChoice & { readonly byDefault: boolean })[];
  /** What was typed into the form that was refused. */
  readonly values?:
    | {
        readonly mode: WorkspaceMode;
        readonly credentialId?: string | undefined;
        readonly storeId?: string | undefined;
        readonly slug?: string | undefined;
        readonly name?: string | undefined;
        readonly storeView?: string | undefined;
        readonly storeAdminUrl?: string | undefined;
        readonly packs: readonly string[];
        readonly customerData: boolean;
        readonly writes?: boolean | undefined;
        readonly writesExperimental?: boolean | undefined;
        readonly writeApproval?: string | undefined;
      }
    | undefined;
}

export function workspaceCreatePage(props: WorkspaceCreateProps): string {
  const csrf = props.user.csrf;
  const typedIn = (mode: WorkspaceMode) => (props.values?.mode === mode ? props.values : undefined);
  const common = (p: WorkspaceMode) => (
    <>
      <TextField
        name="slug"
        id={`${p}-slug`}
        label="Address part"
        hint="Lower-case letters, digits or -. The workspace is at /w/<this>/mcp. It cannot be changed."
        required
        maxlength={40}
        value={typedIn(p)?.slug}
        spellcheck={false}
      />
      <TextField
        name="name"
        id={`${p}-name`}
        label="Name"
        required
        maxlength={200}
        value={typedIn(p)?.name}
      />
      <TextField
        name="storeView"
        id={`${p}-storeView`}
        label="Store view"
        hint="Code used when a call names none. Empty: the store's default."
        maxlength={64}
        value={typedIn(p)?.storeView}
        spellcheck={false}
      />
      <TextField
        name="storeAdminUrl"
        id={`${p}-storeAdminUrl`}
        label={ADMIN_URL_LABEL}
        hint={ADMIN_URL_HINT}
        maxlength={200}
        value={typedIn(p)?.storeAdminUrl}
        spellcheck={false}
      />
      <fieldset>
        <legend>Packs</legend>
        {props.packs.map((k) => (
          <Checkbox
            name="packs"
            id={`${p}-pack-${k.id}`}
            value={k.id}
            label={k.title}
            hint={k.description}
            checked={typedIn(p)?.packs.includes(k.id) ?? k.byDefault}
          />
        ))}
      </fieldset>
      <Checkbox
        name="customerData"
        id={`${p}-customerData`}
        label="Allow customer data"
        checked={typedIn(p)?.customerData === true}
        hint="People see it only when their grant allows it too."
      />
      <Checkbox
        name="writes"
        id={`${p}-writes`}
        label={WRITES_LABEL}
        checked={typedIn(p)?.writes === true}
        hint={WRITES_HINT}
      />
      <Checkbox
        name="writesExperimental"
        id={`${p}-writesExperimental`}
        label={CLOUD_LABEL}
        checked={typedIn(p)?.writesExperimental === true}
        hint={CLOUD_HINT}
      />
      <SelectField
        name="writeApproval"
        id={`${p}-writeApproval`}
        label={APPROVAL_LABEL}
        hint={APPROVAL_HINT}
        value={typedIn(p)?.writeApproval ?? 'panel'}
        options={APPROVAL_OPTIONS}
      />
    </>
  );
  return renderPage(
    <Layout
      title="Create a workspace"
      user={props.user}
      current={WORKSPACES}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Create a workspace"
        lead="Shared: everybody uses one credential. Personal: each person adds their own store login. This cannot be changed later."
      />
      <section aria-labelledby="shared-h">
        <h2 id="shared-h">Shared with a credential</h2>
        {props.credentials.length === 0 ? (
          <EmptyState>
            Add a <a href="/admin/credentials">credential</a> first.
          </EmptyState>
        ) : (
          <Form action={WORKSPACES} csrf={csrf} label="Create a shared workspace">
            <SelectField
              name="credentialId"
              label="Credential"
              required
              value={typedIn('shared')?.credentialId}
              options={props.credentials.map((c) => ({ value: c.id, label: `${c.name} (${c.storeName})` }))}
            />
            {common('shared')}
            <Button>Create shared workspace</Button>
          </Form>
        )}
      </section>
      <section aria-labelledby="personal-h">
        <h2 id="personal-h">Personal, with a store</h2>
        {props.stores.length === 0 ? (
          <EmptyState>
            Add a <a href="/admin/stores">store</a> first.
          </EmptyState>
        ) : (
          <Form action={WORKSPACES} csrf={csrf} label="Create a personal workspace">
            <input type="hidden" name="mode" value="personal" />
            <SelectField
              name="storeId"
              label="Store"
              required
              value={typedIn('personal')?.storeId}
              options={props.stores.map((s) => ({ value: s.id, label: s.name }))}
            />
            {common('personal')}
            <Button>Create personal workspace</Button>
          </Form>
        )}
      </section>
    </Layout>,
  );
}

export interface VersionRef {
  readonly version: string;
  readonly digest: string;
}

export interface WorkspaceExtensionItem {
  readonly extensionId: string;
  readonly title: string;
  /** A code extension of the deployment. */
  readonly code?: boolean | undefined;
  /** Why it has no tools here, and the digest to accept, if there is one. */
  readonly paused?: { readonly reason: string; readonly accept?: string | undefined } | undefined;
  /** Why it is on and has no tools, when it is not paused. */
  readonly leftOut?: string | undefined;
  /** Present when it is on. `tools`: their titles. */
  readonly on?:
    | (VersionRef & {
        /** Changes of this version may be proposed. */
        readonly writes?: boolean | undefined;
        readonly tools: readonly string[];
        readonly characters: number;
        readonly previous?: VersionRef | undefined;
      })
    | undefined;
  /** Every installed version, newest first. */
  readonly installed: readonly VersionRef[];
}

export interface WorkspaceDetailProps extends PageFrame {
  readonly workspace: WorkspaceRow & {
    readonly storeView?: string | undefined;
    readonly storeAdminUrl?: string | undefined;
    /** What the field shows: the stored one, or what was just typed. */
    readonly storeAdminUrlTyped?: string | undefined;
    readonly credentialId?: string | undefined;
    readonly createdAt: number;
    readonly quotas?: QuotaValues | undefined;
    readonly writesExperimental?: boolean | undefined;
    readonly writeApproval?: 'panel' | 'client' | undefined;
  };
  /** Changes are switched on for this server. Absent: not said. */
  readonly serverWrites?: boolean | undefined;
  /** Credentials of this store. */
  readonly credentials: readonly { readonly id: string; readonly name: string }[];
  /** The built-in packs of `GET /workspaces/:id/catalogue`, `core` included, which is always on. */
  readonly packs: readonly (PackChoice & {
    readonly on: boolean;
    /** Titles of its tools. */
    readonly tools: readonly string[];
    readonly characters: number;
  })[];
  readonly extensions: readonly WorkspaceExtensionItem[];
  /** Characters of the whole tool list as it is, and the most it may take. */
  readonly catalogue: { readonly characters: number; readonly limit: number };
  readonly people: readonly {
    readonly userId: string;
    readonly name: string;
    readonly email: string;
    readonly customerData: boolean;
    readonly limited: boolean;
    readonly writes?: boolean | undefined;
  }[];
  readonly morePeople: boolean;
  /** People without a grant here. */
  readonly others: readonly { readonly userId: string; readonly name: string; readonly email: string }[];
  /** There are more people than `others` was made from. */
  readonly moreOthers?: boolean | undefined;
}

const short = (digest: string) => <code title={digest}>{digest.slice(0, 19)}</code>;

function ExtensionCard(props: {
  readonly workspaceId: string;
  readonly csrf: string;
  readonly item: WorkspaceExtensionItem;
  readonly owner: boolean;
}) {
  const e = props.item;
  const base = `${WORKSPACES}/${enc(props.workspaceId)}/extensions`;
  const on = e.on;
  const choices = e.installed.filter((v) => v.digest !== on?.digest);
  return (
    <section class="card" aria-labelledby={`ext-${e.extensionId}`}>
      <h3 id={`ext-${e.extensionId}`}>
        {e.title}{' '}
        {e.leftOut !== undefined ? (
          <Badge tone="error">left out</Badge>
        ) : e.paused === undefined ? (
          <Badge tone={on === undefined ? 'muted' : 'ok'}>{on === undefined ? 'off' : 'on'}</Badge>
        ) : (
          <Badge tone="error">paused</Badge>
        )}
        {e.code === true ? <Badge tone="error">code</Badge> : null}
      </h3>
      {e.code === true ? <p class="warning">{CODE_IS_NOT_CONTAINED}</p> : null}
      {e.leftOut === undefined ? null : <p>{e.leftOut}</p>}
      {e.paused === undefined ? null : (
        <>
          <p>{e.paused.reason}</p>
          {e.paused.accept === undefined ? null : (
            <p>
              <a href={`${base}/preview?${new URLSearchParams({ digest: e.paused.accept }).toString()}`}>
                Read the difference, then accept it or not
              </a>
            </p>
          )}
        </>
      )}
      <Facts
        items={[
          ['Id', <code>{e.extensionId}</code>],
          ...(on === undefined
            ? []
            : ([
                ['Version', on.version],
                ['Digest', <code>{on.digest}</code>],
                ['Tools', `${on.tools.length}: ${on.tools.join(', ')}`],
                ['Characters', String(on.characters)],
              ] as const)),
        ]}
      />
      {choices.length === 0 || e.paused !== undefined ? null : (
        <QueryForm action={`${base}/preview`} label={`Choose a version of ${e.title}`}>
          <SelectField
            name="digest"
            id={`digest-${e.extensionId}`}
            label={on === undefined ? 'Version to switch on' : 'Another installed version'}
            options={choices.map((v) => ({
              value: v.digest,
              label: `${v.version} ${v.digest.slice(0, 19)}`,
            }))}
          />
          <Button variant="secondary">Show what changes</Button>
        </QueryForm>
      )}
      {on?.previous === undefined || e.code === true ? null : (
        <p>
          <a href={`${base}/preview?${new URLSearchParams({ digest: on.previous.digest }).toString()}`}>
            Go back to the previous version ({on.previous.version})
          </a>{' '}
          {short(on.previous.digest)}
        </p>
      )}
      {on === undefined || (on.writes !== true && (!props.owner || e.paused !== undefined)) ? null : (
        <Form
          action={`${base}/${enc(e.extensionId)}/writes`}
          csrf={props.csrf}
          label={`Changes of ${e.title}`}
        >
          <input type="hidden" name="digest" value={on.digest} />
          <input type="hidden" name="writes" value={on.writes === true ? 'off' : 'on'} />
          <p>
            {on.writes === true
              ? 'Changes that this version makes may be proposed here. Another version has to be allowed again.'
              : 'Changes that this version makes may not be proposed here.'}
          </p>
          <Button variant="secondary">{on.writes === true ? 'Stop its changes' : 'Allow its changes'}</Button>
        </Form>
      )}
      {on === undefined ? null : (
        <DangerForm
          action={`${base}/${enc(e.extensionId)}/delete`}
          csrf={props.csrf}
          id={`off-${e.extensionId}`}
          warning="Switch this extension off. It is taken from every grant of this workspace too."
          submit="Switch off"
        />
      )}
    </section>
  );
}

export function workspacePage(props: WorkspaceDetailProps): string {
  const w = props.workspace;
  const base = `${WORKSPACES}/${enc(w.id)}`;
  const csrf = props.user.csrf;
  const owner = props.user.role === 'owner';
  const { characters, limit } = props.catalogue;
  return renderPage(
    <Layout title={w.name} user={props.user} current={WORKSPACES} flash={props.flash} problem={props.problem}>
      <PageHeader
        title={w.name}
        actions={
          <LinkButton href={WORKSPACES} variant="secondary">
            All workspaces
          </LinkButton>
        }
      />
      <Facts
        items={[
          ['Address', <code>{`/w/${w.slug}/mcp`}</code>],
          ['Store', w.storeName],
          [
            'Sign-in',
            w.mode === 'personal' ? 'each person signs in themself' : (w.credentialName ?? 'shared'),
          ],
          ['Created', <Time at={w.createdAt} />],
        ]}
      />

      <h2>Settings</h2>
      <Form action={base} csrf={csrf} label="Settings">
        <TextField name="name" label="Name" required maxlength={200} value={w.name} />
        <TextField
          name="storeView"
          label="Store view"
          hint="Code used when a call names none. Empty: the store's default."
          value={w.storeView}
          maxlength={64}
          spellcheck={false}
        />
        {owner ? (
          // Sent only when it was changed; "-" stands for none, which a form cannot tell from an absent field.
          <input type="hidden" name="storeAdminUrlWas" value={w.storeAdminUrl ?? '-'} />
        ) : null}
        <TextField
          name="storeAdminUrl"
          label={ADMIN_URL_LABEL}
          hint={owner ? ADMIN_URL_HINT : 'Only an owner can change it.'}
          value={w.storeAdminUrlTyped}
          maxlength={200}
          disabled={!owner}
          spellcheck={false}
        />
        {w.mode === 'shared' ? (
          <SelectField
            name="credentialId"
            label="Credential"
            hint={owner ? undefined : 'Only an owner can change it.'}
            disabled={!owner}
            value={w.credentialId}
            options={props.credentials.map((c) => ({ value: c.id, label: c.name }))}
          />
        ) : null}
        {owner || w.customerData ? (
          // Sent only when it was changed, so that a save does not undo somebody else's change of it.
          <input type="hidden" name="customerDataWas" value={w.customerData ? 'on' : 'off'} />
        ) : null}
        <Checkbox
          name="customerData"
          label="Allow customer data"
          checked={w.customerData}
          disabled={!owner && !w.customerData}
          hint={
            owner ? 'People see it only when their grant allows it too.' : 'Only an owner can switch it on.'
          }
        />
        {props.serverWrites === false ? (
          <p class="hint">Changes are switched off for this whole server (SAB_WRITES).</p>
        ) : null}
        {/* As above: each is sent only when it was changed. */}
        {owner || w.writes === true ? (
          <input type="hidden" name="writesWas" value={w.writes === true ? 'on' : 'off'} />
        ) : null}
        <Checkbox
          name="writes"
          label={WRITES_LABEL}
          checked={w.writes === true}
          disabled={!owner && w.writes !== true}
          hint={owner ? WRITES_HINT : 'Only an owner can switch it on.'}
        />
        {owner || w.writesExperimental === true ? (
          <input
            type="hidden"
            name="writesExperimentalWas"
            value={w.writesExperimental === true ? 'on' : 'off'}
          />
        ) : null}
        <Checkbox
          name="writesExperimental"
          label={CLOUD_LABEL}
          checked={w.writesExperimental === true}
          disabled={!owner && w.writesExperimental !== true}
          hint={owner ? CLOUD_HINT : 'Only an owner can switch it on.'}
        />
        {owner || w.writeApproval === 'client' ? (
          <input type="hidden" name="writeApprovalWas" value={w.writeApproval ?? 'panel'} />
        ) : null}
        <SelectField
          name="writeApproval"
          label={APPROVAL_LABEL}
          hint={APPROVAL_HINT}
          disabled={!owner && w.writeApproval !== 'client'}
          value={w.writeApproval ?? 'panel'}
          options={APPROVAL_OPTIONS}
        />
        <Button>Save settings</Button>
      </Form>

      <h2>Size of the tool list</h2>
      <p>
        <meter
          min={0}
          max={limit}
          high={limit * 0.8}
          value={Math.min(characters, limit)}
          aria-label="Tool list size"
        >
          {`${characters} of ${limit}`}
        </meter>
      </p>
      <p>
        {`${characters} of ${limit} characters. A client sends the list to its model on every turn.`}
        {characters > limit ? <strong> Over the limit: switch something off.</strong> : null}
      </p>

      <h2>Packs</h2>
      <Form action={`${base}/packs`} csrf={csrf} label="Packs">
        {props.packs.map((k) => {
          const size = `${k.description ?? ''} ${k.tools.length} ${k.tools.length === 1 ? 'tool' : 'tools'}, ${k.characters} characters: ${k.tools.join(', ')}.`;
          return k.id === 'core' ? (
            <p>
              <strong>{k.title}</strong> (always on). {size}
            </p>
          ) : (
            <Checkbox
              name="packs"
              id={`pack-${k.id}`}
              value={k.id}
              checked={k.on}
              label={k.title}
              hint={size}
            />
          );
        })}
        <Button>Save packs</Button>
      </Form>

      <h2>Extensions</h2>
      {props.extensions.length === 0 ? (
        <EmptyState>
          No extension is installed. An owner can install one in the <a href="/admin/extensions">library</a>.
        </EmptyState>
      ) : (
        props.extensions.map((item) => (
          <ExtensionCard workspaceId={w.id} csrf={csrf} item={item} owner={owner} />
        ))
      )}

      <h2>People</h2>
      {props.people.length === 0 ? (
        <EmptyState>Nobody has access yet. Pick a person below.</EmptyState>
      ) : (
        <ul class="items">
          {props.people.map((p) => (
            <li>
              <a href={`${base}/grants/${enc(p.userId)}`}>{p.name}</a> ({p.email})
              {p.customerData ? <Badge tone="info">customer data</Badge> : null}
              {p.limited ? <Badge tone="info">some stores</Badge> : null}
              {p.writes === true ? <Badge tone="info">may propose changes</Badge> : null}
            </li>
          ))}
          {props.morePeople ? <li>And more: open a person under People.</li> : null}
        </ul>
      )}
      <h3>Give access</h3>
      {props.others.length === 0 ? (
        <p>
          Nobody else to add. <a href="/admin/users/new">Add a person</a>.
        </p>
      ) : (
        <ul class="items">
          {props.others.map((p) => (
            <li>
              <a href={`${base}/grants/${enc(p.userId)}`}>{p.name}</a> ({p.email})
            </li>
          ))}
        </ul>
      )}
      {props.moreOthers ? (
        <p class="hint">
          Not everybody is listed here. Open the others in <a href="/admin/users">People</a>.
        </p>
      ) : null}

      <QuotaForm
        action={`${base}/quotas`}
        csrf={csrf}
        values={w.quotas}
        lowerOnly={props.user.role !== 'owner'}
      />
      <p>
        <a href={`${base}/usage`}>What each person used</a>
      </p>

      <h2>Delete</h2>
      <DangerForm
        action={`${base}/delete`}
        csrf={csrf}
        id="delete-workspace"
        warning="Delete this workspace, its grants, its device tokens and its store logins. This cannot be undone."
        submit="Delete workspace"
      />
    </Layout>,
  );
}
