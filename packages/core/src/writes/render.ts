// SPDX-License-Identifier: Apache-2.0
// The text of an approval (ADR-0023). A client shows it as plain text, without an envelope, so a person reads our words and
// values of the store side by side. Short values are quoted on one line; anything a quote would change or cut is
// shown whole, each line behind a bar, so that no line can look like ours.
import { neutralise } from '../output/envelope.ts';
import { markHidden } from '../output/hidden.ts';
import { cleanText } from '../output/text.ts';
import type { PendingWrite, PreviewChange, PreviewValue, WriteAllowance } from './types.ts';

/** Longest value quoted on one line. */
export const MAX_QUOTED_CHARS = 200;
/** Longest approval. What does not fit is refused, never cut. */
export const MAX_APPROVAL_CHARS = 20_000;

const visible = (text: string): string => neutralise(cleanText(markHidden(text)));

export function quoteValue(value: PreviewValue | undefined): string {
  if (value === undefined || value === null) return '(none)';
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    return String(value);
  // The last line of defence: a list or an object would be written out as it is, with whatever is in it.
  if (typeof value !== 'string') throw new Error('a value of a preview is not a text, a number or a boolean');
  const flat = visible(value).replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return JSON.stringify(
    chars.length > MAX_QUOTED_CHARS ? `${chars.slice(0, MAX_QUOTED_CHARS).join('')}…` : flat,
  );
}

/** Whether a quote on one line would not show a value as it is. */
export const needsBlock = (value: PreviewValue | undefined): value is string => {
  if (typeof value !== 'string') return false;
  // Measured as it is shown: a hidden character is written out, and takes the place of several.
  const text = visible(value);
  return (
    Array.from(text).length > MAX_QUOTED_CHARS ||
    [value, text].some((v) => v.replace(/\s+/g, ' ').trim() !== v)
  );
};

const block = (text: string): string =>
  visible(text)
    .split('\n')
    .map((line) => `    | ${line}`)
    .join('\n');

export function renderChange(c: PreviewChange): string {
  // Also what goes away is shown whole.
  if (needsBlock(c.before) || needsBlock(c.after)) {
    const shown = (v: PreviewValue | undefined) => (needsBlock(v) ? `\n${block(v)}` : ` ${quoteValue(v)}`);
    if (c.before === undefined) return `- ${c.label}:${shown(c.after)}`;
    if (c.after === undefined) return `- ${c.label}:${shown(c.before)}`;
    return `- ${c.label}, now:${shown(c.before)}\n  ${c.label}, after the change:${shown(c.after)}`;
  }
  if (c.before === undefined) return `- ${c.label}: ${quoteValue(c.after)}`;
  if (c.after === undefined) return `- ${c.label}: ${quoteValue(c.before)}`;
  return `- ${c.label}: ${quoteValue(c.before)} -> ${quoteValue(c.after)}`;
}

function allowanceLine({ own, server }: WriteAllowance): string[] {
  const after = (n: number): number => Math.max(0, n - 1);
  const parts = [
    ...(own === undefined ? [] : [`${after(own)} for you`]),
    ...(server === undefined ? [] : [`${after(server)} for this server`]),
  ];
  return parts.length === 0 ? [] : [`Changes left today after this one: ${parts.join(', ')}.`];
}

export function approvalMessage(
  p: Pick<PendingWrite, 'summary' | 'changes' | 'notes' | 'expiresAt'>,
  allowance: WriteAllowance,
  now: number,
): string {
  const minutes = Math.max(1, Math.round((p.expiresAt - now) / 60_000));
  return [
    p.summary,
    '',
    'What changes (values are quoted):',
    ...p.changes.map(renderChange),
    ...(p.notes.length === 0 ? [] : ['', ...p.notes.map((n) => `Note: ${n}`)]),
    '',
    ...allowanceLine(allowance),
    `This approval works once, for ${minutes} minute${minutes === 1 ? '' : 's'}.`,
  ].join('\n');
}
