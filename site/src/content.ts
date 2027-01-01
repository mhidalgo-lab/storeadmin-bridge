// SPDX-License-Identifier: Apache-2.0
// Writes the Markdown the site is built from into astro/content/docs: the pages of docs/ with their links adjusted, a
// page per tool (built in, and of the bundled extensions) and a page per CLI command from the built CLI's help.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BUILT_IN_PACKS,
  extensionPack,
  type Pack,
  parseExtension,
  type ToolDefinition,
  VERSION,
} from '../../packages/core/src/index.ts';
import { repoFiles } from '../../scripts/files.ts';
import { DETAILED_HELP, GUIDES, parseCommands } from './cli.ts';
import {
  escapeMarkdown,
  type LinkContext,
  mapLinks,
  pageUrl,
  refuseFrontMatter,
  siteLink,
  splitTitle,
  stripComments,
  titleOf,
} from './markdown.ts';
import { type Doc, FOLDERS, type Group, selectDocs, sidebar } from './nav.ts';
import { GITHUB, NAV, REPO, STAGE } from './paths.ts';
import { type Release, release } from './release.ts';
import { packTable, toolBody } from './tools.ts';

export interface Manifest {
  readonly version: string;
  /** The tag of the release, or the commit that stands in for it. */
  readonly releaseRef: string;
  readonly sidebar: Group[];
}

export interface Notice {
  readonly type: 'note' | 'caution';
  readonly title: string;
  readonly text: string;
  readonly link?: { readonly label: string; readonly href: string };
}

export interface FrontMatter {
  readonly title: string;
  /** Where the text is edited; generated pages have none. */
  readonly editUrl?: string;
  readonly notices?: readonly Notice[];
}

const read = (path: string): string => readFileSync(join(REPO, path), 'utf8');

/** The only front matter there is: the generator's. Each value is JSON, which YAML reads as data. */
export function withFrontMatter({ title, editUrl, notices = [] }: FrontMatter, body: string): string {
  const data = { title, editUrl: editUrl ?? false, notices };
  const lines = Object.entries(data).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `---\n${lines.join('\n')}\n---\n\n${body}\n`;
}

function write(page: string, front: FrontMatter, body: string): void {
  const target = join(STAGE, page);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, withFrontMatter(front, body));
}

