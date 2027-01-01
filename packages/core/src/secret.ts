// SPDX-License-Identifier: Apache-2.0
import { REDACTED } from './redact.ts';

/** `util.inspect` hook (Node); a plain global symbol, so no `node:util` import is needed. */
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

/**
 * Holds a secret (an API key) so that it cannot leak through logging, string interpolation, JSON serialisation or
 * `util.inspect` (). The only way to read it is `reveal()`, called where the value goes on the wire.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
    Object.defineProperty(this, INSPECT_CUSTOM, { value: () => REDACTED, enumerable: false });
  }

  reveal(): string {
    return this.#value;
  }

  /** The last four characters, for `whoami` and `doctor` ("…a1b2"). Never more. */
  hint(): string {
    return this.#value.length >= 12 ? `…${this.#value.slice(-4)}` : '…';
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }
}

/** A local setting with this prefix names a sign-in in the keychain of the system (ADR-0027). */
export const KEYCHAIN_PREFIX: string = 'keychain:';
