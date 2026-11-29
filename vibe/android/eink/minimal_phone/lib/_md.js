// _md.js -- Markdown for app.doc: a block parser that keeps each block's
// source lines (so an edit replaces exactly those lines and an agent can be
// told "lines 7-9"), inline runs for drawing, and a block diff for the
// "changed outside" marks (docs/office.md).
//
//   blocks(text) -> [{ type, src, line0, line1, ... }]
//     type: 'h' {level, text} | 'p' {text} | 'li' {ordered, n, check, indent, text}
//           | 'quote' {text} | 'code' {lang, text} | 'hr' | 'table' {rows}
//           | 'img' {alt, url}   (a line that is only ![alt](url))
//     line0/line1: 0-based first/last source line
//   runs(text) -> [{ t, b, code, link, strike }]  **bold**, __bold__, `code`, [text](url), ~~gone~~
//   replace(text, block, src) -> text       swap a block's lines (src '' deletes)
//   append(text, src) -> text
//   diff(oldBlocks, newBlocks) -> { added: {newIndex: true}, removed: [{before: newIndex, block}] }

function blocks(text) {
  var lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  var out = [], i = 0, m;
  function push(b, a, z) { b.line0 = a; b.line1 = z; b.src = lines.slice(a, z + 1).join('\n'); out.push(b); }
  while (i < lines.length) {
    var L = lines[i];
    if (/^\s*$/.test(L)) { i++; continue; }
    if ((m = /^(`{3,}|~{3,})\s*(\S*)/.exec(L))) {
      var fence = m[1], j = i + 1, body = [];
      while (j < lines.length && lines[j].indexOf(fence) !== 0) body.push(lines[j++]);
      push({ type: 'code', lang: m[2], text: body.join('\n') }, i, Math.min(j, lines.length - 1));
      i = j + 1; continue;
    }
    if ((m = /^\s*!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/.exec(L))) { push({ type: 'img', alt: m[1], url: m[2] }, i, i); i++; continue; }
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(L))) { push({ type: 'h', level: m[1].length, text: m[2] }, i, i); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(L)) { push({ type: 'hr' }, i, i); i++; continue; }
    if ((m = /^(\s*)([-*+]|(\d+)[.)])\s+(\[([ xX])\]\s+)?(.*)$/.exec(L))) {
      var k = i + 1, txt = [m[6]];
      // Lazy continuation: indented, non-list, non-blank lines.
      while (k < lines.length && /^\s{2,}\S/.test(lines[k]) && !/^\s*([-*+]|\d+[.)])\s/.test(lines[k])) txt.push(lines[k++].trim());
      push({ type: 'li', ordered: !!m[3], n: m[3] ? +m[3] : 0, check: m[4] ? m[5] !== ' ' : null,
             indent: Math.floor(m[1].replace(/\t/g, '  ').length / 2), text: txt.join(' ') }, i, k - 1);
      i = k; continue;
    }
    if (/^\s*>/.test(L)) {
      var q = i, qt = [];
      while (q < lines.length && /^\s*>/.test(lines[q])) qt.push(lines[q++].replace(/^\s*>\s?/, ''));
      push({ type: 'quote', text: qt.join(' ') }, i, q - 1);
      i = q; continue;
    }
    if (/^\s*\|.*\|\s*$/.test(L) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      var t = i, rows = [];
      while (t < lines.length && /^\s*\|.*\|\s*$/.test(lines[t])) {
        if (t !== i + 1) rows.push(lines[t].trim().replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); }));
        t++;
      }
      push({ type: 'table', rows: rows }, i, t - 1);
      i = t; continue;
    }
    var p = i, pt = [];
    while (p < lines.length && !/^\s*$/.test(lines[p]) && !/^(#{1,6}\s|`{3,}|~{3,}|\s*>|\s*([-*+]|\d+[.)])\s|\s*!\[[^\]]*\]\([^)]*\)\s*$)/.test(lines[p])) pt.push(lines[p++].trim());
    if (!pt.length) { pt.push(L.trim()); p = i + 1; }
    push({ type: 'p', text: pt.join(' ') }, i, p - 1);
    i = p;
  }
  return out;
}

function runs(text) {
  var out = [], re = /\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|\[([^\]]+)\]\(([^)]*)\)|~~([^~]+)~~|\*([^*\s][^*]*)\*/g, last = 0, m;
  text = String(text);
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ t: text.slice(last, m.index) });
    if (m[1] != null || m[2] != null) out.push({ t: m[1] != null ? m[1] : m[2], b: true });
    else if (m[3] != null) out.push({ t: m[3], code: true });
    else if (m[4] != null) out.push({ t: m[4], link: m[5] });
    else if (m[6] != null) out.push({ t: m[6], strike: true });
    else out.push({ t: m[7] });          // *italic*: no italic face; drop the stars
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ t: text.slice(last) });
  return out;
}

function splitLines(text) {
  var lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  var trail = lines.length && lines[lines.length - 1] === '';
  if (trail) lines.pop();
  return lines;
}

// Blocks are separated by blank lines; keep exactly one around a new one.
function replace(text, block, src) {
  var lines = splitLines(text), a = block.line0, z = block.line1;
  var repl = src === '' ? [] : String(src).replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  if (!repl.length) {
    // Deleting: also drop one blank line after (or before) so gaps do not pile up.
    if (z + 1 < lines.length && /^\s*$/.test(lines[z + 1])) z++;
    else if (a > 0 && /^\s*$/.test(lines[a - 1])) a--;
  }
  lines.splice.apply(lines, [a, z - a + 1].concat(repl));
  return lines.join('\n') + '\n';
}

function append(text, src) {
  var lines = splitLines(text);
  while (lines.length && /^\s*$/.test(lines[lines.length - 1])) lines.pop();
  var add = String(src).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  return (lines.length ? lines.join('\n') + '\n\n' : '') + add + '\n';
}

// Longest common subsequence on block sources: new blocks not in it are
// added (or changed), old ones not in it are removed (drawn struck through
// just before the new block that follows them).
function diff(a, b) {
  var n = a.length, m = b.length, i, j;
  var dp = [];
  for (i = 0; i <= n; i++) { dp.push(new Int32Array(m + 1)); }
  for (i = n - 1; i >= 0; i--) for (j = m - 1; j >= 0; j--)
    dp[i][j] = a[i].src === b[j].src ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  var added = {}, removed = [];
  i = 0; j = 0;
  while (i < n && j < m) {
    if (a[i].src === b[j].src) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { removed.push({ before: j, block: a[i] }); i++; }
    else { added[j] = true; j++; }
  }
  for (; i < n; i++) removed.push({ before: m, block: a[i] });
  for (; j < m; j++) added[j] = true;
  return { added: added, removed: removed };
}

module.exports = { blocks: blocks, runs: runs, replace: replace, append: append, diff: diff };
