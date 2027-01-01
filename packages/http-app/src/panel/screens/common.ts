// SPDX-License-Identifier: Apache-2.0
// What every screen needs: the frame of a page, the answer after a change, and form fields as the API takes them.
import {
  CONFIRM_FIELD,
  FLASH_PARAM,
  type FlashCode,
  flashFromQuery,
  flashLocation,
  type PageFrame,
} from '@storeadmin-bridge/admin-ui';
import { QUOTA_FIELDS } from '@storeadmin-bridge/storage';
import { ApiError, invalid } from '../../admin/errors.ts';
import { HttpCode } from '../../codes.ts';
import type { Form, Problem, View } from '../frame.ts';
import { redirect } from '../http.ts';

/** Who is signed in, the message of the last change, and what was wrong with this one. */
export function frameOf(view: View, problem?: Problem): PageFrame {
  const flash = problem === undefined ? flashFromQuery(view.query.get(FLASH_PARAM)) : null;
  return {
    user: view.viewer,
    ...(flash === null ? {} : { flash }),
    ...(problem === undefined
      ? {}
      : {
          problem: {
            message: problem.message,
            ...(problem.hint === undefined ? {} : { hint: problem.hint }),
            ...(problem.errors === undefined ? {} : { details: problem.errors }),
          },
        }),
  };
}

/** Back to a page after a change, with a fixed message. */
export const done = (path: string, code: FlashCode): Response => redirect(flashLocation(path, code));

/** What cannot be undone needs its box ticked, whatever the browser checked. */
export function confirmed(form: Form): void {
  if (form.text(CONFIRM_FIELD) !== 'yes')
    throw new ApiError(400, HttpCode.Forbidden, 'Nothing was changed: the confirmation was not ticked.', {
      hint: 'Tick the box and send the form again.',
    });
}

/** A whole number of a field; absent when it is empty. */
export function wholeNumber(form: Form, name: string): number | undefined {
  const value = form.text(name);
  if (value === undefined) return undefined;
  if (!/^\d{1,6}$/.test(value)) throw invalid(name, 'must be a whole number');
  return Number(value);
}

/** A box of a setting: absent when it was not offered or is as the page showed it (the hidden `<name>Was`). */
export function changedBox(form: Form, name: string): boolean | undefined {
  const was = form.text(`${name}Was`);
  const is = form.checked(name);
  return was === undefined || was === (is ? 'on' : 'off') ? undefined : is;
}

export interface Listed<T> {
  readonly items: readonly T[];
  /** There is more than what was read. */
  readonly more: boolean;
}

/**
 * Rows of a list of the API, 100 at a time and at most `pages` times, so that a page resolves names without a request
 * for each row. With `ids`, reading stops once all of them were seen.
 */
export async function listed<T extends object>(
  view: View,
  path: string,
  options: {
    readonly query?: Readonly<Record<string, string>>;
    readonly pages?: number;
    readonly ids?: ReadonlySet<string>;
    readonly idOf?: (row: T) => string;
  } = {},
): Promise<Listed<T>> {
  const { query, pages = 3, ids, idOf = (row: T) => (row as { id: string }).id } = options;
  const items: T[] = [];
  const wanted = ids === undefined ? undefined : new Set(ids);
  let after: string | undefined;
  for (let page = 0; page < pages; page++) {
    const got = await view.run<{ items: T[]; next?: string }>('GET', path, {
      query: { ...query, limit: '100', after },
    });
    items.push(...got.items);
    after = got.next;
    if (wanted !== undefined) for (const row of got.items) wanted.delete(idOf(row));
    if (after === undefined || wanted?.size === 0) break;
  }
  return { items, more: after !== undefined };
}

/** The cursor of the page that is asked for. */
export const after = (view: View): string | undefined => view.query.get('after') ?? undefined;

export function tokenStatus(
  token: { readonly revokedAt?: number; readonly expiresAt?: number },
  now: number,
): 'live' | 'expired' | 'revoked' {
  if (token.revokedAt !== undefined) return 'revoked';
  return token.expiresAt !== undefined && token.expiresAt <= now ? 'expired' : 'live';
}

/** The quota fields of a form (ADR-0028): an empty field removes the setting. */
export function quotasOf(form: Form): Record<string, number | string | null> {
  return Object.fromEntries(
    QUOTA_FIELDS.map((name) => {
      const v = (form.text(name) ?? '').trim();
      // Anything that is not a number stays as typed, and the schema refuses it.
      return [name, v === '' ? null : /^\d+$/.test(v) ? Number(v) : v];
    }),
  );
}