function kind(path: string): 'file' | 'dir' | undefined {
  const stat = statSync(join(REPO, path), { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  return stat.isDirectory() ? 'dir' : 'file';
}

/**
 * An image is copied next to the pages, so only an image may be: a `.md` file would become a page with front matter of
 * its own, and an SVG opened by itself runs its script on this origin, without the policy of the pages.
 */
export function refuseUnlessImage(source: string, path: string): void {
  if (!/\.(png|jpe?g|gif|webp|avif)$/i.test(path))
    throw new Error(
      `${source}: "${path}" cannot be an image of the site: use a png, jpg, gif, webp or avif file`,
    );
}

function contextFor(source: string, page: string, pageOf: ReadonlyMap<string, string>): LinkContext {
  return {
    source,
    page,
    pageOf,
    kind,
    github: GITHUB,
    image: (path) => {
      refuseUnlessImage(source, path);
      const copy = path.replace(/^docs\//, '');
      mkdirSync(dirname(join(STAGE, copy)), { recursive: true });
      copyFileSync(join(REPO, path), join(STAGE, copy));
      return copy;
    },
  };
}

const rewrite = (markdown: string, context: LinkContext): string =>
  mapLinks(stripComments(markdown), (target, image) => siteLink(target, context, image));

function newerNotices(state: 'new' | 'changed' | undefined): Notice[] {
  if (state === undefined) return [];
  const text =
    state === 'new'
      ? `This page is newer than release ${VERSION}. It may describe something that release does not have.`
      : `This page changed after release ${VERSION}. Parts of it may describe something that release does not have.`;
  return [{ type: 'note', title: `Not in ${VERSION}`, text }];
}

interface PageOfDocs {
  readonly page: string;
  readonly folder: string;
  readonly title: string;
}

function docPages(docs: readonly Doc[], pageOf: ReadonlyMap<string, string>, since: Release): PageOfDocs[] {
  return docs.map((doc) => {
    const markdown = read(doc.source);
    const { title, body } = splitTitle(rewrite(markdown, contextFor(doc.source, doc.page, pageOf)), doc.page);
    write(
      doc.page,
      {
        title,
        editUrl: `${GITHUB}/edit/main/${doc.source}`,
        notices: newerNotices(since.changed.get(doc.source)),
      },
      refuseFrontMatter(doc.source, body),
    );
    return { page: doc.page, folder: doc.folder, title };
  });
}

/** A folder without its own README gets an index, which keeps the address of the section. */
function sectionIndexes(pages: readonly PageOfDocs[]): PageOfDocs[] {
  return Object.entries(FOLDERS).flatMap(([folder, { title }]) => {
    const page = `${folder}/index.md`;
    if (folder === '' || pages.some((p) => p.page === page)) return [];
    const list = pages
      .filter((p) => p.folder === folder)
      .map((p) => `- [${escapeMarkdown(p.title)}](${pageUrl(p.page)})`);
    write(page, { title }, list.join('\n'));
    return [{ page, folder, title }];
  });
}

type State = 'new' | 'changed' | undefined;

/** New: the release did not name it. Changed: the code the tools are made of differs, which may or may not show here. */
function toolState(since: Release, pack: Pack, t: ToolDefinition): State {
  const bundled = pack.extension !== undefined;
  const had = bundled
    ? since.had(`^  ${t.name.slice(pack.id.length + 1)}:`, `extensions/${pack.id}/extension.yaml`)
    : since.had(`'${t.name}'`, 'packages/core/src/tools');
  if (!had) return 'new';
  return since.differs(bundled ? `extensions/${pack.id}` : 'packages/core/src/tools') ? 'changed' : undefined;
}

function toolNotices(t: ToolDefinition, state: State): Notice[] {
  const notices: Notice[] = [];
  if (state === 'new')
    notices.push({
      type: 'note',
      title: `Not in ${VERSION}`,
      text: `This tool is newer than release ${VERSION}.`,
    });
  if (state === 'changed')
    notices.push({
      type: 'note',
      title: `May differ from ${VERSION}`,
      text: `The code of the tools changed after release ${VERSION}. This tool may differ from what that release has.`,
    });
  if (t.kind !== 'read')
    notices.push({
      type: 'caution',
      title: 'This tool changes the store',
      text: 'Changes are off unless you allow them, and a person approves each one before it is sent.',
      link: { label: 'Changes with approval', href: pageUrl('guide/writes.md') },
    });
  return notices;
}

function writeToolPages(since: Release, packs: readonly Pack[]): void {
  for (const pack of packs)
    for (const t of pack.tools)
      write(
        `tools/${t.name}.md`,
        { title: t.name, notices: toolNotices(t, toolState(since, pack, t)) },
        toolBody(t, pack),
      );
}

const toolGroup = (pack: Pack, label: string): Group => ({
  label,
  collapsed: true,
  items: pack.tools.map((t) => ({ label: t.name, link: `/tools/${t.name}` })),
});

const toolUrl = (name: string): string => pageUrl(`tools/${name}.md`);

function toolPages(since: Release): Group['items'] {
  writeToolPages(since, BUILT_IN_PACKS);
  const table = (pack: Pack) => [
    `## ${pack.title}`,
    '',
    `Pack \`${pack.id}\`, ${pack.byDefault ? 'on by default' : 'off until it is named'}.`,
    '',
    ...packTable(pack, toolUrl),
  ];
  write(
    'tools/index.md',
    { title: 'Tools' },
    [
      `The built-in tools, by pack. This list is made from \`main\`: a tool newer than release ${VERSION} says so on its page.`,
      '',
      `A connection switches packs on with \`SAB_PACKS\` (see`,
      `[Configuration](${pageUrl('reference/configuration.md')}#packs)), and a tool is listed only if the store has what it`,
      `needs. [Extensions](${pageUrl('extensions/index.md')}) add more.`,
      '',
      ...BUILT_IN_PACKS.flatMap(table),
    ].join('\n'),
  );
  return [
    { label: 'All tools', link: '/tools' },
    ...BUILT_IN_PACKS.map((pack) => toolGroup(pack, pack.title)),
  ];
}

/** The extensions that come with the package, read as the server reads them. */
async function bundledExtensions(): Promise<Pack[]> {
  const packs: Pack[] = [];
  for (const id of readdirSync(join(REPO, 'extensions')).sort()) {
    const { extension, errors } = await parseExtension(read(`extensions/${id}/extension.yaml`));
    if (extension === undefined) throw new Error(`extensions/${id}: ${errors.join('; ')}`);
    packs.push(extensionPack(extension));
  }
  return packs;
}

/** The section of both kinds of extension: an overview of our own, and the tools of the bundled ones. */
async function extensionPages(since: Release): Promise<Group['items']> {
  const packs = await bundledExtensions();
  writeToolPages(since, packs);
  const at = (page: string) => pageUrl(`${page}.md`);
  write(
    'extensions/index.md',
    { title: 'Extensions' },
    [
      'An extension adds tools for a module of your store. Extensions are off until a connection names them. There are',
      'two kinds.',
      '',
      '| Kind | What it is | Read |',
      '|---|---|---|',
      `| YAML extension | A file of data: which endpoint a tool asks and what it shows. Nothing in it is executed. | [Guide](${at('guide/extensions')}), [manifest reference](${at('reference/extensions')}) |`,
      `| Code extension | A TypeScript module, for what takes several calls or some logic. Its code runs with all the rights of the server. | [Guide](${at('guide/code-extensions')}), [reference](${at('reference/code-extensions')}) |`,
      '',
      '## Bundled extensions',
      '',
      `The YAML extensions in \`extensions/\` on \`main\`, which the package carries. A tool newer than release ${VERSION} says so`,
      'on its page.',
      '',
      ...packs.flatMap((pack) => [
        `### ${pack.id}`,
        '',
        `${escapeMarkdown(pack.extension?.title ?? pack.title)}. Version ${pack.extension?.version}.`,
        '',
        ...packTable(pack, toolUrl),
      ]),
      '## An example of a code extension',
      '',
      `[examples/out-of-stock](${GITHUB}/tree/main/examples/out-of-stock) is reference code. It is not part of the package.`,
    ].join('\n'),
  );
  return [{ label: 'Overview', link: '/extensions' }, ...packs.map((p) => toolGroup(p, `Tools of ${p.id}`))];
}

/** Runs the built CLI with an empty configuration and a home of its own, so nothing of this computer gets in. */
function cliHelp(args: readonly string[], home: string): string {
  const bin = join(REPO, 'apps', 'cli', 'dist', 'index.mjs');
  const run = spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: home },
    timeout: 30_000,
  });
  // A usage text printed for wrong arguments goes to stderr, after a line that says what was wrong.
  const text = run.stdout.trim() || run.stderr.slice(Math.max(0, run.stderr.indexOf('Usage:'))).trim();
  if (!text.includes('storeadmin-bridge'))
    throw new Error(`no help from "storeadmin-bridge ${args.join(' ')}": ${run.stderr}`);
  return text;
}

