// SPDX-License-Identifier: Apache-2.0
// Where a secret may come from: standard input (no echo on a terminal) or named environment variables. Never the
// command line. The value is handed to the caller and kept nowhere else.
import { KEYCHAIN_PREFIX } from '@storeadmin-bridge/core';
import type { Env } from '../config.ts';
import { UsageError } from './args.ts';

export interface TtyLike extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
}

export interface SecretSource {
  readonly stdin: boolean;
  /** The name of a variable, or the prefix of the names when there is more than one value. */
  readonly env: string | undefined;
}

export interface SecretField {
  /** Field of the request. */
  readonly name: string;
  readonly label: string;
  /** Added to the prefix, when the secret has several values. */
  readonly suffix: string;
}

/** The secrets of each kind of credential, in the order in which they are asked for. */
export const SECRET_FIELDS: Readonly<Record<'oauth' | 'bearer' | 'admin' | 'ims', readonly SecretField[]>> = {
  oauth: [
    { name: 'consumerKey', label: 'Consumer key', suffix: '_CONSUMER_KEY' },
    { name: 'consumerSecret', label: 'Consumer secret', suffix: '_CONSUMER_SECRET' },
    { name: 'accessToken', label: 'Access token', suffix: '_ACCESS_TOKEN' },
    { name: 'accessTokenSecret', label: 'Access token secret', suffix: '_ACCESS_TOKEN_SECRET' },
  ],
  bearer: [{ name: 'token', label: 'Bearer token', suffix: '' }],
  admin: [{ name: 'password', label: 'Password', suffix: '' }],
  ims: [{ name: 'clientSecret', label: 'Client secret', suffix: '' }],
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Reads `count` lines. On a terminal each is asked for and nothing of it is shown. */
function readLines(
  stdin: TtyLike,
  labels: readonly string[],
  prompt: (text: string) => void,
): Promise<string[]> {
  const tty = stdin.isTTY === true && typeof stdin.setRawMode === 'function';
  const lines: string[] = [];
  let text = '';
  const ask = () => {
    if (tty) prompt(`${labels[lines.length]} (input is hidden): `);
  };
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', fail);
      if (tty) stdin.setRawMode?.(false);
      stdin.pause();
    };
    const fail = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const line = (): boolean => {
      lines.push(text.replace(/\r$/, ''));
      text = '';
      if (tty) prompt('\n');
      if (lines.length < labels.length) {
        ask();
        return false;
      }
      cleanup();
      resolve(lines);
      return true;
    };
    const onEnd = (): void => {
      if (text !== '' && line()) return;
      fail(new UsageError(`Standard input ended after ${lines.length} of ${labels.length} line(s).`));
    };
    const onData = (chunk: Buffer | string): void => {
      for (const c of chunk.toString()) {
        if (c === '\n' || (tty && c === '\r')) {
          if (line()) return;
        } else if (tty && c === '\u0003') {
          fail(new UsageError('Cancelled.'));
          return;
        } else if (tty && (c === '\u007f' || c === '\b')) text = text.slice(0, -1);
        else text += c;
      }
    };
    if (tty) stdin.setRawMode?.(true);
    ask();
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', fail);
    stdin.resume();
  });
}

/** The values of a secret, by field. One source must be named. */
export async function readSecrets(
  source: SecretSource,
  fields: readonly SecretField[],
  env: Env,
  stdin: TtyLike | undefined,
  prompt: (text: string) => void,
): Promise<Record<string, string>> {
  if (source.stdin === (source.env !== undefined))
    throw new UsageError(`Name one source of the secret. ${SECRET_HELP_SHORT}`);
  const single = fields.length === 1;
  let values: string[];
  if (source.env !== undefined) {
    // The argument is never repeated: `--secret-env "$TOKEN"` puts the secret itself there.
    if (!ENV_NAME.test(source.env))
      throw new UsageError('--secret-env takes the NAME of an environment variable, not the secret.');
    values = fields.map((f) => {
      const value = env[single ? (source.env as string) : `${source.env}${f.suffix}`];
      if (value === undefined || value === '')
        throw new UsageError(
          single
            ? '--secret-env: the environment variable it names is not set. It takes the NAME of a variable, not the secret.'
            : `--secret-env takes a prefix here, and the variable <prefix>${f.suffix} is not set.`,
        );
      return value;
    });
  } else {
    if (stdin === undefined) throw new UsageError('--secret-stdin needs standard input.');
    values = await readLines(
      stdin,
      fields.map((f) => f.label),
      prompt,
    );
    if (values.some((v) => v === '')) throw new UsageError('A line of standard input was empty.');
  }
  // A team server has no keychain: a reference stored as the secret would only fail later, at the store.
  if (values.some((v) => v.startsWith(KEYCHAIN_PREFIX)))
    throw new UsageError('A value is a keychain reference: give the secret itself.');
  return Object.fromEntries(fields.map((f, i) => [f.name, values[i] as string]));
}

const SECRET_HELP_SHORT = 'Use --secret-stdin or --secret-env NAME.';

/** One line for a yes or no question. No, at the end of input. */
export function askYes(stdin: TtyLike, prompt: (text: string) => void, question: string): Promise<boolean> {
  return new Promise((resolve) => {
    let text = '';
    const done = (): void => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', done);
      stdin.removeListener('error', done);
      stdin.pause();
      resolve(/^\s*y(?:es)?\s*$/i.test(text.split('\n')[0] ?? ''));
    };
    const onData = (chunk: Buffer | string): void => {
      text += chunk.toString();
      if (text.includes('\n')) done();
    };
    prompt(`${question} [y/N] `);
    stdin.on('data', onData);
    stdin.on('end', done);
    stdin.on('error', done);
    stdin.resume();
  });
}
