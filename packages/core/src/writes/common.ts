// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { neutralise } from '../output/envelope.ts';
import { markHidden } from '../output/hidden.ts';
import { cleanText } from '../output/text.ts';

/**
 * Whether text a write sends is exactly what the approval can show: nothing that cleaning, marking or neutralising
 * would take out or rewrite.
 */
export const isShownAsSent = (text: string): boolean =>
  markHidden(text) === text && neutralise(cleanText(text)) === text;

/** Adds an issue for every string inside `value`, at any depth, that the approval would show differently. */
export function refuseUnshown(value: unknown, ctx: z.RefinementCtx, path: (string | number)[] = []): void {
  if (typeof value === 'string') {
    if (!isShownAsSent(value))
      ctx.addIssue({
        code: 'custom',
        path,
        message: 'has characters that an approval cannot show, such as invisible ones',
      });
  } else if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) refuseUnshown(v, ctx, [...path, key]);
  }
}

/** Every write tool takes it. It names a pending write; it approves nothing by itself. */
export const approvalIdArg: z.ZodOptional<z.ZodString> = z
  .string()
  .regex(/^[0-9a-f]{32}$/, 'must be the approval_id that the first call returned')
  .optional()
  .describe('Only for calling again after a person approved: the approval_id of the first call');

/** At the end of the description of every write tool. */
export const APPROVAL_SENTENCE =
  'Nothing is sent until a person approves this exact change; you cannot approve it for them.';

/** Said wherever a write goes to the Cloud Service, where none was ever tried. */
export const EXPERIMENTAL_LINE =
  'Experimental: writes to Adobe Commerce as a Cloud Service were never checked on a real tenant. Check the result in the admin of the store.';
export const EXPERIMENTAL_SENTENCE = 'Unverified on Adobe Commerce as a Cloud Service.';
