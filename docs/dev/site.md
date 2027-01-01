# Documentation site

`site/` builds the static site published at <https://mhidalgo-lab.github.io/storeadmin-bridge/>. It is a private
workspace package: not part of `pnpm build`, the npm package or the Docker image (`.dockerignore`).

## Publishing

`.github/workflows/site.yml` builds and checks on every pull request, and publishes from `main` only.

Once, before the first merge, a maintainer enables Pages: **Settings > Pages > Source: GitHub Actions**. Until then the
`deploy` job fails on `main` (the build and its checks still pass); the error of `actions/deploy-pages` does not
say it plainly. The `github-pages` environment is made by GitHub.

## Commands

```sh
pnpm site:build     # builds the CLI, writes the content, builds into site/dist
pnpm site:check     # links, anchors, accessibility, requests and weight (needs Chromium: pnpm exec playwright install chromium)
pnpm --filter @storeadmin-bridge/site run preview          # serves site/dist at http://127.0.0.1:4173/storeadmin-bridge/
pnpm --filter @storeadmin-bridge/site run links:external   # reports external links that do not answer; never fails
pnpm vitest run --project site                             # the generator's own tests
```

## Where the pages come from

| Pages | Source |
|---|---|
| Guides, reference, threat model, decisions, research, roadmap | The files in `docs/`. They stay written for GitHub; the text is not copied into `site/`. |
| One per tool | The built-in packs and the extensions in `extensions/`, as the server reads them (`site/src/tools.ts`). |
| Extensions overview | Written by `site/src/content.ts`: the two kinds, where to read, and the bundled ones. |
| One per command | What the built CLI prints for `help` and for each command's own help. |
| Landing page | `site/astro/pages/index.astro`. |

`site/src/content.ts` writes them into `site/astro/content/docs` (gitignored), and the sidebar into
`site/.build/nav.json`.

- The sidebar is grouped by what the reader wants to do (`site/src/nav.ts`). A page listed there has its group and a
  short label; any other goes to the group of its folder, with its title. A group without pages is not shown.
- A new `.md` file in `docs/guide`, `docs/reference`, `docs/security`, `docs/adr` or `docs/` itself appears by itself.
  Files of other kinds (`.txt`, `.json`) are not pages; a link to one goes to GitHub. A new folder stops the build
  until it is added to `FOLDERS` in `site/src/nav.ts`.
- `docs/tasks`, `docs/pending-decisions`, `docs/dev` and `docs/LESSONS-LEARNED.md` are left out.
- A relative link to a page stays a link to the page. A link to anything else in the repository becomes a GitHub link.
  A link to a file that is not there fails the build.
- Headings get the anchors GitHub gives them, the title included, so one anchor works in both places.
- A document or a tool description is data. Raw HTML and directives (`:::note`, `::name`, `:name`) are shown as
  written (`site/src/render.ts`), braces and `import` lines are only text (no page is MDX), and code blocks are shown as
  written, a `diff` block with its `+` and `-`. HTML comments are removed, except inside code.
- A link or image is followed only if it is `http`, `https`, `mailto` or relative. Any other scheme (`javascript:`,
  `data:`) is shown as text.
- An image must be a png, jpg, gif, webp or avif file. Anything else stops the build: a `.md` file would become a page
  with front matter of its own, and an SVG can run script when opened by itself.
- Front matter is written by the generator only. A page of `docs/` may not start with `---`: the build refuses it.

## Addresses

Pages end in `.html` (`build.format: 'file'`); GitHub Pages also answers without the ending. The build copies each
section's index to `<section>/index.html`, so `guide/`, `tools/` and the other section addresses work.

## Versions

The site is built from `main` and documents the version in `packages/core/src/version.ts`. The release is the tag
`v<version>`; where that tag is not there, the commit that set the version stands in. The build needs the whole git
history (`fetch-depth: 0`) and fails on a shallow clone. A page says that it may be newer than the release:

