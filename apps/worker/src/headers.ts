// SPDX-License-Identifier: Apache-2.0
// Headers of the answers the Worker gives itself, before the app (which sets its own on everything else). Browsers
// ignore HSTS over plain http, so it is sent always.

export const OWN_ANSWER_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-frame-options': 'DENY',
});
