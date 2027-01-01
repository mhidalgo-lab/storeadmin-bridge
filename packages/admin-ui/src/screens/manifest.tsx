// SPDX-License-Identifier: Apache-2.0
/** @jsxImportSource hono/jsx */
// What an extension can do and what another version changes. All of it is text of a manifest: escaped, hidden
// characters written out by `renderPage`, wrapped, and never a link. The types restate the JSON of the admin API.
import type { Child } from 'hono/jsx';
import type { JSX } from 'hono/jsx/jsx-runtime';
import { Badge, Facts } from '../components.tsx';

export interface ToolView {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly operation: string;
  readonly request: string;
  readonly arguments: ReadonlyArray<{
    readonly name: string;
    readonly required: boolean;
    readonly sentAs?: string;
    readonly values?: readonly string[];
    readonly description?: string;
  }>;
  readonly fields: readonly string[];
  readonly personalData: readonly string[];
  readonly storeScope: string;
  readonly write?: {
    readonly request: string;
    readonly appliesTo: string;
    readonly body: ReadonlyArray<{ readonly path: string; readonly source: string }>;
    readonly before?: { readonly request: string; readonly compare: readonly string[] };
    /** Of a code extension: what it may show of the present state, which nothing checks. */
    readonly says?: readonly string[];
    readonly boxes: readonly string[];
    readonly irreversible: boolean;
  };
}

export interface Inspection {
  readonly requires: readonly string[];
  readonly operations: ReadonlyArray<{
    readonly name: string;
    readonly request: string;
    readonly writes?: boolean;
    readonly body?: unknown;
    readonly params?: unknown;
    readonly answer?: unknown;
    readonly search?: unknown;
    readonly sort?: unknown;
  }>;
  readonly lookups: ReadonlyArray<{ readonly field: string }>;
  readonly tools: readonly ToolView[];
}

export interface ExtensionDiff {
  /** Of a code extension: what of the extension as a whole is different. */
  readonly extension?: readonly string[];
  /** Of a code extension: what is different in full, as it was accepted and as it is deployed. */
  readonly values?: ReadonlyArray<{
    readonly of: string;
    readonly what: string;
    readonly before?: string;
    readonly after?: string;
  }>;
  readonly writes: ReadonlyArray<{ readonly tool: string; readonly new: boolean; readonly what: string }>;
  readonly tools: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: ReadonlyArray<{ readonly name: string; readonly what: readonly string[] }>;
  };
  readonly paths: { readonly added: readonly string[]; readonly removed: readonly string[] };
  readonly fields: { readonly added: readonly string[]; readonly removed: readonly string[] };
  readonly personalData: { readonly added: readonly string[]; readonly unmarked: readonly string[] };
  readonly scope: ReadonlyArray<{ readonly tool: string; readonly from?: string; readonly to: string }>;
  readonly descriptions: ReadonlyArray<{ readonly tool: string; readonly text: string }>;
}

function Items(props: { readonly items: readonly Child[]; readonly none?: string }): JSX.Element {
  return props.items.length === 0 ? (
    <p class="muted">{props.none ?? 'none'}</p>
  ) : (
    <ul class="items">
      {props.items.map((i) => (
        <li class="verbatim">{i}</li>
      ))}
    </ul>
  );
}

const codes = (items: readonly string[]) => items.map((i) => <code>{i}</code>);

/** A heading and a list; a part that newly shows something is framed and says "new". */
function Part(props: { readonly title: string; readonly items: readonly Child[]; readonly isNew?: boolean }) {
  const marked = props.isNew === true && props.items.length > 0;
  return (
    <div class={marked ? 'newly' : undefined}>
      <h3>
        {props.title} {marked ? <Badge tone="error">new</Badge> : null}
      </h3>
      <Items items={props.items} />
    </div>
  );
}

