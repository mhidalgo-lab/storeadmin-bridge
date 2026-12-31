// SPDX-License-Identifier: Apache-2.0
// Where this server may send requests (ADR-0016). A store address is typed by an owner, so it is checked when saved,
// at every start and before serving: https, no private or special address, and only the named domains if any.
import { normaliseStoreUrl } from '@storeadmin-bridge/core';

export interface StoreUrlPolicy {
  /** The domain itself and everything under it. Empty: any host. */
  readonly allowedDomains: readonly string[];
  readonly allowPrivateAddresses: boolean;
  /** Tests only: loopback stores, over plain http too. */
  readonly testMode: boolean;
}

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A domain an operator allows: a lower-case DNS name, no scheme, port, path, wildcard or trailing dot. */
export const isAllowedDomain = (domain: string): boolean => DOMAIN_RE.test(domain);

function ipv4Octets(text: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (m === null) return undefined;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : undefined;
}

/** Eight 16-bit groups of an IPv6 literal (with or without brackets, optional zone and embedded IPv4). */
function ipv6Groups(host: string): number[] | undefined {
  let text = host.replace(/^\[|\]$/g, '');
  if (!text.includes(':')) return undefined;
  text = text.split('%')[0] ?? text;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail?.[1] !== undefined) {
    const o = ipv4Octets(tail[1]);
    if (o === undefined) return undefined;
    text = `${text.slice(0, text.length - tail[1].length)}${(((o[0] ?? 0) << 8) | (o[1] ?? 0)).toString(16)}:${(((o[2] ?? 0) << 8) | (o[3] ?? 0)).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parse16 = (part: string): number[] | undefined => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return undefined;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = parse16(halves[0] ?? '');
  if (head === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const rest = parse16(halves[1] ?? '');
  if (rest === undefined || head.length + rest.length > 7) return undefined;
  return [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
}

/** The IPv4 inside `::ffff:a.b.c.d`, `::a.b.c.d` and NAT64 addresses. */
function embeddedV4(groups: readonly number[]): number[] | undefined {
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const compat = groups.slice(0, 6).every((g) => g === 0) && ((groups[6] ?? 0) !== 0 || (groups[7] ?? 0) > 1);
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (!mapped && !compat && !nat64) return undefined;
  const hi = groups[6] ?? 0;
  const lo = groups[7] ?? 0;
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}

function isPrivateV4(o: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = o;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/**
 * True for an IP address that is not a public unicast address: loopback, unspecified, private, link-local (cloud
 * metadata included), CGNAT, unique-local, multicast, reserved and documentation ranges, and IPv4 inside IPv6.
 * False for anything that is not an address.
 */
export function isPrivateAddress(ip: string): boolean {
  const text = ip.trim().toLowerCase().replace(/\.$/, '');
  const v4 = ipv4Octets(text);
  if (v4 !== undefined) return isPrivateV4(v4);
  const g = ipv6Groups(text);
  if (g === undefined) return false;
  const inner = embeddedV4(g);
  if (inner !== undefined) return isPrivateV4(inner);
  const first = g[0] ?? 0;
  if (g.slice(0, 7).every((x) => x === 0) && (g[7] ?? 0) <= 1) return true; // :: and ::1
  if ((first & 0xfe00) === 0xfc00) return true; // unique local
  if ((first & 0xffc0) === 0xfe80) return true; // link local
  if ((first & 0xffc0) === 0xfec0) return true; // site local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2001 && g[1] === 0x0db8) return true; // documentation
  // Teredo, ORCHID and the rest of the protocol assignments: none is a host of the internet.
  if (first === 0x2001 && (g[1] ?? 0) < 0x0200) return true;
  if (first === 0x3fff && (g[1] ?? 0) < 0x1000) return true; // documentation
  if (first === 0x5f00) return true; // segment routing
  if (first === 0x64 && g[1] === 0xff9b) return true; // NAT64 of a local network
  if (g.slice(0, 4).every((x) => x === 0)) return true; // reserved, IPv4-translated among them
  if (first === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true; // discard
  if (first === 0x2002)
    return isPrivateV4([(g[1] ?? 0) >> 8, (g[1] ?? 0) & 255, (g[2] ?? 0) >> 8, (g[2] ?? 0) & 255]); // 6to4
  return false;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const g = ipv6Groups(host);
  if (g !== undefined) {
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
    return embeddedV4(g)?.[0] === 127;
  }
  return ipv4Octets(host)?.[0] === 127;
}

/** Why this server may not call this address (empty: it may). Messages never repeat the address. */
export function storeUrlProblems(url: string, policy: StoreUrlPolicy): string[] {
  const normal = normaliseStoreUrl(url);
  // In test mode a loopback address may be written in any of its forms.
  if ('problem' in normal) return [`the store address ${normal.problem}`];
  const u = new URL(normal.url);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (isLoopbackHost(host))
    return policy.testMode ? [] : ['the store address is on this computer, which only test mode allows'];
  if (u.protocol !== 'https:') return ['the store address must start with https://'];
  const literal = host.startsWith('[') || ipv4Octets(host) !== undefined;
  if (literal && isPrivateAddress(host))
    return policy.allowPrivateAddresses ? [] : ['the store address is a private or special address'];
  const { allowedDomains } = policy;
  if (allowedDomains.length > 0 && !allowedDomains.some((d) => host === d || host.endsWith(`.${d}`)))
    return ['the store host is not under an allowed domain (SAB_ALLOWED_STORE_DOMAINS)'];
  return [];
}
