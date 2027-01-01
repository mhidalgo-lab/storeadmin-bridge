// SPDX-License-Identifier: Apache-2.0
// What is logged of something that an extension threw. The message stays out: it can hold anything, personal data of a
// customer among it. The kind of the error and the places in the stack say where to look.

const NAME_RE = /^[A-Za-z_]{1,60}$/;
/** Where the place of a frame begins, and how it ends. Two simple looks: one expression for both takes quadratic time. */
const PLACE_RE = /(?:^at |\()(?:file:|node:|https?:|\/|[A-Za-z]:\\)/;
const PLACE_END_RE = /:\d{1,9}:\d{1,9}\)?$/;
const MAX_LINE = 1_000;
/** A line of a stack that names a place in a file. */
function isFrame(line: string): boolean {
  if (line.length > MAX_LINE) return false;
  const frame = line.trimStart();
  return frame !== line && frame.startsWith('at ') && PLACE_RE.test(frame) && PLACE_END_RE.test(frame);
}
const MAX_FRAMES = 10;

export function describeThrown(thrown: unknown): string {
  try {
    if (!(thrown instanceof Error)) return `a value that is not an error (${typeof thrown})`;
    const { code, name, message, stack } = thrown as Error & { code?: unknown };
    const kind = [code, name].find((x) => typeof x === 'string' && NAME_RE.test(x)) ?? 'Error';
    const text = String(stack ?? '');
    // The message stands before the frames, and may itself look like one.
    const said = String(message);
    const from = said === '' ? 0 : text.indexOf(said) + said.length;
    const frames = text.slice(Math.max(0, from)).split('\n').filter(isFrame).slice(0, MAX_FRAMES);
    return [String(kind), ...frames].join('\n');
  } catch {
    return '(a value that cannot be shown)';
  }
}

/** With the message: for the person who runs `extension test` on their own module. */
export function thrownWithMessage(thrown: unknown): string {
  try {
    const stack = thrown instanceof Error ? thrown.stack : undefined;
    return String(stack ?? thrown).slice(0, 2_000);
  } catch {
    return '(a value that cannot be shown)';
  }
}