export function DiffView(props: { readonly diff: ExtensionDiff }): JSX.Element {
  const d = props.diff;
  return (
    <>
      {d.writes.length === 0 ? null : (
        <>
          <h2>Changes to the store it can make</h2>
          <Part
            title="New or different changes"
            isNew
            items={d.writes.map((w) => (
              <>
                <code>{w.tool}</code>
                {` (${w.new ? 'new' : 'changed'}): ${w.what}`}
              </>
            ))}
          />
        </>
      )}
      <h2>What becomes newly visible</h2>
      <Part title="Paths and queries of the store" isNew items={codes(d.paths.added)} />
      <Part title="Fields" isNew items={codes(d.fields.added)} />
      <Part title="Customer data" isNew items={codes(d.personalData.added)} />
      <Part
        title="No longer marked as customer data, so shown to everybody"
        isNew
        items={codes(d.personalData.unmarked)}
      />
      <Part
        title="Store scope"
        isNew
        items={d.scope.map((s) => `${s.tool}: ${s.from ?? 'not there'} -> ${s.to}`)}
      />
      <Part
        title="Descriptions the model reads"
        isNew
        items={d.descriptions.map((t) => (
          <>
            <code>{t.tool}</code>
            {`: ${t.text}`}
          </>
        ))}
      />
      {d.values === undefined || d.values.length === 0 ? null : (
        <>
          <h2>What is accepted, in full</h2>
          {d.values.map((v) => (
            <section class="card">
              <h3 class="verbatim">{`${v.of}: ${v.what}`}</h3>
              <Facts
                items={[
                  ...(v.before === undefined
                    ? []
                    : ([['Accepted before', <code class="verbatim">{v.before}</code>]] as const)),
                  ['Deployed now', <code class="verbatim">{v.after ?? 'none'}</code>],
                ]}
              />
            </section>
          ))}
        </>
      )}
      <h2>Other changes</h2>
      {d.extension === undefined ? null : <Part title="Of the extension itself" items={d.extension} />}
      <Part title="Tools added" items={codes(d.tools.added)} />
      <Part title="Tools removed" items={codes(d.tools.removed)} />
      <Part title="Tools changed" items={d.tools.changed.map((c) => `${c.name}: ${c.what.join(', ')}`)} />
      <Part title="Paths and queries no longer reached" items={codes(d.paths.removed)} />
      <Part title="Fields no longer shown" items={codes(d.fields.removed)} />
    </>
  );
}

/** What a tool can change, before anything about what is read: it is what matters most. */
function Writes(props: { readonly tools: readonly ToolView[] }) {
  const writing = props.tools.filter((t) => t.write !== undefined);
  return writing.length === 0 ? null : (
    <div class="warning">
      <h2>It can change the store</h2>
      <p>Only where the writes of this extension are allowed, and a person approves each change.</p>
      {writing.map((t) => {
        const w = t.write as NonNullable<ToolView['write']>;
        return (
          <section class="card">
            <h3 class="verbatim">{t.name}</h3>
            <Facts
              items={[
                ['Request', <code>{w.request}</code>],
                ['Applies to', w.appliesTo],
                ['Sends', <Items items={w.body.map((b) => `${b.path}: ${b.source}`)} />],
                [
                  'Shown before',
                  w.says !== undefined ? (
                    `what the code says, which the server does not check${w.says.length === 0 ? '' : `: ${w.says.join(', ')}`}`
                  ) : w.before === undefined ? (
                    'nothing: no present state is shown'
                  ) : (
                    <>
                      <code>{w.before.request}</code>
                      {w.before.compare.length === 0 ? '' : `, ${w.before.compare.join(', ')}`}
                    </>
                  ),
                ],
                ['Boxes of its own', <Items items={w.boxes} />],
                ['Can be taken back', w.irreversible ? 'no' : 'not said'],
              ]}
            />
          </section>
        );
      })}
    </div>
  );
}

export function InspectionView(props: { readonly inspection: Inspection }): JSX.Element {
  const i = props.inspection;
  return (
    <>
      <Writes tools={i.tools} />
      <h2>Store modules it needs</h2>
      <Items items={codes(i.requires)} />
      <h2>Requests it can make</h2>
      <Items
        items={i.operations.map((o) => (
          <>
            <code>{o.name}</code>: <code>{o.request}</code>
            {o.writes === true ? <Badge tone="error">changes</Badge> : null}
            {(['body', 'params', 'answer', 'search', 'sort'] as const).map((k) =>
              o[k] === undefined ? null : (
                <>
                  <br />
                  {`${k}: `}
                  <code>{JSON.stringify(o[k])}</code>
                </>
              ),
            )}
          </>
        ))}
      />
      <h2>Labels it looks up</h2>
      <Items items={i.lookups.map((l) => <code>{JSON.stringify(l)}</code>)} />
      <h2>Tools</h2>
      {i.tools.map((t) => (
        <section class="card">
          <h3 class="verbatim">{t.name}</h3>
          <Facts
            items={[
              ['Title', t.title],
              ['Description', <span class="verbatim">{t.description}</span>],
              ['Request', <code>{t.request}</code>],
              ['Store scope', t.storeScope],
              [
                'Arguments',
                <Items
                  items={t.arguments.map((a) =>
                    [
                      a.name,
                      a.required ? ' (required)' : '',
                      a.sentAs === undefined ? '' : `, sent as ${a.sentAs}`,
                      a.values === undefined ? '' : `, one of ${a.values.join(', ')}`,
                      a.description === undefined ? '' : `: ${a.description}`,
                    ].join(''),
                  )}
                />,
              ],
              ['Fields', <Items items={codes(t.fields)} />],
              ['Customer data', <Items items={codes(t.personalData)} />],
            ]}
          />
        </section>
      ))}
    </>
  );
}
