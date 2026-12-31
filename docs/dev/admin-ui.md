# Admin UI (`packages/admin-ui`)

The panel is server-rendered Hono JSX with no client framework (ADR-0019). The package only renders: each page is a
function from its props to an HTML document. No storage, no `fetch`, no sessions. Routes, sessions, CSRF checks and forms
are in `packages/http-app/src/panel/`. Web runtime; depends on `hono` and on core (for the rule on hidden characters).

## Rules

1. **Escape everything.** Never `raw()`, the `html` helper or `dangerouslySetInnerHTML`. Every `href` and `action` built
   from data goes through `localHref` or starts with a fixed path with encoded parts. One link leaves the server: the way back to
   a verified app, through `appReturnHref` (ADR-0020).
2. **Hidden characters are written out** by `renderPage`, for every page, by the rule of core's `forTerminal`. A
   textarea is left as it is, so the only textarea that holds data is the hidden one that sends a manifest back.
3. **Nothing inline.** `PANEL_CSP` allows same-origin script and style only: no `<style>`, `style=` or `on*=`.
4. **Works without JavaScript.** `assets/panel.js` only adds copy buttons and a confirm prompt.
5. **Keyset paging only** (`nextHref`): no offsets, page numbers or totals.
6. **A CSRF field in every POST form** (`Form` or `DangerForm`); a GET changes nothing.
7. **Dangerous actions** use `DangerForm`, a required box. The handler refuses a POST without `confirm=yes`.
8. **One-time secrets** are rendered by the POST's own answer, never redirected to, never in a URL or a flash.
9. **Flash across redirects**: answer `303` with `flashLocation(path, code)`; only the sentences of `FLASH_MESSAGES`
   are shown. A refusal of the admin API goes in the `problem` prop.
10. **A manifest is hostile text**: shown written out and wrapped, never as a link.

## Forms and the admin API

Field names are those of the request bodies in `packages/http-app/src/admin/schemas.ts`; lists are repeated fields. The
handler turns a form into a body:

- Drop `_csrf` and `confirm`. A checkbox sends `true`; absent means `false`. An absent list means `[]`.
- Empty `storeView` is absent on create and `null` on change; empty `expiresInDays` and `workspaceId` are absent; empty
  `expect` is `null`. `expiresInDays` is a number, `disabled` a boolean.
- Grants: with `storeLimit=edit`, build `storeLimit` from the non-empty `websites` and `storeViews` (both empty: `null`,
  or absent on create). Without it, send no `storeLimit`.
- `authKind` `login` (own store login) takes `username`, `password` and an optional `code` (empty: absent).
- `digest` of the install form is compared with the text sent; `ExtensionInstall` takes only `manifest`.
- The audit filter `since` is a date; the query takes milliseconds.

## Headers and assets

Serve pages with `panelHeaders()`. The referrer policy is `same-origin`: with `no-referrer` browsers send
`Origin: null` on form posts and the Origin check would refuse every form. Mount `/assets/*` with
`assetResponse(pathname)`; `undefined` is a 404.

After a change to `packages/admin-ui/assets/`, run `pnpm ui:assets`. `pnpm lint` and a scripts test fail when
`src/assets.generated.ts` is stale.

## Adding a screen

1. A function in `src/screens/` that takes its exported props and returns `renderPage(<Layout …>)`, named `…Page`.
2. Its link in `NAV_ITEMS`, when it has one.
3. Export it from `src/index.ts`, and add its props with hostile strings to `test/fixtures.ts`; a test fails without.
