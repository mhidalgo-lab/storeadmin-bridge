// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// What one person gets in one workspace. Only what the workspace has can be chosen.
import {
  Button,
  Checkbox,
  DangerForm,
  EmptyState,
  Facts,
  Form,
  Layout,
  LinkButton,
  type PageFrame,
  PageHeader,
  TextField,
} from '../components.tsx';
import { renderPage } from '../render.ts';
import { QuotaForm, type QuotaValues } from './quotas.tsx';
import type { PackChoice } from './workspaces.tsx';

const enc = encodeURIComponent;
/** Empty inputs offered to add codes without JavaScript. */
const BLANKS = 3;

export interface StoreLimit {
  readonly websites: readonly string[];
  readonly storeViews: readonly string[];
}

export interface GrantProps extends PageFrame {
  readonly workspace: {
    readonly id: string;
    readonly name: string;
    readonly customerData: boolean;
    readonly writes?: boolean | undefined;
    readonly quotas?: QuotaValues | undefined;
  };
  readonly person: { readonly id: string; readonly name: string; readonly email: string };
  /** Absent: the person has none yet. */
  readonly grant?:
    | {
        readonly id: string;
        readonly packs: readonly string[];
        readonly extensions: readonly string[];
        readonly customerData: boolean;
        readonly writes?: boolean | undefined;
        readonly storeLimit?: StoreLimit | undefined;
        readonly quotas?: QuotaValues | undefined;
      }
    | undefined;
  /** Packs of the workspace. */
  readonly packs: readonly PackChoice[];
  /** Extensions on in the workspace, each with the fields of customer data it could show (`tool.field`). */
  readonly extensions: readonly {
    readonly extensionId: string;
    readonly title: string;
    readonly personalData: readonly string[];
  }[];
  /** False for an admin looking at the grant of an owner, of another admin or its own. */
  readonly canEdit: boolean;
  /** What was chosen in the form that was refused. */
  readonly values?:
    | {
        readonly packs: readonly string[];
        readonly extensions: readonly string[];
        readonly customerData: boolean;
        readonly writes?: boolean | undefined;
        readonly storeLimit?: StoreLimit | undefined;
      }
    | undefined;
}

function CodeList(props: {
  readonly name: string;
  readonly label: string;
  readonly codes: readonly string[];
}) {
  return (
    <fieldset>
      <legend>{props.label}</legend>
      {[...props.codes, ...Array<string>(BLANKS).fill('')].map((code, i) => (
        <TextField
          name={props.name}
          id={`${props.name}-${i}`}
          label={`${props.label}: code ${i + 1}`}
          value={code}
          maxlength={64}
          spellcheck={false}
          autocomplete="off"
        />
      ))}
    </fieldset>
  );
}

