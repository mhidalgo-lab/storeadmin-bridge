// SPDX-License-Identifier: Apache-2.0
// `store`, the only thing of the server that a function gets (ADR-0024). Nothing it holds leads to the session, the
// context or a credential: what it does is inside closures, and what it returns are fresh plain values and errors.
import type { Row } from '../../commerce/answer.ts';
import type { Filter } from '../../commerce/request.ts';
import { ErrorCode, isSabError, SabError } from '../../errors.ts';
import type { StoreCall } from '../../store-tool.ts';
import { storeViewId } from '../../tools/shared.ts';
import { isIdentity, isList, type ManifestOperation, shownName } from '../manifest.ts';
import { operationOf, takesView, valueAt } from '../runtime.ts';
import type { CodeDeclaration, CodeTool } from './declaration.ts';
import type { Condition, Plain, ReadOptions, ReadResult, Store, Value } from './sdk.ts';
import { isPlainObject, plainCopy } from './snapshot.ts';

const CONDITIONS: ReadonlySet<string> = new Set(['eq', 'in', 'gteq', 'lteq', 'like']);
const MAX_FILTERS = 20;
const MAX_PAGE = 10_000;
const MAX_MESSAGE = 500;

/** What `fail` was given. The words are the extension's, so they may be the store's. */
export interface Failure {
  readonly message: string;
  readonly hint: string | undefined;
}

export interface Facade {
  readonly store: Store;
  /** Set once `fail` was called: the call ends with it, even when the function catches. */
  readonly failure: () => Failure | undefined;
  /** The error of the server that a thrown value stands for, if it is one of ours. */
  readonly origin: (thrown: unknown) => SabError | undefined;
  /** Our words, about what could not be given to the function. */
  readonly notes: () => string[];
  /** The call is over: nothing more is read. */
  readonly close: () => void;
}

const word = (v: unknown, max: number): string => {
  try {
    return String(v).slice(0, max);
  } catch {
    return '';
  }
};

const isPlain = (v: unknown): v is Plain =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

