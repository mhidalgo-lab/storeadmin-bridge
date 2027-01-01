// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge/sdk`: what a code extension is written against (ADR-0024). It is published with its types, so this
// file imports nothing. It is a public contract: a change to it is a change of `storeadmin-bridge/code-v1`.

export const CODE_API_VERSION = 'storeadmin-bridge/code-v1';

/** A plain value of a field, or a list of them. Objects never reach a function. */
export type Plain = string | number | boolean | null;
export type Value = Plain | readonly Plain[];
export type Row = Readonly<Record<string, Value>>;

// The declaration: the format of a manifest (docs/reference/extensions.md), written in TypeScript.

export type Condition = 'eq' | 'in' | 'gteq' | 'lteq' | 'like';
export type Param =
  | { readonly use: 'store_view' | 'page' | 'limit'; readonly in?: 'query' }
  | {
      readonly type: 'string' | 'integer';
      readonly in?: 'query';
      readonly optional?: boolean;
      readonly argument?: string;
      readonly description?: string;
    }
  | {
      readonly enum: readonly string[];
      readonly in?: 'query';
      readonly optional?: boolean;
      readonly argument?: string;
      readonly description?: string;
    };
export type BodyKey =
  | { readonly value: string | number | boolean }
  | {
      readonly type: 'string' | 'integer' | 'number' | 'boolean';
      readonly maxLength?: number;
      readonly optional?: boolean;
    }
  | { readonly enum: readonly string[]; readonly optional?: boolean };
export interface Answer {
  readonly format?: 'json' | 'json-string';
  readonly rows?: string;
  readonly keyed?: boolean;
  readonly total?: string;
  readonly error?: string;
}
export type Operation =
  | {
      /** `GET /V1/...`, or `POST` or `PUT` for the one that a tool writes with. */
      readonly rest: string;
      readonly params?: Readonly<Record<string, Param>>;
      readonly search?: Readonly<Record<string, readonly Condition[]>>;
      readonly sort?: readonly string[];
      readonly body?: Readonly<Record<string, BodyKey>>;
      readonly answer?: Answer;
    }
  | {
      readonly graphql: string;
      readonly params?: Readonly<Record<string, Param>>;
      readonly answer?: Answer;
    };

interface Described {
  readonly description?: string;
  readonly optional?: boolean;
}
/** One argument of a tool, with its bounds. */
export type Argument =
  | (Described & { readonly type: 'string'; readonly minLength?: number; readonly maxLength?: number })
  | (Described & { readonly type: 'integer' | 'number'; readonly min?: number; readonly max?: number })
  | (Described & { readonly type: 'boolean' })
  | (Described & { readonly type: 'string[]'; readonly maxItems?: number; readonly maxLength?: number })
  | (Described & { readonly type: 'enum'; readonly values: readonly string[] });
export type Arguments = Readonly<Record<string, Argument>>;

type ValueOf<A> = A extends { readonly type: 'enum'; readonly values: infer V extends readonly string[] }
  ? V[number]
  : A extends { readonly type: 'integer' | 'number' }
    ? number
    : A extends { readonly type: 'boolean' }
      ? boolean
      : A extends { readonly type: 'string[]' }
        ? readonly string[]
        : string;

/** The keys of the kinds of argument whose `type` is this one. */
type KeysFor<T, A = Argument> = A extends { readonly type: infer U }
  ? T extends U
    ? keyof A
    : never
  : never;
/** A key that the argument's type does not have, such as a misspelled bound, is an error. */
type Known<I> = {
  readonly [K in keyof I]: {
    readonly [P in Exclude<keyof I[K], I[K] extends { readonly type: infer T } ? KeysFor<T> : never>]: never;
  };
};

/** The type of `input`, from the declared arguments. */
export type Input<I> = {
  readonly [K in keyof I as I[K] extends { readonly optional: true } ? never : K]: ValueOf<I[K]>;
} & {
  readonly [K in keyof I as I[K] extends { readonly optional: true } ? K : never]?: ValueOf<I[K]>;
};

// What a function gets.

export interface ReadOptions {
  /** Values of the parameters of the operation, by their name there. */
  readonly params?: Readonly<Record<string, string | number | undefined>>;
  /** All must match. Only fields and conditions that the operation declares under `search`. */
  readonly filters?: ReadonlyArray<{
    readonly field: string;
    readonly condition: Condition;
    readonly value: string | number | ReadonlyArray<string | number>;
  }>;
  /** Only a field that the operation declares under `sort`. */
  readonly sort?: { readonly field: string; readonly direction?: 'ASC' | 'DESC' };
  /** From 1. */
  readonly page?: number;
  /** Rows of one page. Default: the most the server allows, 100. */
  readonly limit?: number;
}

