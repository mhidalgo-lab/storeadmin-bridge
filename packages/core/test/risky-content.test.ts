// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { riskyContent } from '../src/tools/risky-content.ts';

const SCRIPT = 'a script';
const FRAME = 'a frame or embedded object';
const HANDLER = 'an event handler';
const DIRECTIVE = 'a template directive ({{...}})';

describe('what a new text brings that can act', () => {
  it.each<[string, string[]]>([
    ['<p>Plain <b>text</b> about a mug, on sale = good.</p>', []],
    ['<script>alert(1)</script>', [SCRIPT]],
    ['<SCRIPT src=//x.example/a.js>', [SCRIPT]],
    ['<a href="javascript:alert(1)">x</a>', [SCRIPT]],
    ['<a href="jav&#x61;script&colon;alert(1)">x</a>', [SCRIPT]],
    ['<a href="java\nscript:alert(1)">x</a>', [SCRIPT]],
    ['<iframe src="https://x.example"></iframe>', [FRAME]],
    ['<object data=x></object>', [FRAME]],
    ['<img src=x onerror=alert(1)>', [HANDLER]],
    ['<svg/onload="go()">', [HANDLER]],
    ['<p>{{block id="footer"}}</p>', [DIRECTIVE]],
    ['{{unclosed', [DIRECTIVE]],
    ['<img onload=a()> {{var x}}', [HANDLER, DIRECTIVE]],
  ])('%j', (text, expected) => {
    expect(riskyContent('', text)).toEqual(expected);
  });

  it('counts only what was not there before', () => {
    const before = '<p>{{media url="a.png"}}</p><script>one()</script>';
    expect(riskyContent(before, `${before}<p>more</p>`)).toEqual([]);
    expect(riskyContent(before, '<p>{{media url="a.png"}}</p>')).toEqual([]);
    expect(riskyContent(before, '<p>{{media url="b.png"}}</p>')).toEqual([DIRECTIVE]);
    expect(riskyContent(before, '<script>two()</script>')).toEqual([SCRIPT]);
    // A second copy is new too.
    expect(riskyContent(before, `${before}<script>one()</script>`)).toEqual([SCRIPT]);
  });
});
