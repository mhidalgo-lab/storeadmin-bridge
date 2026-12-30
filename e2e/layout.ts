// SPDX-License-Identifier: Apache-2.0
// What every page must be, checked on the page as it is: no sideways scroll at 360 px, labels, one heading order,
// nothing inline, readable colours in light and dark, and a focus that can be seen. The page is not loaded again.
import { expect, type Page } from '@playwright/test';

/** Everything that is wrong in the document as shown. */
function faults(): string[] {
  const out: string[] = [];
  const root = document.documentElement;
  const name = (el: Element): string =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.className ? `.${String(el.className).split(' ')[0]}` : ''}`;
  const all = <T extends Element = HTMLElement>(selector: string): T[] => [
    ...document.querySelectorAll<T>(selector),
  ];

  if (root.scrollWidth > root.clientWidth) {
    const wide = all('main *, header *, footer *')
      .filter(
        (el) => el.getBoundingClientRect().right > root.clientWidth + 1 && !el.closest('.table-wrap, pre'),
      )
      .slice(0, 3);
    out.push(`sideways scroll: ${root.scrollWidth} px of ${root.clientWidth}: ${wide.map(name).join(', ')}`);
  }
  if (root.lang === '' || document.title === '') out.push('no language or title');
  if (all('main').length !== 1) out.push('not exactly one main');
  if (all('h1').length !== 1) out.push(`${all('h1').length} h1 headings`);
  let level = 0;
  for (const h of all('h1, h2, h3, h4, h5, h6')) {
    const next = Number(h.tagName[1]);
    if (next > level + 1) out.push(`heading level jumps from ${level} to ${next}: ${h.textContent}`);
    level = next;
  }
  for (const c of all<HTMLInputElement>('input:not([type=hidden]), select, textarea:not([hidden])'))
    if (!c.labels?.length && !c.getAttribute('aria-label') && !c.getAttribute('aria-labelledby'))
      out.push(`control without a label: ${name(c)} ${c.getAttribute('name')}`);
  for (const b of all('button:not([hidden]), a[href]'))
    if (!b.textContent?.trim() && !b.getAttribute('aria-label')) out.push(`no text: ${name(b)}`);
  const ids = all('[id]').map((el) => el.id);
  for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) out.push(`id used twice: ${id}`);
  if (all('style, [style], script:not([src])').length > 0) out.push('inline style or script');
  if (all('*').some((el) => el.getAttributeNames().some((a) => a.startsWith('on'))))
    out.push('inline handler');
  for (const form of all('form[data-confirm]'))
    if (!form.querySelector('input[type=checkbox][name=confirm][required]'))
      out.push(`dangerous form without its box: ${form.getAttribute('action')}`);
  return out;
}

/** Text below 4.5:1 (3:1 when large) against what is behind it. */
function faint(): string[] {
  const rgba = (css: string): number[] => (css.match(/[\d.]+/g) ?? []).map(Number);
  const light = ([r = 0, g = 0, b = 0]: number[]): number => {
    const [x = 0, y = 0, z = 0] = [r, g, b].map((v) =>
      v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  const behind = (el: Element | null): number[] => {
    if (el === null) return [255, 255, 255];
    const c = rgba(getComputedStyle(el).backgroundColor);
    return c.length === 3 || c[3] === 1 ? c : behind(el.parentElement);
  };
  const out = new Set<string>();
  for (const el of document.querySelectorAll<HTMLElement>('body *')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())) continue;
    if (el.closest(':disabled, [hidden], option') || el.getBoundingClientRect().bottom <= 0) continue;
    const style = getComputedStyle(el);
    const [a, b] = [light(rgba(style.color)), light(behind(el))];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = Number.parseFloat(style.fontSize);
    const least = size >= 24 || (size >= 18.6 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    if (ratio < least) out.add(`contrast ${ratio.toFixed(2)}: ${el.tagName.toLowerCase()}.${el.className}`);
  }
  return [...out];
}

/** Walks the page with the keyboard; each stop must show where it is. */
async function unseenFocus(page: Page): Promise<string[]> {
  const out: string[] = [];
  const stops = await page
    .locator('a[href], button:not([hidden]), input:not([type=hidden]), select, textarea')
    .count();
  for (let i = 0; i < Math.min(stops, 40); i++) {
    await page.keyboard.press('Tab');
    const unseen = await page.evaluate(() => {
      const el = document.activeElement;
      if (el === null || el === document.body) return null;
      const s = getComputedStyle(el);
      if (s.outlineStyle !== 'none' && Number.parseFloat(s.outlineWidth) >= 2) return null;
      return `focus cannot be seen: ${el.tagName.toLowerCase()}#${el.id}.${el.className}`;
    });
    if (unseen !== null) out.push(unseen);
  }
  return out;
}

export async function checkPage(page: Page): Promise<void> {
  const size = page.viewportSize() ?? { width: 1200, height: 800 };
  await page.setViewportSize({ width: 360, height: 800 });
  const found = await page.evaluate(faults);
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    found.push(...(await page.evaluate(faint)).map((f) => `${colorScheme}: ${f}`));
    const dark = await page.evaluate(() =>
      getComputedStyle(document.body)
        .backgroundColor.match(/\d+/g)
        ?.every((v) => Number(v) < 60),
    );
    if (dark !== (colorScheme === 'dark')) found.push(`the page does not follow the ${colorScheme} scheme`);
  }
  found.push(...(await unseenFocus(page)));
  await page.setViewportSize(size);
  expect(found, `page ${new URL(page.url()).pathname}`).toEqual([]);
}
