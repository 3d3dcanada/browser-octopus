// The answer renderer: real Markdown, and nothing from the text can become a tag, a handler or a script link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { markdown } from '../extension/lib/markdown.js';

// Every tag the renderer may make; anything else in the output is a failure.
const ALLOWED = new Set(['p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'a', 'h3', 'h4', 'h5', 'h6', 'hr', 'blockquote', 'ul', 'ol', 'li', 'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
function tagsOf(html) {
  return [...html.matchAll(/<\/?([a-z0-9]+)([^>]*)>/gi)].map(m => ({ tag: m[1].toLowerCase(), attrs: m[2] }));
}
function safe(html) {
  for (const { tag, attrs } of tagsOf(html)) {
    assert.ok(ALLOWED.has(tag), `tag <${tag}> in ${html}`);
    const names = [...attrs.matchAll(/\s([a-z-]+)="[^"]*"/gi)].map(m => m[1].toLowerCase());
    assert.equal(attrs.replace(/\s([a-z-]+)="[^"]*"/gi, '').trim(), '', `stray attribute text in <${tag}${attrs}>`);
    for (const n of names) assert.ok(['href', 'target', 'rel', 'style', 'start', 'class'].includes(n), `attribute ${n} in ${html}`);
    const href = attrs.match(/href="([^"]*)"/);
    if (href) assert.match(href[1], /^(https?:\/\/|mailto:)/, href[1]);
    const style = attrs.match(/style="([^"]*)"/);
    if (style) assert.match(style[1], /^text-align:(center|right)$/);
  }
}

test('a normal answer: headings, lists, a table, a quote, code and links', () => {
  const h = markdown('# Prices\n\nThree shops:\n\n1. **Shop A** $24\n2. Shop B $27\n   - ships free\n3. Shop C\n\n| Shop | Price |\n|---|--:|\n| A | $24 |\n| B | $27 |\n\n> Prices include tax.\n\nRun `npm test`, see https://3d3d.ca/ and [the docs](https://example.com/a?b=1&c=2).\n\n```\nconst x = 1 < 2;\n```');
  safe(h);
  assert.match(h, /<h3>Prices<\/h3>/);
  assert.match(h, /<ol><li><strong>Shop A<\/strong> \$24<\/li><li>Shop B \$27<ul><li>ships free<\/li><\/ul><\/li><li>Shop C<\/li><\/ol>/);
  assert.match(h, /<th>Shop<\/th><th style="text-align:right">Price<\/th>/);
  assert.match(h, /<td>B<\/td><td style="text-align:right">\$27<\/td>/);
  assert.match(h, /<blockquote><p>Prices include tax\.<\/p><\/blockquote>/);
  assert.match(h, /<code>npm test<\/code>/);
  assert.match(h, /<a href="https:\/\/3d3d\.ca\/"[^>]*>https:\/\/3d3d\.ca\/<\/a>/);
  assert.match(h, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2"[^>]*>the docs<\/a>/);
  assert.match(h, /<pre><code>const x = 1 &lt; 2;<\/code><\/pre>/);
});

test('hostile text stays text: tags, handlers, script links, broken quotes', () => {
  const attacks = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[click](JaVaScRiPt:alert(1))',
    '[x](data:text/html,<script>alert(1)</script>)',
    '[x](https://a.com" onmouseover="alert(1))',
    'https://a.com/"onmouseover="alert(1)"',
    '![pic](https://evil.example/track.png)',
    '| a | b |\n|---|---|\n| <svg onload=alert(1)> | x |',
    '> <iframe src="https://evil.example">',
    '```\n</code></pre><script>alert(1)</script>\n```',
    '**<b onclick=x>bold</b>**',
    '# <style>body{display:none}</style>',
    '- [a](https://ok.example) <a href="javascript:x">b</a>',
    '`</code><script>x</script>`',
  ];
  for (const a of attacks) {
    const h = markdown(a);
    safe(h);
    assert.doesNotMatch(h, /<(script|img|svg|iframe|style|b )/i, a);
    assert.doesNotMatch(h, /href="(javascript|data):/i, a);
  }
  assert.doesNotMatch(markdown('![pic](https://evil.example/track.png)'), /<img/);
});

test('empty and odd input does not throw', () => {
  for (const x of ['', null, undefined, '\n\n', '|', '---', '1.', '> ', '```']) assert.equal(typeof markdown(x), 'string');
});