export function grantPage(props: GrantProps): string {
  const { grant, workspace: w, person } = props;
  const csrf = props.user.csrf;
  const owner = props.user.role === 'owner';
  const back = `/admin/workspaces/${enc(w.id)}`;
  const chosen = props.values ?? grant;
  const limit = grant?.storeLimit;
  const shownLimit = props.values?.storeLimit ?? limit;
  // A wider limit would show the customers of more stores: an admin leaves it as it is.
  const limitFixed = !owner && (grant?.customerData === true || grant?.writes === true);
  const mayCustomer = w.customerData && (owner || grant?.customerData === true);
  const mayWrites = w.writes === true && (owner || grant?.writes === true);
  return renderPage(
    <Layout
      title="Access"
      user={props.user}
      current="/admin/workspaces"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title={`Access of ${person.name} to ${w.name}`}
        actions={
          <LinkButton href={back} variant="secondary">
            Back to the workspace
          </LinkButton>
        }
      />
      <Facts
        items={[
          ['Person', <a href={`/admin/users/${enc(person.id)}`}>{person.name}</a>],
          ['Email', person.email],
        ]}
      />
      {grant === undefined ? <p>This person has no access yet. Choose and save to give it.</p> : null}
      {props.canEdit ? (
        <Form
          action={grant === undefined ? '/admin/grants' : `/admin/grants/${enc(grant.id)}`}
          csrf={csrf}
          label="Access"
        >
          {grant === undefined ? (
            <>
              <input type="hidden" name="workspaceId" value={w.id} />
              <input type="hidden" name="userId" value={person.id} />
            </>
          ) : null}
          <fieldset>
            <legend>Packs</legend>
            {props.packs.length === 0 ? <EmptyState>The workspace has no packs on.</EmptyState> : null}
            {props.packs.map((k) => (
              <Checkbox
                name="packs"
                id={`pack-${k.id}`}
                value={k.id}
                label={k.title}
                hint={k.description}
                checked={chosen === undefined || chosen.packs.includes(k.id)}
              />
            ))}
          </fieldset>
          <fieldset>
            <legend>Extensions</legend>
            {props.extensions.length === 0 ? (
              <EmptyState>The workspace has no extension on.</EmptyState>
            ) : null}
            {props.extensions.map((e) => (
              <Checkbox
                name="extensions"
                id={`ext-${e.extensionId}`}
                value={e.extensionId}
                label={e.title}
                hint={
                  e.personalData.length === 0
                    ? 'Marks no field as customer data.'
                    : `With customer data it could show: ${e.personalData.join(', ')}`
                }
                checked={chosen?.extensions.includes(e.extensionId) === true}
              />
            ))}
          </fieldset>
          {grant !== undefined && mayCustomer ? (
            // Sent only when it was changed, so that a save does not undo somebody else's change of it.
            <input type="hidden" name="customerDataWas" value={grant.customerData ? 'on' : 'off'} />
          ) : null}
          <Checkbox
            name="customerData"
            label="Show customer data"
            checked={chosen?.customerData === true}
            disabled={!mayCustomer}
            hint={
              !w.customerData
                ? 'The workspace does not allow customer data.'
                : owner
                  ? 'Names, addresses and emails of customers.'
                  : 'Only an owner can switch it on.'
            }
          />
          {grant !== undefined && mayWrites ? (
            <input type="hidden" name="writesWas" value={grant.writes === true ? 'on' : 'off'} />
          ) : null}
          <Checkbox
            name="writes"
            label="May propose changes"
            checked={chosen?.writes === true}
            disabled={!mayWrites}
            hint={
              w.writes !== true
                ? 'The workspace does not allow changes.'
                : owner
                  ? 'Experimental. This person approves each change their assistant proposes.'
                  : 'Only an owner can switch it on.'
            }
          />
          <h2>Store limit</h2>
          <p>
            Codes of the websites and store views this person may see. With both lists empty they see the
            whole store. With any code, they see only those, and tools that cannot be narrowed to them are not
            offered.
          </p>
          {limitFixed ? (
            <p>
              {limit === undefined
                ? 'The whole store.'
                : `Websites: ${limit.websites.join(', ') || 'none'}. Store views: ${limit.storeViews.join(', ') || 'none'}.`}{' '}
              Only an owner can change the limit of a grant that shows customer data or may propose changes.
            </p>
          ) : (
            <>
              <input type="hidden" name="storeLimit" value="edit" />
              <CodeList name="websites" label="Websites" codes={shownLimit?.websites ?? []} />
              <CodeList name="storeViews" label="Store views" codes={shownLimit?.storeViews ?? []} />
            </>
          )}
          <Button>{grant === undefined ? 'Give access' : 'Save access'}</Button>
        </Form>
      ) : (
        <p class="hint">Only an owner can change this person's access.</p>
      )}
      {props.canEdit && grant !== undefined ? (
        <>
          <QuotaForm
            action={`/admin/grants/${enc(grant.id)}/quotas`}
            csrf={csrf}
            values={grant.quotas}
            grant={{ defaults: w.quotas }}
            lowerOnly={!owner}
          />
          <h2>Remove</h2>
          <DangerForm
            action={`/admin/grants/${enc(grant.id)}/delete`}
            csrf={csrf}
            id="delete-grant"
            warning="Remove this access. Their device tokens of this workspace and their store login stop working."
            submit="Remove access"
          />
        </>
      ) : null}
    </Layout>,
  );
}
