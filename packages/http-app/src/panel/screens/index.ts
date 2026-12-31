// SPDX-License-Identifier: Apache-2.0
// All signed-in screens. `/admin/...` pages are for owners and admins, `/account/...` for everybody (frame.ts).
import type { Screens } from '../frame.ts';
import { accountScreens } from './account.ts';
import { approvalScreens } from './approvals.ts';
import { extensionScreens } from './extensions.ts';
import { grantScreens } from './grants.ts';
import { oauthScreens } from './oauth.ts';
import { peopleScreens } from './people.ts';
import { resourceScreens } from './resources.ts';
import { workspaceScreens } from './workspaces.ts';

export function screens(on: Screens): void {
  accountScreens(on);
  approvalScreens(on);
  peopleScreens(on);
  resourceScreens(on);
  workspaceScreens(on);
  extensionScreens(on);
  grantScreens(on);
  oauthScreens(on);
}
