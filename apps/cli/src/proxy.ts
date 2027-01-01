// SPDX-License-Identifier: Apache-2.0
// What the proxy settings of the environment do to a request in clear text: asked before a secret goes with one.
import type { Env } from './config.ts';

/**
 * Whether Node would send a request to this `http` address to a proxy from the environment, which would then read it.
 * Node does so when asked to, for this computer too unless `NO_PROXY` names the host. Read narrowly: only an exact
 * name exempts.
 */
export function proxied(origin: string, env: Env, args: readonly string[] = process.execArgv): boolean {
  const url = new URL(origin);
  if (url.protocol !== 'http:') return false;
  const asked =
    env['NODE_USE_ENV_PROXY'] === '1' ||
    [...args, ...(env['NODE_OPTIONS'] ?? '').split(/\s+/)].includes('--use-env-proxy');
  // The lower case name wins, as in Node.
  if (!asked || !(env['http_proxy'] ?? env['HTTP_PROXY'])) return false;
  const exempt = (env['no_proxy'] ?? env['NO_PROXY'] ?? '').toLowerCase().split(/[,\s]+/);
  return !exempt.some((e) => e === '*' || e === url.hostname || e === url.host);
}