export function createFacade(options: {
  readonly declaration: CodeDeclaration;
  readonly tool: CodeTool;
  readonly call: StoreCall;
  /** Of the store view that a write is made in. Absent: the one of the call. */
  readonly scope?: string;
  readonly signal: AbortSignal;
}): Facade {
  const { declaration, tool, call, scope, signal } = options;
  const { customerData } = call.connection;
  const origins = new WeakMap<object, SabError>();
  const nested = new Set<string>();
  let failure: Failure | undefined;
  let closed = false;
  let used = 0;
  let view: Promise<number | undefined> | undefined;

  /** The function gets an error of its own: ours carries causes and details of the request. */
  function forFunction(error: unknown): Error {
    if (!isSabError(error)) return new Error(error instanceof Error ? error.message : 'the read failed');
    const shown = Object.assign(new Error(error.message), { name: 'StoreError', code: error.code });
    origins.set(shown, error);
    return shown;
  }

  const mistake = (what: string) => new Error(`read: ${what}`);

  function spend(requests: number): void {
    if (used + requests > tool.maxRequests)
      throw new SabError(
        ErrorCode.BudgetExhausted,
        `The extension needed more than the ${tool.maxRequests} requests that this tool declares.`,
        {
          hint: 'Ask a narrower question. Who wrote the extension can raise maxRequests.',
          localDetails: true,
        },
      );
    used += requests;
  }

  /** What may not be shown may not be asked about either: a search by it would answer yes or no. */
  function searchable(marked: readonly string[], name: string, also: string = name): void {
    if (customerData) return;
    const personal = marked.some(
      (p) => name === p || name.startsWith(`${p}.`) || shownName(p) === shownName(name),
    );
    if (personal || isIdentity(name) || isIdentity(also))
      throw new SabError(
        ErrorCode.InputInvalid,
        'This connection does not allow customer data, so it cannot be searched by.',
        { hint: 'Ask by another argument, such as an id, a status or a date.' },
      );
  }

  /** A copy of the options, so that what is checked is what is sent. */
  function question(op: ManifestOperation, marked: readonly string[], given: unknown) {
    const o = given === undefined ? {} : plainCopy(given, 'options');
    if (!isPlainObject(o)) throw mistake('the options must be an object');
    const { params: p, filters: f, sort: s, page, limit, ...rest } = o;
    if (Object.keys(rest).length > 0) throw mistake('it has an option that does not exist');

    const params: Record<string, string | number> = {};
    if (p !== undefined) {
      if (!isPlainObject(p)) throw mistake('params must be an object');
      for (const [name, v] of Object.entries(p)) {
        if (typeof v !== 'string' && typeof v !== 'number')
          throw mistake('a parameter is a text or a number');
        const declared = Object.hasOwn(op.params ?? {}, name) ? op.params?.[name] : undefined;
        if (declared === undefined || 'use' in declared) throw mistake('that parameter is not declared');
        searchable(marked, name, declared.argument ?? name);
        params[name] = v;
      }
    }

    const search = ('rest' in op ? op.search : undefined) ?? {};
    if (f !== undefined && (!Array.isArray(f) || f.length > MAX_FILTERS))
      throw mistake(`filters must be a list of at most ${MAX_FILTERS}`);
    const filters = ((f ?? []) as unknown[]).map((x): Filter => {
      if (!isPlainObject(x)) throw mistake('a filter has field, condition and value');
      const { field, condition, value, ...more } = x;
      if (Object.keys(more).length > 0 || typeof field !== 'string' || typeof condition !== 'string')
        throw mistake('a filter has field, condition and value');
      const conditions: readonly string[] = (Object.hasOwn(search, field) ? search[field] : undefined) ?? [];
      if (!CONDITIONS.has(condition) || !conditions.includes(condition))
        throw mistake('the operation does not declare that search');
      searchable(marked, field);
      const one = (v: unknown) => typeof v === 'string' || typeof v === 'number';
      if (Array.isArray(value) ? condition !== 'in' || !value.every(one) : !one(value))
        throw mistake('the value of a filter is a text or a number, or a list of them for in');
      return { field, condition: condition as Condition, value: value as Filter['value'] };
    });

    let sort: { field: string; direction: 'ASC' | 'DESC' } | undefined;
    if (s !== undefined) {
      if (!isPlainObject(s) || typeof s['field'] !== 'string') throw mistake('sort has field and direction');
      const { field, direction = 'DESC', ...more } = s as { field: string; direction?: unknown };
      if (Object.keys(more).length > 0 || (direction !== 'ASC' && direction !== 'DESC'))
        throw mistake('sort has field and direction, ASC or DESC');
      if (!('rest' in op) || op.sort?.includes(field) !== true)
        throw mistake('the operation does not declare that sort');
      searchable(marked, field);
      sort = { field, direction };
    }

    const whole = (v: unknown, fallback: number, max: number): number => {
      if (v === undefined) return fallback;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
        throw mistake(`page and limit are whole numbers from 1, at most ${max}`);
      return v;
    };
    return {
      params,
      ...(filters.length === 0 ? {} : { filters }),
      ...(sort === undefined ? {} : { sort }),
      page: whole(page, 1, MAX_PAGE),
      limit: whole(limit, call.ctx.limits.maxRows, call.ctx.limits.maxRows),
    };
  }

  /** Only plain values and lists of them: what is inside an object was not declared, so nobody has reviewed it. */
  function value(field: string, v: unknown): Value {
    if (v === undefined || v === null) return null;
    if (isPlain(v)) return v;
    const flat = Array.isArray(v) ? v.flat(3) : undefined;
    const plain = flat?.filter(isPlain);
    if (plain === undefined || plain.length < (flat as unknown[]).length) nested.add(field);
    return plain ?? null;
  }

  async function read(name: unknown, given: unknown): Promise<ReadResult> {
    if (closed || signal.aborted) throw mistake('the call is over');
    const declared =
      typeof name === 'string' && Object.hasOwn(tool.reads, name) ? tool.reads[name] : undefined;
    if (declared === undefined) throw mistake('the tool does not name that operation in reads');
    const op = operationOf(declaration, name as string);
    const marked = declared.personalData ?? [];
    const { params, page, limit, ...asked } = question(op, marked, given);

    // The id of the store view costs a request, once. A person with a limit has it already.
    const byId = takesView(op);
    const looksUp = byId && view === undefined && call.visible === undefined && call.storeView !== undefined;
    spend(looksUp ? 2 : 1);
    if (byId) view ??= storeViewId(call);
    const id = byId ? await view : undefined;
    const paramView = id ?? call.visible?.readIn.id;

    const visible = declared.fields.filter(
      (f) => customerData || !marked.some((p) => f === p || f.startsWith(`${p}.`)),
    );
    const got = await call.run(op, {
      // A read needs a field: with all of them hidden, they are read and not given.
      fields: visible.length === 0 ? declared.fields : visible,
      params,
      ...asked,
      // A list that the store does not page is cut here, so a single record needs no page.
      ...(isList(op) ? { page, limit } : { limit }),
      ...(scope === undefined ? {} : { storeView: scope }),
      ...(paramView === undefined ? {} : { storeViewId: paramView }),
    });
    const found: readonly Row[] = got.kind === 'list' ? got.rows : [got.record];
    const rows = found.map((row) =>
      Object.fromEntries(visible.map((f) => [shownName(f), value(shownName(f), valueAt(row, f.split('.')))])),
    );
    // A total would count other stores for a person with a limit.
    const total = got.kind === 'list' && call.visible === undefined ? got.total : undefined;
    return {
      rows,
      ...(total === undefined ? {} : { total }),
      hasMore: got.kind === 'list' && got.hasMore,
    };
  }

  const store: Store = Object.freeze({
    read(name: string, given?: ReadOptions): Promise<ReadResult> {
      const work = read(name, given).catch((error: unknown) => {
        throw forFunction(error);
      });
      // One that nobody waits for must not end the process.
      work.catch(() => undefined);
      return work;
    },
    fail(message: string, hint?: string): never {
      failure ??= {
        message: word(message, MAX_MESSAGE),
        hint: hint === undefined ? undefined : word(hint, MAX_MESSAGE),
      };
      throw new Error('the extension ended the call');
    },
    customerData,
    storeView: scope === undefined ? call.storeView : scope === 'all' ? undefined : scope,
    signal,
  });

  return {
    store,
    failure: () => failure,
    origin: (thrown) => (thrown !== null && typeof thrown === 'object' ? origins.get(thrown) : undefined),
    notes: () => [
      ...(customerData || !Object.values(tool.reads).some((r) => r.personalData?.length)
        ? []
        : ['Customer data is hidden on this connection.']),
      ...(nested.size === 0
        ? []
        : [
            `Not given to the extension: ${[...nested].join(', ')} hold(s) nested data that it does not declare field by field.`,
          ]),
    ],
    close: () => {
      closed = true;
    },
  };
}
