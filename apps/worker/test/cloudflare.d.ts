// SPDX-License-Identifier: Apache-2.0
// The one workerd module the tests use, typed by hand: the full Workers type package clashes with the DOM and Node
// types that the shared suites compile against.
declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
}
