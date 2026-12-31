// SPDX-License-Identifier: Apache-2.0
// The invented people and secrets that the fakes and the specs share.

export interface Person {
  readonly email: string;
  readonly name: string;
}

export const ADA: Person = { email: 'ada@example.com', name: 'Ada Example' };
export const GRACE: Person = { email: 'grace@example.com', name: 'Grace Member' };
export const MALLORY: Person = { email: 'mallory@example.com', name: 'Mallory Stranger' };

/** The token the shared credential holds. */
export const SHARED_TOKEN = 'harbor-shared-token-0123456789';

/** An admin user of the store whose sign-in asks for a one-time code. */
export const ADMIN = { username: 'grace.admin', password: 'Correct-Horse-9', code: '123456' } as const;

/** A store on Adobe Commerce as a Cloud Service. Nothing is ever sent to it. */
export const CLOUD = 'https://na1.api.commerce.adobe.com/invented-tenant';
