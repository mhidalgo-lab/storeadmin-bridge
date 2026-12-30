// SPDX-License-Identifier: Apache-2.0
// Every stored store address is checked again at each start: the policy of this server may have changed since it was
// saved. The admin API uses the same check when an address is saved.
import type { StoreRecord } from '@storeadmin-bridge/storage';
import { storeUrlProblems } from './addresses.ts';
import type { AppDeps } from './deps.ts';

/** The rules of the address, and what its host name resolves to when the host can tell. */
export async function storeProblems(
  deps: Pick<AppDeps, 'config' | 'resolvesToPrivate'>,
  url: string,
): Promise<string[]> {
  const problems = storeUrlProblems(url, deps.config);
  if (problems.length > 0 || deps.resolvesToPrivate === undefined || deps.config.allowPrivateAddresses)
    return problems;
  try {
    // An address nobody could check is not known to be public.
    if (await deps.resolvesToPrivate(new URL(url).hostname))
      return ['the store host resolves to a private address'];
  } catch {
    return ['the store host could not be resolved'];
  }
  return [];
}

/** One line per problem (`store "<name>": <problem>`). The host does not start while there are any. */
export async function checkStores(deps: AppDeps): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  do {
    const page = await deps.storage.stores.list({ limit: 100, ...(after === undefined ? {} : { after }) });
    for (const store of page.items as readonly StoreRecord[])
      for (const problem of await storeProblems(deps, store.url))
        out.push(`store "${store.name}": ${problem}`);
    after = page.next;
  } while (after !== undefined);
  return out;
}
