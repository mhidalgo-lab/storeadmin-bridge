// SPDX-License-Identifier: Apache-2.0
// Arguments of `admin`. No secret ever comes from here: a flag that looks like one is refused, and no message repeats
// what was typed, which may be a secret in the wrong place.
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** `many`: may be given more than once, and takes a comma-separated list. */
export type FlagKind = 'string' | 'boolean' | 'number' | 'many';
export type FlagSpec = Readonly<Record<string, FlagKind>>;

export interface Parsed {
  readonly flags: Record<string, string | number | boolean | string[]>;
  readonly positionals: string[];
}

export const GLOBAL_FLAGS: FlagSpec = {
  json: 'boolean',
  remote: 'boolean',
  local: 'boolean',
  help: 'boolean',
};

/** Names that would carry a secret. `--secret-env` and `--token-only` are other names. */
const SECRET_FLAG =
  /^(?:secret|api-?key|key|token|password|passwd|passphrase|otp|code|bearer|authorization|(?:consumer|access|client)-?(?:key|secret|token)(?:-secret)?)$/;

export const SECRET_HELP =
  'Secrets are never read from the command line: they end up in process lists and shell history. Use --secret-stdin to type or pipe them, or --secret-env NAME to read them from the environment.';

const refuseSecret = (name: string): void => {
  if (SECRET_FLAG.test(name)) throw new UsageError(`--${name} is not accepted. ${SECRET_HELP}`);
};

/** Anywhere in the arguments, before anything else is read. */
export function rejectSecretFlags(args: readonly string[]): void {
  for (const arg of args) if (arg.startsWith('--')) refuseSecret(arg.slice(2).split('=')[0] ?? '');
}

const camel = (s: string): string => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export function parseFlags(args: readonly string[], spec: FlagSpec): Parsed {
  const all: FlagSpec = { ...GLOBAL_FLAGS, ...spec };
  const flags: Parsed['flags'] = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    let name = arg.slice(2, eq === -1 ? undefined : eq);
    let inline = eq === -1 ? undefined : arg.slice(eq + 1);
    refuseSecret(name);
    let negated = false;
    if (!Object.hasOwn(all, name) && name.startsWith('no-') && all[name.slice(3)] === 'boolean') {
      negated = true;
      name = name.slice(3);
    }
    const kind = Object.hasOwn(all, name) ? all[name] : undefined;
    if (kind === undefined) throw new UsageError('Unknown option. See "storeadmin-bridge admin help".');
    const key = camel(name);
    if (kind === 'boolean') {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value.`);
      flags[key] = !negated;
      continue;
    }
    if (inline === undefined) {
      inline = args[++i];
      if (inline === undefined || inline.startsWith('--')) throw new UsageError(`--${name} needs a value.`);
    }
    if (kind === 'string') {
      if (flags[key] !== undefined) throw new UsageError(`--${name} is given twice.`);
      flags[key] = inline;
    } else if (kind === 'many')
      flags[key] = [
        ...((flags[key] as string[] | undefined) ?? []),
        ...inline
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ];
    else {
      if (!/^\d{1,9}$/.test(inline)) throw new UsageError(`--${name} must be a whole number.`);
      flags[key] = Number(inline);
    }
  }
  return { flags, positionals };
}
