// SPDX-License-Identifier: Apache-2.0
// The way to Adobe and back for a person's own store login (ADR-0022). Both are links, not forms: the policy of the
// panel lets no form lead to another site, so the start asks the browser where the click came from, as a sign-in does.
import { ADOBE_STATE_TTL_MS, hashToken, openAdobeState, sealAdobeState } from '@storeadmin-bridge/auth';
import { imsAuthorizeUrl } from '@storeadmin-bridge/core';
import { ADOBE_CALLBACK } from '../admin/adobe-id.ts';
import { ApiError } from '../admin/errors.ts';
import { SignInAgain } from '../admin/frame.ts';
import type { Problem, Screens, View } from './frame.ts';
import { base64Url, clearCookie, html, ownNavigation, redirect, setCookie } from './http.ts';
import { done } from './screens/common.ts';

const MAX_CODE = 2_048;
const cookieName = (secure: boolean): string => (secure ? '__Host-sab_adobe' : 'sab_adobe');
const loginPath = (slug: string): string => `/account/workspaces/${encodeURIComponent(slug)}/login`;

export function adobeScreens(
  on: Screens,
  /** The login page of a workspace again, with what went wrong. */
  again: (view: View, slug: string, problem: Problem) => Promise<string>,
): void {
  on.page('/account/workspaces/:slug/adobe', async (view) => {
    const slug = view.param('slug');
    // Another site cannot send a person to Adobe, nor use up their tries.
    if (!ownNavigation(view.request.headers.get('sec-fetch-site'))) return redirect(loginPath(slug));
    const { deps, secure, origin } = view.kit;
    try {
      const { id } = await view.run<{ id: string }>('GET', '/own/workspaces/:slug', { params: { slug } });
      const { workspaceId, clientId, app } = await view.run<{
        workspaceId: string;
        clientId: string;
        app: string;
      }>('GET', '/own/workspaces/:id/adobe', { params: { id } });
      const state = base64Url(deps.random.bytes(32));
      const held = { state, userId: view.userId, sessionId: view.sessionId, workspaceId, slug, app };
      const sealed = await sealAdobeState(deps.keyring, held, deps.clock.now());
      return redirect(imsAuthorizeUrl(clientId, `${origin}${ADOBE_CALLBACK}`, state), [
        setCookie(cookieName(secure), sealed, secure, ADOBE_STATE_TTL_MS / 1000),
      ]);
    } catch (e) {
      // After the new sign-in the page with the button, because a chain of redirects has no click of its own.
      if (e instanceof SignInAgain)
        return redirect(`/auth/reauth?${new URLSearchParams({ return: loginPath(slug) })}`);
      return failed(view, slug, e);
    }
  });

  on.page(ADOBE_CALLBACK, async (view) => {
    const { deps, secure } = view.kit;
    const name = cookieName(secure);
    const held = await openAdobeState(
      deps.keyring,
      view.cookie(name),
      { state: view.query.get('state'), userId: view.userId, sessionId: view.sessionId },
      deps.clock.now(),
    );
    // Once, also when a browser keeps the cookie or sends the same address twice at the same time.
    const first =
      held !== undefined &&
      (
        await deps.storage.limits.hit(
          `ad:${await hashToken(held.state)}`,
          1,
          ADOBE_STATE_TTL_MS,
          deps.clock.now(),
        )
      ).allowed;
    const refuse = () => view.kit.refuse({ user: { id: view.userId } }, 'adobe.refused', ADOBE_CALLBACK);
    // The cookie stays: it may belong to a sign-in that goes on in another tab.
    if (held === undefined || !first) {
      await refuse();
      return view.kit.problem(
        400,
        'Not signed in',
        'This way back from Adobe does not belong to a sign-in you began here, or it took too long. Open your store login and start again.',
        view.viewer,
      );
    }
    const { slug, workspaceId: id, app } = held;
    const clear = clearCookie(name, secure);
    const code = view.query.get('code');
    let res: Response;
    // Adobe says why in the address, in words of its own: they are not shown.
    if (view.query.has('error') || !code || code.length > MAX_CODE) {
      await refuse();
      res = done(loginPath(slug), 'adobe_refused');
    } else
      try {
        await view.run('PUT', '/own/workspaces/:id/adobe', { params: { id }, body: { code, app } });
        res = done(loginPath(slug), 'login_saved');
      } catch (e) {
        res = await failed(view, slug, e);
      }
    res.headers.append('set-cookie', clear);
    return res;
  });

  async function failed(view: View, slug: string, e: unknown): Promise<Response> {
    if (!(e instanceof ApiError) || e.status === 401 || e.status === 404 || e.status >= 500) throw e;
    const { status, code, message, options } = e;
    const problem = { status, code, message, ...(options.hint === undefined ? {} : { hint: options.hint }) };
    return html(await again(view, slug, problem), status);
  }
}
