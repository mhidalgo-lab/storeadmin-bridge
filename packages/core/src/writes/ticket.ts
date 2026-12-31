// SPDX-License-Identifier: Apache-2.0
// The right to send one write (ADR-0023). Only the runner makes one, after a person approved and the approval was claimed.

const ISSUER = Symbol('write ticket');

export class WriteTicket {
  #used = false;

  constructor(issuer: symbol) {
    if (issuer !== ISSUER) throw new Error('a write ticket is made by the write runner only');
  }

  /** Throws the second time: one approval sends one request. */
  spend(): void {
    if (this.#used) throw new Error('this write was sent already');
    this.#used = true;
  }
}

/** For `runner.ts` alone: a test holds that nothing else imports it, and the package does not export it. */
export const issueTicket = (): WriteTicket => new WriteTicket(ISSUER);
