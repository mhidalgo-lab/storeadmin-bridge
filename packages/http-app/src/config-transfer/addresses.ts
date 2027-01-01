// SPDX-License-Identifier: Apache-2.0
// Sign-in addresses of a configuration file (ADR-0031). A new account with the address of another one in other letters
// reads like that one: what is not ASCII is written out, and a look-alike is named.

/** `a@ex<U+0430>mple.com`: nothing outside ASCII stays as a letter. */
export const shownAddress = (address: string): string =>
  address.replace(
    /[^\x20-\x7e]/gu,
    (c) => `<U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`,
  );

export const plainAscii = (address: string): boolean => shownAddress(address) === address;

// The letters and digits most often taken for others, not the whole Unicode table: this only warns.
const ALIKE: Readonly<Record<string, string>> = {
  а: 'a',
  в: 'b',
  с: 'c',
  ԁ: 'd',
  е: 'e',
  һ: 'h',
  і: 'i',
  ј: 'j',
  к: 'k',
  ӏ: 'l',
  м: 'm',
  о: 'o',
  р: 'p',
  ԛ: 'q',
  ѕ: 's',
  т: 't',
  у: 'y',
  х: 'x',
  ԝ: 'w',
  α: 'a',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  υ: 'u',
  ɑ: 'a',
  ɡ: 'g',
  ı: 'i',
  '0': 'o',
  '1': 'l',
};

/** Two addresses with one skeleton look alike. Composed and decomposed accents, and accents themselves, count not. */
export const skeleton = (address: string): string =>
  Array.from(address.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, ''), (c) => ALIKE[c] ?? c).join('');
