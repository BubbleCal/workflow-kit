// Use a local lexer, then construct a small, fixed vocabulary of DOM nodes.
// No HTML parser, remote images, user-defined attributes or generated markup.
import {Lexer, Tokenizer} from './vendor/marked.esm.js';

// A bracketed warning is not a reference, and two numeric ranges do
// not imply deletion. Use explicit links and double tildes for those.
class MessageTokenizer extends Tokenizer {
  def(src) {
    const token = super.def(src);
    if (token && linkTarget(token.href)) return token;
  }
  del(src, ...context) {
    if (src.startsWith('~~')) return super.del(src, ...context);
  }
}

export function blocks(source) {
  const input = String(source ?? '');
  try {
    return Lexer.lex(input, {gfm: true, breaks: true, tokenizer: new MessageTokenizer()}).filter(t => t.type !== 'space');
  } catch {
    return [{type: 'text', text: input}];
  }
}

function entities(s) {
  const named = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0'};
  return s.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-fA-F]+);/g, (raw, code) => {
    if (code in named) return named[code];
    const n = code.startsWith('#x') ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw;
  });
}

function linkTarget(value) {
  const href = entities(String(value ?? '')).trim();
  if (/^t3-thread:\/\/v2\/[^/?#\s]+\/[^/?#\s]+$/.test(href)) return href;
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (!url.username && !url.password && ['https:', 'http:'].includes(url.protocol)) return url.href;
  } catch {}
  return null;
}

function node(tag, ...children) {
  const element = document.createElement(tag);
  element.append(...children);
  return element;
}

function table(token) {
  const grid = node('table');
  const row = (cells, tag) => node('tr', ...cells.map(cell => {
    const td = node(tag, ...nodes(cell.tokens));
    if (tag === 'th') td.scope = 'col';
    if (cell.align) td.style.textAlign = cell.align;
    return td;
  }));
  grid.append(node('thead', row(token.header, 'th')), node('tbody', ...token.rows.map(r => row(r, 'td'))));
  const wrap = node('div', grid);
  wrap.className = 'md-table';
  wrap.tabIndex = 0;
  return wrap;
}

function nodes(tokens, links = true) {
  return tokens.map(t => {
    const children = () => nodes(t.tokens || [], links);
    switch (t.type) {
      case 'space': case 'def': return '';
      case 'paragraph': return node('p', ...children());
      case 'heading': return node('h' + Math.max(2, Math.min(6, t.depth)), ...children());
      case 'strong': case 'em': case 'del': case 'blockquote': return node(t.type, ...children());
      case 'hr': case 'br': return node(t.type);
      case 'codespan': {
        const code = node('code', t.text);
        if (t.text.length <= 18) code.className = 'md-short';
        return code;
      }
      case 'code': return node('pre', node('code', t.text));
      case 'list': {
        const list = node(t.ordered ? 'ol' : 'ul', ...nodes(t.items, links));
        if (t.ordered && Number.isInteger(t.start)) list.start = t.start;
        return list;
      }
      case 'list_item': return node('li', ...children());
      case 'checkbox': return t.checked ? '☑ ' : '☐ ';
      case 'table': return table(t);
      case 'link': {
        const href = links && linkTarget(t.href);
        const label = nodes(t.tokens || [], false);
        if (!href) return node('span', ...label);
        const a = node('a', ...label);
        a.href = href;
        a.title = t.title || href;
        if (!href.startsWith('t3-thread:')) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        return a;
      }
      case 'image': return t.text || '';
      case 'text': return t.tokens ? node('span', ...children()) : entities(t.text);
      case 'escape': case 'html': return t.text;
      default: return t.raw ?? '';
    }
  });
}

export function markdown(source, className = '') {
  const tokens = Array.isArray(source) ? source : blocks(source);
  const wrap = node('div', ...nodes(tokens));
  wrap.className = ('md ' + className).trim();
  return wrap;
}

// Summaries and buttons must not contain other interactive elements.
export function plainMarkdown(source) {
  const tokens = Array.isArray(source) ? source : blocks(source);
  const flatten = list => list.map(t => {
    if (t.type === 'table') return [t.header, ...t.rows].map(row => row.map(c => flatten(c.tokens)).join(' · ')).join(' ');
    if (t.type === 'list') return t.items.map(item => item.tokens.map(t => flatten([t])).join(' ')).join(' ');
    if (t.type === 'br' || t.type === 'space' || t.type === 'hr') return ' ';
    if (t.tokens) return flatten(t.tokens);
    return t.type === 'text' ? entities(t.text) : (t.text ?? '');
  }).join('');
  return tokens.map(t => flatten([t])).join(' ').replace(/\s+/g, ' ').trim();
}

// Older Hub replies use standalone bold lines with a single newline.
// Split only top-level prose, never fenced examples, list items or tables.
export function replySections(source) {
  const parts = [];
  function append(token) {
    if (!parts.length) parts.push({body: []});
    parts.at(-1).body.push(token);
  }
  for (const token of blocks(source)) {
    if (token.type === 'heading') {
      parts.push({heading: token, body: []});
    } else if (token.type === 'paragraph') {
      const inline = token.tokens;
      let start = 0;
      function flush(end) {
        if (end > start) append({type: 'paragraph', tokens: inline.slice(start, end)});
      }
      for (let i = 0; i < inline.length; i++) {
        if (inline[i].type !== 'strong' || (i && inline[i-1].type !== 'br') ||
            (i+1 < inline.length && inline[i+1].type !== 'br')) continue;
        flush(i - 1);
        parts.push({heading: {type: 'paragraph', tokens: [inline[i]]}, body: []});
        start = i + 2;
      }
      flush(inline.length);
    } else append(token);
  }
  return parts;
}
