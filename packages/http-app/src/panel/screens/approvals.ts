// SPDX-License-Identifier: Apache-2.0
// `/account/approvals`: a person's own pending changes, and the page where they approve or decline one (ADR-0023).
import {
  APPROVAL_CONFIRM_PREFIX,
  APPROVAL_DECISION_FIELD,
  type ApprovalRow,
  approvalPage,
  approvalsPage,
} from '@storeadmin-bridge/admin-ui';
import type { ApprovalView } from '../../admin/approvals.ts';
import type { Problem, Screens, View } from '../frame.ts';
import { done, frameOf } from './common.ts';

const APPROVALS = '/account/approvals';

async function page(view: View, id: string, problem?: Problem): Promise<string> {
  const change = await view.run<ApprovalView>('GET', '/own/approvals/:id', { params: { id } });
  return approvalPage({
    ...frameOf(view, problem),
    id: change.id,
    state: change.status,
    outcome: change.outcome,
    tool: change.tool,
    summary: change.summary,
    changes: change.changes as Parameters<typeof approvalPage>[0]['changes'],
    confirmations: change.confirmations,
    notes: change.notes,
    workspaceName: change.workspace?.name,
    store: change.store,
    device: change.device,
    expiresAt: change.expiresAt,
    minutesLeft: Math.max(0, Math.floor((change.expiresAt - view.kit.deps.clock.now()) / 60_000)),
    possible: change.possible,
    paused: change.paused,
  });
}

export function approvalScreens(on: Screens): void {
  on.page(APPROVALS, async (view) => {
    const list = await view.run<{ enabled: boolean; items: ApprovalRow[] }>('GET', '/own/approvals');
    return approvalsPage({ ...frameOf(view), enabled: list.enabled, rows: list.items });
  });
  on.page(`${APPROVALS}/:id`, (view) => page(view, view.param('id')));
  on.form(
    `${APPROVALS}/:id`,
    async (form) => {
      const params = { id: form.param('id') };
      const back = `${APPROVALS}/${encodeURIComponent(params.id)}`;
      // Anything that is not "approve" declines.
      if (form.text(APPROVAL_DECISION_FIELD) !== 'approve') {
        await form.run('POST', '/own/approvals/:id/decline', { params });
        return done(back, 'change_declined');
      }
      const confirmed = [...form.fields.keys()]
        .filter((name) => name.startsWith(APPROVAL_CONFIRM_PREFIX) && form.checked(name))
        .map((name) => name.slice(APPROVAL_CONFIRM_PREFIX.length));
      await form.run('POST', '/own/approvals/:id/approve', { params, body: { confirmed } });
      return done(back, 'change_approved');
    },
    { again: (form, problem) => page(form, form.param('id'), problem) },
  );
}
