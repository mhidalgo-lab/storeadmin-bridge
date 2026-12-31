// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { riskyContent } from '../src/tools/risky-content.ts';

const SCRIPT = 'a script';
const FRAME = 'a frame or embedded object';
const HANDLER = 'an event handler';
const DIRECTIVE = 'a template directive ({{...}})';

describe('riskyContent', () => {
  it.each<[string, string]>([
    ['<script>x()</script>', SCRIPT],
    ['<SCRIPT SRC=//example.com/a.js>', SCRIPT],
    ['<script\ntype="text/x-magento-init">{}</script>', SCRIPT],
    ['<svg><script href="a.js"/></svg>', SCRIPT],
    ['<IFrame src="https://example.com"></iframe>', FRAME],
    ['<object data=a.swf>', FRAME],
    ['<div srcdoc="&lt;p&gt;">', FRAME],
    ['<img src=x onerror=alert(1)>', HANDLER],
    ['<img src="x"onerror="a()">', HANDLER],
    ['<svg/onload=a()>', HANDLER],
    ['<img x/onload=a()>', HANDLER],
    ['<p\nONCLICK\n=\n"a()">x</p>', HANDLER],
    ['<svg><set attributeName="onmouseover" to="a()"/></svg>', HANDLER],
    ['<a href="javascript:a()">x</a>', SCRIPT],
    ['<a href="  JaVaScRiPt:a()">x</a>', SCRIPT],
    ['<a href=javascript:a()>x</a>', SCRIPT],
    ['<a href="java\nscr\tipt:a()">x</a>', SCRIPT],
    ['<a href="&#106;avascript&colon;a()">x</a>', SCRIPT],
    ['<a href="&#x6A&#x61vascript:a()">x</a>', SCRIPT],
    ['<a href="data:text/html;base64,AAAA">x</a>', SCRIPT],
    ['<div data-mage-init=\'{"a":{}}\'>', SCRIPT],
    ['{{widget type="X"}}', DIRECTIVE],
    ['{{config\npath="a/b"}}', DIRECTIVE],
  ])('names what is new in %j', (html, words) => {
    expect(riskyContent('<p>old</p>', `<p>old</p>${html}`)).toContain(words);
  });

  it.each([
    '<p>Read about JavaScript and its good parts. Turn on the lamp = light.</p>',
    '<a href="https://example.com/?online=1">online</a>',
    '<style>p { color: red }</style><img src="a.png" alt="scripts and frames">',
    'A single { brace } and {one}',
    'online = true, on sale = good',
  ])('has nothing to say about %j', (html) => {
    expect(riskyContent('', html)).toEqual([]);
  });

  const OLD =
    '<p onclick="a()">{{media url="a.png"}}</p><iframe title="a>b" src="one"></iframe><script>x()</script>';

  it('is silent about what was there, also when other text changes', () => {
    expect(riskyContent(OLD, OLD.replace('</p>', ' more</p>'))).toEqual([]);
    expect(riskyContent(OLD, '<p>all gone</p>')).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['a()', 'steal()', HANDLER],
    ['a.png', 'b.png?x', DIRECTIVE],
    ['src="one"', 'src="two"', FRAME],
    ['x()', 'y()', SCRIPT],
  ])('sees a change from %s to %s inside what was there', (from, to, words) => {
    expect(riskyContent(OLD, OLD.replace(from, to))).toContain(words);
  });

  it('sees what only stops being commented out or escaped', () => {
    expect(riskyContent('<!--<script>x()</script>-->', '<script>x()</script>')).toContain(SCRIPT);
    expect(riskyContent('&lt;script&gt;x()&lt;/script&gt;', '<script>x()</script>')).toContain(SCRIPT);
  });

  it('sees a second copy', () => {
    expect(riskyContent('<p onclick="a()">', '<p onclick="a()"><b onclick="a()">')).toEqual([HANDLER]);
  });
});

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
    expect(riskyContent(before, '<p>{{media url="b.png"}}</p>')).toEqual([]);
    expect(riskyContent(before, '<p>{{block id="b"}}</p>')).toEqual([DIRECTIVE]);
    expect(riskyContent(before, '<script>two()</script>')).toEqual([SCRIPT]);
    // A second copy is new too.
    expect(riskyContent(before, `${before}<script>one()</script>`)).toEqual([SCRIPT]);
  });
});

const LEADS = 'a form, a redirect, a base address or an outside style sheet';

describe('what was once missed', () => {
  it.each<[string, string, string]>([
    ['', '<a href="&#0000000106;avascript:a()">', SCRIPT],
    ['', '<a href="&#x000000006A;avascript:a()">', SCRIPT],
    ['', '<base href="//x.example/">', LEADS],
    ['', '<meta http-equiv="refresh" content="0;url=https://x.example/">', LEADS],
    ['', '<form action="https://x.example/p">', LEADS],
    ['', '<link rel=stylesheet href=//x.example/a.css>', LEADS],
    ['', '<button formaction="//x.example">', LEADS],
    ['', '<div x-init="a()">', HANDLER],
    ['<div x-data>', '<div x-data><img :src="a()">', HANDLER],
    ['', "<style>@import 'https://x.example/a.css'</style>", LEADS],
    ['', '<p>a="b</p><a href="data:text/html,x">', SCRIPT],
    ['', '<div @click="a()">', HANDLER],
    ['Hello x onerror=a()', '<img src=y Hello x onerror=a()', HANDLER],
    ['<a href="javascript:a>0;ok()">', '<a href="javascript:a>0;steal()">', SCRIPT],
    ['<a href="javascript:go(\'ok\')">', '<a href="javascript:go(\'//x.example\')">', SCRIPT],
    ['<body onload=a()>', '<body onload=a()\u00A0;steal()>', HANDLER],
    ['<!-- <img src=x onerror=a()> -->', '<!-- --!><img src=x onerror=a()> -->', HANDLER],
    ['<!-- <img src=x onerror=a()> -->', '<!--> <img src=x onerror=a()> -->', HANDLER],
  ])('%j to %j', (before, after, words) => {
    expect(riskyContent(before, after)).toContain(words);
  });

  it.each([
    `<a x=${' '.repeat(99_000)}`,
    '<iframe '.repeat(12_000),
    '<!--'.repeat(25_000),
    '='.repeat(100_000),
    `<a x${' ='.repeat(50_000)}`,
    '&#0'.repeat(33_000),
    `&#${'0'.repeat(99_000)}`,
    'x onabc '.repeat(12_000),
    '{{'.repeat(50_000),
    '<a attributeName="href '.repeat(4_000),
    `<set attributeName=${' '.repeat(99_000)}`,
    `<set attributeName="${' '.repeat(99_000)}`,
    '@import '.repeat(12_000),
    `<p on${'a'.repeat(99_000)}`,
    `<p :${'a'.repeat(99_000)}`,
    `<p onload${' '.repeat(99_000)}`,
    ' :a'.repeat(33_000),
    'javascript'.repeat(10_000),
  ])('reads a hostile text in a moment', (text) => {
    const started = performance.now();
    riskyContent('', text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