function commandPages(since: Release): Group['items'] {
  const notices: Notice[] = since.commandLineChanged
    ? [
        {
          type: 'note',
          title: `May differ from ${VERSION}`,
          text: `The code of the command line changed after release ${VERSION}. This help is printed by the newer build.`,
        },
      ]
    : [];
  const home = mkdtempSync(join(tmpdir(), 'sab-site-'));
  try {
    const help = cliHelp(['help'], home);
    const commands = parseCommands(help);
    // `wrap`: the help is wider than a page, and a line cut off reads as missing.
    const fence = (text: string) => ['```text wrap', text, '```', ''];
    for (const { name, usage } of commands) {
      const detail = DETAILED_HELP[name];
      const guides = (GUIDES[name] ?? []).map(
        (source) =>
          `- [${escapeMarkdown(titleOf(read(source), source))}](${pageUrl(source.slice('docs/'.length))})`,
      );
      write(
        `cli/${name}.md`,
        { title: `storeadmin-bridge ${name}`, notices },
        [
          ...fence(usage),
          ...(detail === undefined ? [] : ['## Help', '', ...fence(cliHelp(detail, home))]),
          ...(guides.length === 0 ? [] : ['## See also', '', ...guides]),
        ].join('\n'),
      );
    }
    write(
      'cli/index.md',
      { title: 'Command line', notices },
      [
        'What `storeadmin-bridge help` prints, built from `main`.',
        '',
        ...commands.map((c) => `- [storeadmin-bridge ${c.name}](${pageUrl(`cli/${c.name}.md`)})`),
        '',
        ...fence(help),
      ].join('\n'),
    );
    return [
      { label: 'All commands', link: '/cli' },
      ...commands.map((c) => ({ label: c.name, link: `/cli/${c.name}` })),
    ];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export async function stage(): Promise<Manifest> {
  rmSync(STAGE, { recursive: true, force: true });
  const since = release(REPO, VERSION);
  // A file deleted and not committed is still listed by git.
  const docs = selectDocs(repoFiles().filter((f) => f.startsWith('docs/') && kind(f) === 'file'));
  const pageOf = new Map(docs.map((d) => [d.source, d.page]));
  for (const folder of Object.keys(FOLDERS))
    if (folder !== '') pageOf.set(`docs/${folder}`, `${folder}/index.md`);
  const pages = docPages(docs, pageOf, since);
  const manifest: Manifest = {
    version: VERSION,
    releaseRef: since.ref,
    sidebar: sidebar([...pages, ...sectionIndexes(pages)], {
      Tools: toolPages(since),
      Extensions: await extensionPages(since),
      'Command line': commandPages(since),
    }),
  };
  mkdirSync(dirname(NAV), { recursive: true });
  writeFileSync(NAV, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The CLI the command pages describe, built now so they are never of an older one. */
export function buildCli(): void {
  execFileSync('pnpm', ['--filter', 'storeadmin-bridge', 'run', 'build'], { cwd: REPO, stdio: 'inherit' });
}