export interface ReadResult {
  /** The declared fields, a dot in a name written as `_`. One record is a list of one row. */
  readonly rows: readonly Row[];
  /** As the store reports it; absent when it does not. */
  readonly total?: number;
  readonly hasMore: boolean;
}

export interface Signal {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
}

export interface Store<Operations extends string = string> {
  /** Runs an operation that the tool names in `reads`. Each call counts against `maxRequests`. */
  read(operation: Operations, options?: ReadOptions): Promise<ReadResult>;
  /** Whether this connection allows customer data. What is `personalData` is left out when it does not. */
  readonly customerData: boolean;
  /** Code of the store view that is read in. Absent: the default one, or the whole store for a write. */
  readonly storeView: string | undefined;
  /** Aborted when the call is over. */
  readonly signal: Signal;
  /** Ends the call with a message for the person. Write `return store.fail(...)`. */
  fail(message: string, hint?: string): never;
}

/** An error of `read`. `code` is a code of the server, such as `SAB_NOT_FOUND`. */
export interface StoreError extends Error {
  readonly code: string;
}

/** What a reading function returns. All of it is shown as data of the store, never as words of the server. */
export interface Result {
  readonly summary?: string;
  readonly notes?: readonly string[];
  /** One thing: names and values. */
  readonly record?: Readonly<Record<string, Value>>;
  /** Lists. `name` is lowercase, such as `products`. */
  readonly tables?: ReadonlyArray<{
    readonly name: string;
    readonly rows: ReadonlyArray<Readonly<Record<string, Value>>>;
    /** Default: every key of the rows, in the order they appear. */
    readonly columns?: readonly string[];
  }>;
}

/** What `plan` returns: the request to propose. It sends nothing. */
export interface Plan {
  /** Exactly the parameters in the path of the operation. */
  readonly params?: Readonly<Record<string, string | number>>;
  /** Only keys that the operation declares. The server shows every one of them to the person. */
  readonly body: Readonly<Record<string, unknown>>;
  /** Present values, by the key of the body that changes them, such as `product.status`. */
  readonly before?: Readonly<Record<string, Value>>;
  /** What else the person should see, by the keys of `write.shows`. */
  readonly shows?: Readonly<Record<string, Value>>;
}

// The extension.

export interface Write<Operations extends string = string> {
  /** A `POST` or `PUT` of `operations`. */
  readonly operation: Operations;
  /** `store_view`: the call must name one. */
  readonly scope: 'all' | 'store_view';
  /** Boxes of their own. With `when`, only if that boolean key of the body is true. */
  readonly confirm?: ReadonlyArray<{ readonly title: string; readonly when?: string }>;
  readonly irreversible?: boolean;
  /** Labels of what `plan` returns under `shows`. */
  readonly shows?: Readonly<Record<string, string>>;
}

export interface Tool<I, Operations extends string = string> {
  readonly title: string;
  readonly description: string;
  /** `{}` for a tool without arguments. */
  readonly input: I & NoInfer<Known<I>>;
  /** The operations that the function reads, with the fields it gets of each. */
  readonly reads?: {
    readonly [K in Operations]?: {
      readonly fields: readonly string[];
      readonly personalData?: readonly string[];
    };
  };
  /** The most requests one call makes. */
  readonly maxRequests: number;
  /** For a person limited to some stores. `global`: it shows nothing of one store. A write is always `hidden`. */
  readonly storeScope: 'hidden' | 'global';
  readonly write?: Write<NoInfer<Operations>>;
  /** For a tool that reads. */
  run?(input: Input<NoInfer<I>>, store: Store<NoInfer<Operations>>): Result | Promise<Result>;
  /** For a tool with `write`. */
  plan?(input: Input<NoInfer<I>>, store: Store<NoInfer<Operations>>): Plan | Promise<Plan>;
}

export interface Extension<Operations extends string, Inputs extends Record<string, Arguments>> {
  readonly apiVersion: typeof CODE_API_VERSION;
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly requires?: { readonly modules: readonly string[] };
  readonly platforms?: ReadonlyArray<'self-managed' | 'saas'>;
  readonly operations: Readonly<Record<Operations, Operation>>;
  readonly tools: { readonly [K in keyof Inputs]: Tool<Inputs[K], NoInfer<Operations>> };
}

/** Returns what it gets. It is here for the types: write `export default defineExtension({ ... })`. */
export function defineExtension<Operations extends string, const Inputs extends Record<string, Arguments>>(
  extension: Extension<Operations, Inputs>,
): Extension<Operations, Inputs> {
  return extension;
}
