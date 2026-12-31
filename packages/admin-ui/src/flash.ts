// SPDX-License-Identifier: Apache-2.0
// Messages across Post/Redirect/Get without storage. The redirect carries a short code (`?flash=saved`) and the next
// GET shows the fixed sentence of it. Free text never travels: an unknown code shows nothing.
import { localHref } from './href.ts';

export type FlashKind = 'success' | 'info' | 'error';

export interface FlashMessage {
  readonly kind: FlashKind;
  readonly text: string;
}

export const FLASH_PARAM = 'flash';

export const FLASH_MESSAGES = {
  saved: { kind: 'success', text: 'Saved.' },
  created: { kind: 'success', text: 'Created.' },
  deleted: { kind: 'success', text: 'Deleted.' },
  revoked: { kind: 'success', text: 'Revoked. It stopped working at once.' },
  disabled: { kind: 'success', text: 'Disabled.' },
  enabled: { kind: 'success', text: 'Enabled.' },
  erased: {
    kind: 'success',
    text: 'Erased. The name and email were replaced; tokens, grants, sessions, store logins and sign-in were removed.',
  },
  unbound: {
    kind: 'success',
    text: 'Sign-in identity removed and sessions ended. Their next sign-in binds again by email.',
  },
  session_ended: { kind: 'success', text: 'That session was signed out.' },
  installed: { kind: 'success', text: 'Installed. It is on in no workspace yet.' },
  tested: { kind: 'info', text: 'Tried against the store. The result is shown below.' },
  login_saved: { kind: 'success', text: 'Your store login was saved.' },
  adobe_refused: { kind: 'error', text: 'You were not signed in at Adobe. Nothing was changed.' },
  login_deleted: { kind: 'success', text: 'The store login was deleted.' },
  app_disabled: { kind: 'success', text: 'The app was disabled. Its approvals ended at once.' },
  app_enabled: { kind: 'success', text: 'The app was enabled. People can approve it again.' },
  app_settings_saved: { kind: 'success', text: 'The app settings were saved.' },
  change_approved: {
    kind: 'success',
    text: 'Approved. Go back to the assistant and tell it: it sends the change within the time shown.',
  },
  change_declined: { kind: 'success', text: 'Declined. Nothing was sent.' },
} as const satisfies Readonly<Record<string, FlashMessage>>;

export type FlashCode = keyof typeof FLASH_MESSAGES;

/** The `Location` of the redirect after a POST. Throws for anything that is not a local path. */
export function flashLocation(path: string, code: FlashCode): string {
  const local = localHref(path);
  const q = local.indexOf('?');
  const base = q === -1 ? local : local.slice(0, q);
  const params = new URLSearchParams(q === -1 ? '' : local.slice(q + 1));
  params.set(FLASH_PARAM, code);
  return `${base}?${params.toString()}`;
}

export function flashFromQuery(value: string | null | undefined): FlashMessage | null {
  if (value === null || value === undefined || !Object.hasOwn(FLASH_MESSAGES, value)) return null;
  return FLASH_MESSAGES[value as FlashCode];
}