| Pages | When |
|---|---|
| Pages of `docs/` | The file differs from the release. |
| Tool pages | The release does not name the tool, or `packages/core/src/tools` (or its extension) differs. |
| Command pages | `apps/cli/src` or `packages/*/src` differ (all command pages at once: the release's help is not rebuilt). |

A tool page so marked may not differ at all: the mark is for the whole folder of tools. The landing page and the
generated indexes are not marked. Every page carries a banner: the site is built from `main`, with a link to `docs/`
at the release.

Only the current major is built. Keeping an older major readable after a new one is not set up.

## Checks

- **Links** (fail): every internal link, asset and anchor of the built pages, and every GitHub link into this
  repository, with its heading or line anchor. External links are only reported, on `main`, because they are flaky.
- **Loaded from elsewhere** (fail): an image, script, stylesheet or other resource from another origin, on any page.
- **Accessibility** (fail): axe, WCAG 2.0 to 2.2 A and AA, on one page of each kind and on the open search, light and
  dark, desktop and phone. No rule is switched off. An automated scan does not prove conformance.
- **Privacy and policy** (fail): no request to another origin, no console error or warning, no policy violation.
- **Budget** (fail): per page, at most 500 kB without images, 800 kB of images and 16 requests other than for images
  (`site/src/browser.ts`). The largest measured on 2027-01-01: 323 kB and 15 requests; no sampled page had an image.
  Sizes and counts, not timings, so the result is the same on every machine.

## Security

GitHub Pages sends no headers of ours, so `site/src/csp.ts` puts a `Content-Security-Policy` meta element in every
page: nothing from another origin, and inline scripts only by hash. A meta policy cannot forbid framing
(`frame-ancestors`).

- `script-src` has `'wasm-unsafe-eval'`: the search (Pagefind) is WebAssembly. It allows compiling WebAssembly.
  `'unsafe-eval'` and `'unsafe-inline'` are not allowed for scripts.
- Styles allow `'unsafe-inline'` because the code highlighter and the theme write style attributes.
- The build accepts only Starlight's five inline scripts (theme, theme menu, search shortcut, two for the sidebar), by
  the hashes in `site/src/csp.ts`. Any other inline script fails it. The build and the link check read pages with an
  HTML parser (`parse5`), so a script quoted in an attribute or in code is only text. A new Starlight may change the
  hashes: read the scripts, then update them.
- Starlight writes the title element as HTML, so `site/astro/components/Head.astro` replaces it: a heading with
  `</title>` in it stays text.
- Astro's telemetry is switched off by the build (`ASTRO_TELEMETRY_DISABLED`).
- The build imports `packages/core` and runs the built CLI (help only, with an empty environment and a home of its own).

On `main` the Pages artifact is uploaded right after the build, before the cached browser runs. `deploy` needs the
whole job, so nothing is published if a check fails. Only `deploy` has `pages: write` and `id-token: write`.

## Generator

Astro with Starlight, its stock theme: system fonts, search by Pagefind, built as static files. All versions are exact
pins in `site/package.json`. Images are copied as they are (`passthroughImageService`).

`pnpm-workspace.yaml` has four overrides for this tree:

| Override | Why |
|---|---|
| `@astrojs/mdx` 8.1.6 | Starlight 0.43 asks for `@astrojs/markdown-satteri` 0.4; later `mdx` asks for 0.5 and the install fails. |
| `svgo>css-select` 7.0.0, `svgo>css-what` 8.1.0 | Astro's `svgo` asks for majors with advisories (high) and no patch there. |
| `astro>sharp` removed | An optional image library that is not used; what it loads is LGPL, which the dependency review refuses. |

Drop each when the release that makes it unnecessary is out.

What of the theme is changed; the rest is stock:

- The search button is named as it reads (`site/src/theme-fixes.ts`, after the build): axe reported its name.
- Tables can be focused, to scroll them with the keyboard on a narrow screen. A table whose first header is `Argument`,
  or with two columns, is stacked below 50rem instead, with the table roles written out.
- Code blocks have no line markers (`textMarkers: false`), which would cut the `+` and `-` off a `diff` block.

## Known gaps

- `pnpm typecheck` does not check the `.astro` files; the build does not type-check either. The tool for it,
  `@astrojs/check`, did not accept TypeScript 7 when the sibling project looked (2026-12); not checked again here.
- The build warns of deprecated options inside Astro, and of no sitemap (no `site` address is set, so pages have no
  canonical link).
- On a phone a table of three or more columns, other than one of arguments, scrolls sideways.
- Not checked with a screen reader, nor in Firefox or Safari.
