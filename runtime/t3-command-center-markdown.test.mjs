import test from 'node:test';
import assert from 'node:assert/strict';
import {markdown, plainMarkdown, replySections} from '../command-center/public/markdown.js';

// Minimal DOM contract shared by these tests. No HTML parsing or network.
function render(t, source) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.style = {}; }
    append(...items) { this.children.push(...items); }
    get textContent() { return this.children.map(c => c.textContent ?? c).join(''); }
    all(tag) { return [this, ...this.children.flatMap(c => c.all?.(tag) ?? [])].filter(c => c.tag === tag); }
  }
  const prev = globalThis.document;
  globalThis.document = {createElement: tag => new Element(tag)};
  t.after(() => { if (prev) globalThis.document = prev; else delete globalThis.document; });
  return markdown(source);
}

test('Chat progress formats headings, nested lists, literal identifiers and thread links', t => {
  const body = '### 1. Progress\n\n- **`ABC-123`** [row\\_version](t3-thread://v2/example/topic)\n  - [x] ready\n  - [ ] later';
  const card = render(t, body);
  assert.equal(card.all('h3')[0].textContent, '1. Progress');
  assert.equal(card.all('li').length, 3);
  assert.equal(card.all('strong')[0].all('code')[0].textContent, 'ABC-123');
  assert.equal(card.all('a')[0].href, 't3-thread://v2/example/topic');
  assert.match(card.textContent, /☑ ready☐ later/);
  assert.equal(plainMarkdown(body), '1. Progress ABC-123 row_version ready later');
});

test('Replies keep tables, code and quotes intact under standalone bold lines and headings', t => {
  const body = 'Intro\n**First**\nA **bold** word\n**Next**\n~~~\n### literal\n~~~\n\n### Results\n> check\n\n| Metric | Value |\n| --- | ---: |\n| time | 2 ms |';
  const parts = replySections(body);
  assert.deepEqual(parts.map(p => p.heading && plainMarkdown([p.heading])), [undefined, 'First', 'Next', 'Results']);
  assert.equal(plainMarkdown(parts[1].body), 'A bold word');
  const card = render(t, parts.flatMap(p => p.body));
  assert.equal(card.all('pre')[0].textContent, '### literal');
  assert.equal(card.all('blockquote')[0].textContent, 'check');
  assert.equal(card.all('th')[1].textContent, 'Value');
  assert.equal(card.all('td')[1].style.textAlign, 'right');
  assert.equal(card.all('td')[1].textContent, '2 ms');
});

test('Prose keeps local links, raw tags and remote image references inert', t => {
  const card = render(t, '3. [docs](https://example.org/doc?a=1&amp;b=2)\n4. [local](file:///demo) [path](/notes) ![plot](https://example.org/chart.png) <b>label</b>');
  assert.equal(card.all('ol')[0].start, 3);
  assert.deepEqual(card.all('a').map(a => a.href), ['https://example.org/doc?a=1&b=2']);
  assert.equal(card.all('a')[0].rel, 'noopener noreferrer');
  assert.match(card.textContent, /local path plot <b>label<\/b>/);
  assert.equal(card.all('img').length + card.all('b').length, 0);
});

test('Warnings and numeric ranges remain readable in replies and their previews', t => {
  const warning = '[注意]: 不要发布';
  const ranges = 'p95 100~200 ms，p99 200~400 ms';
  const body = [warning, ranges, '~~retired~~ [report][ref]', '[ref]: https://example.org/report'].join('\n\n');
  const card = render(t, body);
  assert.ok(card.textContent.includes(warning));
  assert.ok(card.textContent.includes(ranges));
  assert.equal(plainMarkdown(body), warning + ' ' + ranges + ' retired report');
  assert.deepEqual(card.all('del').map(n => n.textContent), ['retired']);
  assert.equal(card.all('a')[0].href, 'https://example.org/report');
});
