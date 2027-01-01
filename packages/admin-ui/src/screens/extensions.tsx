// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// The extension library and the change of a workspace. What was reviewed is what is installed (digest), and what was
// shown is what is switched on (`digest` and `expect`).
import {
  Badge,
  Button,
  DangerForm,
  EmptyState,
  Facts,
  Form,
  Layout,
  LinkButton,
  nextHref,
  type PageFrame,
  PageHeader,
  Pager,
  Time,
} from '../components.tsx';
import { renderPage } from '../render.ts';
import { DiffView, type ExtensionDiff, type Inspection, InspectionView } from './manifest.tsx';

const LIBRARY = '/admin/extensions';
const enc = encodeURIComponent;

/** What a person reads wherever code is named: nothing on a page contains it. */
export const CODE_IS_NOT_CONTAINED =
  'Code is not contained: it runs with all the rights of this server and can reach every secret and the data of every workspace. Only whoever deploys the server can add or change it.';

export interface LibraryVersion {
  /** Absent or `manifest`: installed by an owner. `code`: part of a deployment. */
  readonly kind?: 'manifest' | 'code' | undefined;
  /** Of code: this server has it. */
  readonly deployed?: boolean | undefined;
  readonly extensionId: string;
  readonly version: string;
  readonly digest: string;
  readonly title: string;
  readonly installedAt: number;
}

export interface LibraryProps extends PageFrame {
  readonly versions: readonly LibraryVersion[];
  readonly next?: string | undefined;
}

