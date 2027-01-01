// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  githubSlug,
  type LinkContext,
  mapLinks,
  siteLink,
  splitTitle,
  stripComments,
} from '../src/markdown.ts';
import { type Group, selectDocs, sidebar } from '../src/nav.ts';

const files = new Set([
  'docs/guide/a.md',
  'docs/guide/b.md',
  'docs/dev/testing.md',
  'packages/core/src/a.ts',
]);
const context: LinkContext = {
  source: 'docs/guide/a.md',
  page: 'guide/a.md',
  pageOf: new Map([['docs/guide/b.md', 'guide/b.md']]),
  kind: (path) => (files.has(path) ? 'file' : undefined),
  github: 'https://github.test/r',
};

describe('links of a page', () => {
  it('points at the page when the target is one, else at GitHub, and refuses a missing target', () => {
    expect(siteLink('b.md#x', context)).toBe('/storeadmin-bridge/guide/b.html#x');
    expect(siteLink('../dev/testing.md', context)).toBe(
      'https://github.test/r/blob/main/docs/dev/testing.md',
    );
    expect(siteLink('../../packages/core/src/a.ts', context)).toBe(
      'https://github.test/r/blob/main/packages/core/src/a.ts',
    );
    expect(siteLink('https://example.com/a', context)).toBe('https://example.com/a');
    expect(() => siteLink('nope.md', context)).toThrow('points at nothing');
    expect(() => siteLink('../../../outside.md', context)).toThrow('points at nothing');
  });

  it('leaves code alone', () => {
    const markdown = 'see [b](b.md) and `[no](x.md)` and [`code`](c.md)\n```\n[no](y.md) <!-- kept -->\n```';
    expect(mapLinks(markdown, () => 'T')).toBe(
      'see [b](T) and `[no](x.md)` and [`code`](T)\n```\n[no](y.md) <!-- kept -->\n```',
    );
    expect(stripComments(`a <!-- b --> c\n<!--\nd\n-->\n${markdown}`)).toContain('<!-- kept -->');
    expect(stripComments('a <!-- b --> c\n<!--\nd\n--> e')).toBe('a  c\n\n\n e');
  });

  it('leaves every kind of code alone: indented, fenced in a quote or a list, and spans over lines', () => {
    for (const code of [
      'text\n\n    [a](x.md) <!-- kept -->\n',
      '> ```md\n> [a](x.md) <!-- kept -->\n> ```',
      '- item\n\n  ~~~\n  [a](x.md)\n  ~~~',
      '- item\n\n      [a](x.md)',
      'a span `over\n[a](x.md)\nlines` end',
      '| a |\n|-|\n| `[a](x.md)` |',
    ]) {
      expect(mapLinks(code, () => 'T')).toBe(code);
      expect(stripComments(code)).toBe(code);
    }
    expect(mapLinks('> [a](x.md)\n\n- item\n\n    [b](y.md)', () => 'T')).toBe(
      '> [a](T)\n\n- item\n\n    [b](T)',
    );
  });

  it('takes the title out of the text, and only the title', () => {
    expect(splitTitle('\n# A `b`\n\ntext\n```\n# c\n```', 'x')).toEqual({
      title: 'A b',
      body: 'text\n```\n# c\n```',
    });
  });

  it('gives a heading the anchor GitHub gives it', () => {
    expect(githubSlug('11. TLS and reverse proxy')).toBe('11-tls-and-reverse-proxy');
    expect(githubSlug('Writes (experimental)')).toBe('writes-experimental');
    expect(githubSlug('SAB_URL / a  b')).toBe('sab_url--a--b');
  });
});

describe('navigation', () => {
  it('takes new files of a known folder, leaves the internal ones out and stops at an unknown folder', () => {
    const pages = selectDocs([
      'docs/reference/support.md',
      'docs/reference/contract.txt',
      'docs/security/review.md',
      'docs/THREAT-MODEL.md',
      'docs/adr/README.md',
      'docs/tasks/README.md',
      'docs/pending-decisions/phase-9.md',
      'docs/LESSONS-LEARNED.md',
      'docs/dev/site.md',
    ]);
    expect(pages.map((p) => [p.folder, p.page]).sort()).toEqual([
      ['adr', 'adr/index.md'],
      ['reference', 'reference/support.md'],
      ['security', 'THREAT-MODEL.md'],
      ['security', 'security/review.md'],
    ]);
    expect(() => selectDocs(['docs/runbooks/a.md'])).toThrow("is not part of the site's navigation");
  });
});

describe('sidebar', () => {
  const page = (path: string, folder: string, title = path) => ({ page: `${path}.md`, folder, title });
  const built = sidebar(
    [
      page('adr/0030-new', 'adr', 'ADR-0030: Something new (Phase 11)'),
      page('adr/index', 'adr', 'Decisions'),
      page('guide/a-new-guide', 'guide', 'A new guide'),
      page('guide/getting-started', 'guide', 'Getting started'),
      page('guide/extensions', 'guide', 'Writing an extension'),
      page('guide/index', 'guide', 'Guides'),
      page('NEW', '', 'New'),
    ],
    {
      Tools: [{ label: 'All tools', link: '/tools' }],
      Extensions: [
        { label: 'Overview', link: '/extensions' },
        { label: 'Tools of x', collapsed: true, items: [] },
      ],
    },
  );
  const group = (label: string) => built.find((g) => g.label === label) as Group;
  const items = (label: string) => group(label).items.map((i) => i.label);

  it('places a page it knows, and takes a new one into the group of its folder by itself', () => {
    expect(items('Get started')).toEqual(['Quick start', 'A new guide']);
    expect(items('Design')).toEqual(['New']);
    expect(items('Decisions')).toEqual(['All decisions', '0030 Something new']);
    expect(items('Tools')).toEqual(['All tools']);
  });

  it('keeps extensions in one place: the overview, the guides, then their tools', () => {
    expect(items('Extensions')).toEqual(['Overview', 'Write a YAML extension', 'Tools of x']);
  });

  it('closes the long lists only, and leaves out a group without pages', () => {
    expect(built.filter((g) => g.collapsed).map((g) => g.label)).toEqual(['Decisions']);
    expect(built.map((g) => g.label)).not.toContain('Security records');
  });
});
