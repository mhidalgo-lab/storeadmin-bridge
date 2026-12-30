// SPDX-License-Identifier: Apache-2.0
// The Cron Trigger of the Worker (ADR-0018). No imports: the setup script reads these too.

/**
 * One Cron Trigger, every ten minutes, for every job: the Free plan allows five per account, and an account often runs
 * other Workers. Each run takes a rotation step; those from 03:00 to 03:59 UTC also purge.
 */
export const SCHEDULE_CRON = '*/10 * * * *';
export const CRONS: readonly string[] = [SCHEDULE_CRON];

/** The UTC hour of the daily purge: six runs, each bounded, so that a busy server gets rid of a day's rows. */
export const PURGE_HOUR_UTC = 3;

/** Any other cron string (a run started by hand) purges too. */
export function purgesOn(cron: string, scheduledTime: number): boolean {
  if (cron !== SCHEDULE_CRON) return true;
  return new Date(scheduledTime).getUTCHours() === PURGE_HOUR_UTC;
}
