// SPDX-License-Identifier: Apache-2.0
// Which files of docs/ are pages, and where the sidebar puts them: groups by what the reader wants to do. A new file
// in a known folder appears by itself; a new folder stops the build until someone decides what it is.

export interface Link {
  readonly label: string;
  readonly link: string;
}
export interface Group {
  readonly label: string;
  readonly collapsed: boolean;
  readonly items: (Link | Group)[];
}

/** A folder of docs/ (`''` is docs/ itself): the title of its index and the sidebar group of its new files. */
export const FOLDERS: Readonly<Record<string, { readonly title: string; readonly group: string }>> = {
  guide: { title: 'Guides', group: 'Get started' },
  reference: { title: 'Reference', group: 'Reference' },
  security: { title: 'Security records', group: 'Security records' },
  adr: { title: 'Decisions', group: 'Decisions' },
  '': { title: 'Design', group: 'Design' },
};

export const GROUPS = [
  'Get started',
  'Run a server',
  'Access and security',
  'Tools',
  'Extensions',
  'Command line',
  'Reference',
  'Security records',
  'Design',
  'Decisions',
] as const;
/** Long lists, closed until a page of theirs is read. */
const COLLAPSED = new Set<string>(['Security records', 'Decisions']);

/**
 * Pages with a place or a short label of their own, in the order shown. Everything else goes to the group of its
 * folder, after these, by file name and with its title.
 */
const PLACED: Readonly<Record<string, readonly [group: string | undefined, label: string]>> = {
  'guide/getting-started': ['Get started', 'Quick start'],
  'reference/clients': ['Get started', 'Clients'],
  'reference/configuration': ['Get started', 'Configuration'],
  'guide/writes': ['Get started', 'Changes with approval'],
  'guide/cloud-service': ['Get started', 'Cloud Service (experimental)'],
  'guide/self-hosting': ['Run a server', 'Self-hosting'],
  'guide/cloudflare': ['Run a server', 'Cloudflare'],
  'guide/moving-a-server': ['Run a server', 'Moving a server'],
  'guide/observability': ['Run a server', 'Observability'],
  'guide/admin-panel': ['Access and security', 'Admin panel'],
  'guide/connect-apps': ['Access and security', 'Apps with OAuth'],
  'THREAT-MODEL': ['Access and security', 'Threat model'],
  'guide/extensions': ['Extensions', 'Write a YAML extension'],
  'reference/extensions': ['Extensions', 'Manifest reference'],
  'guide/code-extensions': ['Extensions', 'Write a code extension'],
  'reference/code-extensions': ['Extensions', 'Code extension reference'],
  'reference/support': ['Reference', 'Support'],
  'reference/performance': ['Reference', 'Performance'],
  RESEARCH: [undefined, 'Research'],
  ROADMAP: [undefined, 'Roadmap'],
  'adr/index': [undefined, 'All decisions'],
};

/** Not part of the site. Links to these go to GitHub. */
const LEFT_OUT = ['docs/dev/', 'docs/tasks/', 'docs/pending-decisions/', 'docs/LESSONS-LEARNED.md'];
/** Top-level files of docs/ that belong to another folder than docs/ itself. */
const MOVED: Readonly<Record<string, string>> = { 'docs/THREAT-MODEL.md': 'security' };

export interface Doc {
  readonly source: string;
  readonly page: string;
  readonly folder: string;
}

/** `files` are repository paths under docs/. */
export function selectDocs(files: readonly string[]): Doc[] {
  const docs: Doc[] = [];
  for (const source of files) {
    if (!source.endsWith('.md')) continue;
    if (LEFT_OUT.some((l) => source === l || (l.endsWith('/') && source.startsWith(l)))) continue;
    const path = source.slice('docs/'.length);
    const folder = MOVED[source] ?? (path.includes('/') ? path.slice(0, path.indexOf('/')) : '');
    if (!(folder in FOLDERS))
      throw new Error(
        `${source}: docs/${folder}/ is not part of the site's navigation. Add it to FOLDERS or LEFT_OUT in site/src/nav.ts.`,
      );
    docs.push({ source, folder, page: path.replace(/(^|\/)README\.md$/, '$1index.md') });
  }
  return docs.sort((a, b) => (a.source < b.source ? -1 : 1));
}

/** The label of a page without one of its own. A decision record is found by its number. */
const shortTitle = (title: string): string =>
  title.replace(/^ADR-(\d+)[:.]?\s*/, '$1 ').replace(/\s*\(Phase \d+[^)]*\)$/, '');

const order = Object.keys(PLACED);
const rank = (key: string): number => {
  const at = order.indexOf(key);
  return at === -1 ? order.length : at;
};

/**
 * The sidebar. `pages` are the pages of docs/ and the generated indexes, with their titles; `generated` are the items
 * that do not come from docs/: the first heads its group, the others follow the pages of docs/. A group without items
 * is left out.
 */
export function sidebar(
  pages: readonly { readonly page: string; readonly folder: string; readonly title: string }[],
  generated: Readonly<Record<string, Group['items']>>,
): Group[] {
  const groups = new Map<string, { key: string; item: Link }[]>(GROUPS.map((g) => [g, []]));
  for (const { page, folder, title } of pages) {
    const key = page.replace(/\.md$/, '');
    const placed = PLACED[key];
    const group = placed?.[0] ?? (FOLDERS[folder] as { group: string }).group;
    // Its other indexes are only for the addresses of the sections.
    if (key.endsWith('/index') && placed === undefined && key !== 'security/index') continue;
    const link = `/${key.replace(/\/index$/, '')}`;
    const label = placed?.[1] ?? (key === 'security/index' ? 'All security records' : shortTitle(title));
    groups.get(group)?.push({ key, item: { label, link } });
  }
  const heads = (key: string): number => Number(key === 'adr/index' || key === 'security/index');
  return GROUPS.flatMap((label) => {
    const [head, ...tail] = generated[label] ?? [];
    const docs = (groups.get(label) as { key: string; item: Link }[])
      // An index heads its list.
      .sort((a, b) => heads(b.key) - heads(a.key) || rank(a.key) - rank(b.key) || (a.key < b.key ? -1 : 1))
      .map((e) => e.item);
    const items = [...(head === undefined ? [] : [head]), ...docs, ...tail];
    return items.length === 0 ? [] : [{ label, collapsed: COLLAPSED.has(label), items }];
  });
}
