// SPDX-License-Identifier: Apache-2.0
// Whether OAuth for MCP clients is served, and the owner's switch of self-registration (ADR-0020).
import type { Storage } from '@storeadmin-bridge/storage';
import type { AppConfig } from '../deps.ts';

/** The `settings` row of the switch: `on` or `off` (absent: off). */
export const SELF_REGISTRATION_SETTING = 'oauth.self-registration';

export function oauthServed(config: AppConfig): boolean {
  return config.oauth?.enabled === true && (config.identity?.providers.length ?? 0) > 0;
}

/** A storage failure reads as off. */
export async function selfRegistrationOn(storage: Storage): Promise<boolean> {
  try {
    return (await storage.settings.get(SELF_REGISTRATION_SETTING)) === 'on';
  } catch {
    return false;
  }
}

export const OAuthAudit = {
  consent: 'oauth.consent',
  deny: 'oauth.deny',
  code: 'oauth.code',
  refresh: 'oauth.refresh',
  replay: 'oauth.replay',
  revoke: 'oauth.revoke',
  register: 'oauth.register',
  refused: 'oauth.refused',
  clientDisable: 'oauth.client.disable',
  clientEnable: 'oauth.client.enable',
  settingsSet: 'oauth.settings.set',
} as const;
