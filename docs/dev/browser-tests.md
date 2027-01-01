# Browser tests (`e2e/`)

The panel in a real Chromium, with JavaScript on and off.

```sh
pnpm exec playwright install chromium   # once
pnpm build && pnpm e2e                  # about 40 seconds
pnpm e2e -g 'audit'                     # other arguments go to playwright test
pnpm e2e --serve                        # only a server with its fakes, until Ctrl-C
E2E_SHOTS=/some/folder pnpm e2e         # also pictures of the main pages, at 360 and 1200 px, light and dark
```

The suite tests what was built: run `pnpm build` after a change.

`stack.ts` starts, for each project, the built `serve` on loopback with a temporary database and a new master key, the
fake identity provider of the unit tests, the invented shop and one code extension from `examples/`. Home and data folders point at the temporary folder. It
removes only what it made, also when a test fails or it is interrupted.

| File | What |
|---|---|
| `panel.spec.ts` | One story: sign-in, the owner's setup, the member's token, store login and MCP calls, refusals. |
| `views.spec.ts` | Every page reached by links. A new page must be added to its lists. |
| `fake-app-server.ts` | The app of the consent story: its document and its return address. |
| `layout.ts` | `checkPage`: 360 px, labels, headings, nothing inline, contrast, visible focus, confirm boxes. |

The specs of one project share a server and run in order, so `-g` needs the tests that make its data. Every browser is
watched for console errors, CSP violations and requests to another host. A test that means to be refused says so with
`expectRefusal(status)`.

A traced failure: `pnpm exec playwright show-trace node_modules/.cache/e2e-results/<project>/<test>/trace.zip`.
