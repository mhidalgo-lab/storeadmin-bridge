// SPDX-License-Identifier: Apache-2.0
import type { FakeReply, FakeRequest } from '../fake-store.ts';

type Row = Record<string, unknown>;
type Mark = (text: string) => string;

/** One optional pack in the tests. Paths are without `/rest/<store view>/V1`. */
export interface PackFixture {
  /** Rows behind search endpoints, by path. `mark` goes around every free text of the store. */
  readonly lists: (mark: Mark) => Record<string, Row[]>;
  /** Whole answers of other endpoints, by path. */
  readonly plain?: (mark: Mark) => Record<string, unknown>;
  /** What neither covers, such as GraphQL. Asked first. */
  readonly handler?: (r: FakeRequest, path: string, mark: Mark) => FakeReply | undefined;
  /** More rows and answers, of the website a limited person may not see. Everything in them matches `OUTSIDE`. */
  readonly others?: {
    readonly lists?: Record<string, Row[]>;
    readonly plain?: Record<string, unknown>;
  };
  /** One call of each tool that works, the most expensive way (tools.test.ts). */
  readonly calls: ReadonlyArray<readonly [tool: string, args: Row]>;
  /** The same for each tool that changes something (tools-writes.test.ts). */
  readonly writeCalls?: ReadonlyArray<readonly [tool: string, args: Row]>;
  /** Tools that show codes, numbers and our own words only, never text of the store. */
  readonly silent?: readonly string[];
  /** Calls of each tool for a person limited to one website: what they may see, and attempts on the other (store-limit.test.ts). */
  readonly limited: Readonly<Record<string, readonly Row[]>>;
}