export function libraryPage(props: LibraryProps): string {
  const owner = props.user.role === 'owner';
  const groups = new Map<string, LibraryVersion[]>();
  for (const v of props.versions) groups.set(v.extensionId, [...(groups.get(v.extensionId) ?? []), v]);
  return renderPage(
    <Layout
      title="Extensions"
      user={props.user}
      current={LIBRARY}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Extensions"
        lead="Installed versions. Installing switches nothing on: each workspace chooses."
      />
      {props.versions.some((v) => v.kind === 'code') ? <p class="warning">{CODE_IS_NOT_CONTAINED}</p> : null}
      {groups.size === 0 ? (
        <EmptyState>
          No extension is installed.{' '}
          {owner ? 'Upload or paste a manifest below.' : 'An owner can install one.'}
        </EmptyState>
      ) : (
        [...groups].map(([id, versions]) => (
          <section class="card" aria-label={id}>
            <h2 class="verbatim">{id}</h2>
            <ul class="items">
              {versions.map((v) => (
                <li>
                  <a href={`${LIBRARY}/${enc(v.digest)}`}>{`${v.title} ${v.version}`}</a>{' '}
                  {v.kind === 'code' ? (
                    <>
                      <Badge tone="error">code</Badge>{' '}
                      <Badge tone={v.deployed === true ? 'ok' : 'muted'}>
                        {v.deployed === true ? 'deployed' : 'not deployed'}
                      </Badge>{' '}
                      first deployed
                    </>
                  ) : (
                    'installed'
                  )}{' '}
                  <Time at={v.installedAt} /> <code>{v.digest}</code>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      <Pager label="Extension pages" next={nextHref(LIBRARY, {}, props.next)} />
      {owner ? (
        <>
          <h2>Review a manifest</h2>
          <p>You read everything it adds before it is installed.</p>
          <Form action={`${LIBRARY}/review`} csrf={props.user.csrf} label="Upload a manifest" multipart>
            <div class="field">
              <label for="manifest-file">Manifest file</label>
              <input type="file" id="manifest-file" name="manifest" accept=".yaml,.yml,.json" required />
            </div>
            <Button>Review the file</Button>
          </Form>
          <Form action={`${LIBRARY}/review`} csrf={props.user.csrf} label="Paste a manifest" multipart>
            <div class="field">
              <label for="manifest-text">Or paste the manifest</label>
              <textarea id="manifest-text" name="manifest" rows={10} required spellcheck={false}></textarea>
            </div>
            <Button>Review the text</Button>
          </Form>
        </>
      ) : null}
    </Layout>,
  );
}

/** The JSON of `POST /extensions/review`. */
export interface ExtensionReviewView extends Inspection {
  readonly extensionId: string;
  readonly version: string;
  readonly title: string;
  readonly digest: string;
  /** This very text is installed already. */
  readonly installed: boolean;
  readonly characters: number;
  readonly warnings: readonly string[];
  /** The newest installed version of this extension, and what changes from it. */
  readonly from?: { readonly version: string; readonly digest: string } | undefined;
  readonly changes?: ExtensionDiff | undefined;
}

export interface ExtensionReviewProps extends PageFrame {
  /** The text that was reviewed, sent back as it is. */
  readonly manifest: string;
  readonly review: ExtensionReviewView;
}

function Warnings(props: { readonly warnings: readonly string[] }) {
  return props.warnings.length === 0 ? null : (
    <div class="warning">
      <h2>Warnings</h2>
      <ul class="items">
        {props.warnings.map((w) => (
          <li class="verbatim">{w}</li>
        ))}
      </ul>
    </div>
  );
}

export function extensionReviewPage(props: ExtensionReviewProps): string {
  const r = props.review;
  return renderPage(
    <Layout
      title="Review an extension"
      user={props.user}
      current={LIBRARY}
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title="Review before installing"
        lead="The descriptions are text the model trusts, the requests are what it reaches and the fields are what it shows."
      />
      <Facts
        items={[
          ['Extension', <code>{r.extensionId}</code>],
          ['Title', r.title],
          ['Version', r.version],
          ['Digest', <code>{r.digest}</code>],
          ['Characters', String(r.characters)],
        ]}
      />
      <Warnings warnings={r.warnings} />
      {r.from === undefined || r.changes === undefined ? (
        <p>There is no installed version to compare with: everything below is new.</p>
      ) : (
        <section aria-label="Difference">
          <p>
            Compared with the installed version {r.from.version} <code>{r.from.digest}</code>.
          </p>
          <DiffView diff={r.changes} />
        </section>
      )}
      <InspectionView inspection={r} />
      <h2>Install</h2>
      {r.installed ? (
        <p>This version is installed already.</p>
      ) : (
        <Form action={LIBRARY} csrf={props.user.csrf} label="Install" multipart>
          <textarea name="manifest" hidden readonly>
            {/* A browser drops one line end right after the tag: this one, not one of the manifest. */}
            {`\n${props.manifest}`}
          </textarea>
          <input type="hidden" name="digest" value={r.digest} />
          <Button>Install this version</Button>
        </Form>
      )}
      <p>
        <a href={LIBRARY}>Cancel</a>
      </p>
    </Layout>,
  );
}

export interface ExtensionDetailProps extends PageFrame {
  readonly version: LibraryVersion;
  readonly characters: number;
  readonly warnings: readonly string[];
  readonly inspection: Inspection;
  /** Workspaces that run this very version. */
  readonly usedIn: readonly { readonly id: string; readonly name: string }[];
}

export function extensionPage(props: ExtensionDetailProps): string {
  const v = props.version;
  return renderPage(
    <Layout title={v.title} user={props.user} current={LIBRARY} flash={props.flash} problem={props.problem}>
      <PageHeader
        title={`${v.title} ${v.version}`}
        actions={
          <LinkButton href={LIBRARY} variant="secondary">
            All extensions
          </LinkButton>
        }
      />
      <Facts
        items={[
          ['Extension', <code>{v.extensionId}</code>],
          ...(v.kind === 'code' ? ([['Kind', 'code of the deployment']] as const) : []),
          ['Digest', <code>{v.digest}</code>],
          [v.kind === 'code' ? 'First deployed' : 'Installed', <Time at={v.installedAt} />],
          ['Characters', String(props.characters)],
        ]}
      />
      <Warnings warnings={props.warnings} />
      <h2>Where it is used</h2>
      {props.usedIn.length === 0 ? (
        <EmptyState>No workspace runs it. Switch it on from a workspace.</EmptyState>
      ) : (
        <ul class="items">
          {props.usedIn.map((w) => (
            <li>
              <a href={`/admin/workspaces/${enc(w.id)}`}>{w.name}</a>
            </li>
          ))}
        </ul>
      )}
      <InspectionView inspection={props.inspection} />
      {props.user.role === 'owner' && !(v.kind === 'code' && v.deployed === true) ? (
        <>
          <h2>Uninstall</h2>
          <DangerForm
            action={`${LIBRARY}/${enc(v.digest)}/delete`}
            csrf={props.user.csrf}
            id="uninstall"
            warning="Uninstall this version. Refused while a workspace uses it."
            submit="Uninstall"
          />
        </>
      ) : null}
    </Layout>,
  );
}

/** Exactly the JSON of `GET /workspaces/:id/extensions/preview`. */
export interface ExtensionPreview extends ExtensionDiff {
  readonly extensionId: string;
  readonly from?: { readonly version: string; readonly digest: string } | undefined;
  readonly to: { readonly version: string; readonly digest: string; readonly title: string };
  /** A code extension; `unreadable`: what was accepted cannot be compared with. */
  readonly code?: boolean | undefined;
  readonly unreadable?: boolean | undefined;
  readonly catalogue: { readonly before: number; readonly after: number; readonly limit: number };
}

export interface ExtensionPreviewProps extends PageFrame {
  readonly workspace: { readonly id: string; readonly name: string };
  readonly preview: ExtensionPreview;
}

export function extensionPreviewPage(props: ExtensionPreviewProps): string {
  const p = props.preview;
  const back = `/admin/workspaces/${enc(props.workspace.id)}`;
  const { before, after, limit } = p.catalogue;
  const tooBig = after > limit && after > before;
  return renderPage(
    <Layout
      title="What changes"
      user={props.user}
      current="/admin/workspaces"
      flash={props.flash}
      problem={props.problem}
    >
      <PageHeader
        title={`${p.to.title}: what changes in ${props.workspace.name}`}
        lead={p.from === undefined ? 'It is switched on: everything is new.' : undefined}
      />
      {p.code === true ? (
        <p class="warning">
          {CODE_IS_NOT_CONTAINED} What is compared is what it declares: a change of code alone does not show.
        </p>
      ) : null}
      {p.unreadable === true ? (
        <p class="warning">The accepted declaration cannot be read any more: everything counts as new.</p>
      ) : null}
      {p.code === true && p.from !== undefined ? (
        <p>
          Until it is accepted it has no tools here. Accepting leaves its changes off until an owner allows
          them.
        </p>
      ) : null}
      <Facts
        items={[
          ['Extension', <code>{p.extensionId}</code>],
          [
            'From',
            p.from === undefined ? (
              'off'
            ) : (
              <>
                {p.from.version} <code>{p.from.digest}</code>
              </>
            ),
          ],
          [
            'To',
            <>
              {p.to.version} <code>{p.to.digest}</code>
            </>,
          ],
          ['Tool list', `${before} -> ${after} of ${limit} characters`],
        ]}
      />
      <DiffView diff={p} />
      <h2>Confirm</h2>
      {tooBig ? (
        <p class="warning">The tool list would be over the limit. Switch something off first.</p>
      ) : (
        <Form action={`${back}/extensions/${enc(p.extensionId)}`} csrf={props.user.csrf} label="Confirm">
          <input type="hidden" name="digest" value={p.to.digest} />
          <input type="hidden" name="expect" value={p.from?.digest ?? ''} />
          <Button>
            {p.from === undefined
              ? 'Switch on'
              : p.code === true
                ? 'Accept this declaration'
                : 'Change version'}
          </Button>
        </Form>
      )}
      <p>
        <a href={back}>Cancel</a>
      </p>
    </Layout>,
  );
}
