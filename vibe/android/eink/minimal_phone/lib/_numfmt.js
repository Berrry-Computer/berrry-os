// _numfmt.js -- Excel number formats, the common subset: General, 0 / 0.00,
// #,##0, currency and literal prefixes, %, E+, up to four ;-sections,
// [Red]/[$$-409] brackets, and dates/times (y m d h s AM/PM, [h]). Anything
// else falls back to General, which still shows the right number.
//
//   format(value, code)   -> display string
//   BUILTIN[id]            the implied codes for xlsx/xls numFmtId 0..49
//   isDate(code)

var F = require('_formula');

var BUILTIN = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%',
  11: '0.00E+00', 12: '# ?/?', 13: '# ??/??', 14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm',
  17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss',
  22: 'm/d/yyyy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;(#,##0)', 39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;(#,##0.00)', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@'
};

var MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
           'September', 'October', 'November', 'December'];
var WDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Split on ';' outside quotes and brackets.
function sections(code) {
  var out = [], cur = '', q = false, b = false;
  for (var i = 0; i < code.length; i++) {
    var c = code[i];
    if (c === '\\' && !q) { cur += c + (code[i + 1] || ''); i++; continue; }
    if (c === '"') q = !q;
    else if (!q && c === '[') b = true;
    else if (!q && c === ']') b = false;
    if (c === ';' && !q && !b) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// Strip quotes/escapes/brackets to literal text, keeping placeholders. Returns
// [{lit: 'text'} | {ph: 'char'}] so date and number passes share it.
function lex(sec) {
  var out = [], i = 0;
  while (i < sec.length) {
    var c = sec[i];
    if (c === '"') { var j = sec.indexOf('"', i + 1); if (j < 0) j = sec.length; out.push({ lit: sec.slice(i + 1, j) }); i = j + 1; continue; }
    if (c === '\\') { out.push({ lit: sec[i + 1] || '' }); i += 2; continue; }
    if (c === '[') {
      var k = sec.indexOf(']', i), inner = sec.slice(i + 1, k < 0 ? sec.length : k);
      var cur = /^\$([^-\]]*)/.exec(inner);
      if (cur) out.push({ lit: cur[1] });
      else if (/^(h+|m+|s+)$/i.test(inner)) out.push({ ph: '[' + inner.toLowerCase() + ']' });
      i = k < 0 ? sec.length : k + 1; continue;
    }
    if (c === '_') { out.push({ lit: ' ' }); i += 2; continue; }  // _x: a space as wide as x
    if (c === '*') { i += 2; continue; }                          // *x: fill; no room for it
    out.push({ ph: c }); i++;
  }
  return out;
}

function isDateSec(sec) {
  var toks = lex(sec);
  for (var i = 0; i < toks.length; i++) if (toks[i].ph && /^[ymdhsYMDHS]$|^\[/.test(toks[i].ph)) return true;
  return false;
}

function isDate(code) {
  if (!code || code === 'General') return false;
  return isDateSec(sections(code)[0]);
}

function pad(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; }

function formatDate(v, sec) {
  var ampm = /AM\/PM|A\/P/i.test(sec);
  var toks = lex(sec.replace(/AM\/PM/gi, '\u0001').replace(/A\/P/gi, '\u0001')), out = '', t = F.fromSerial(v);
  // Group runs of the same letter: yyyy, mm, dd ...
  var runs = [];
  for (var i = 0; i < toks.length; i++) {
    var tk = toks[i];
    if (tk.ph && /^[ymdhsYMDHS]$/.test(tk.ph)) {
      var ch = tk.ph.toLowerCase(), last = runs[runs.length - 1];
      if (last && last.ch === ch && last.adj) last.n++;
      else runs.push({ ch: ch, n: 1, adj: true });
    } else if (tk.ph === '[h]') {
      runs.push({ ch: '[h]', n: 1 });
    } else if (tk.ph === '\u0001') {
      runs.push({ ampm: true });
    } else {
      if (runs.length) runs[runs.length - 1].adj = false;
      runs.push({ lit: tk.lit != null ? tk.lit : tk.ph });
    }
  }
  // m means minutes right after h or right before s.
  for (var r = 0; r < runs.length; r++) {
    if (runs[r].ch !== 'm') continue;
    var prev = null, next = null, p;
    for (p = r - 1; p >= 0; p--) if (runs[p].ch) { prev = runs[p]; break; }
    for (p = r + 1; p < runs.length; p++) if (runs[p].ch) { next = runs[p]; break; }
    if ((prev && prev.ch === 'h') || (next && next.ch === 's')) runs[r].min = true;
  }
  var H = t.H;
  for (var q = 0; q < runs.length; q++) {
    var x = runs[q];
    if (x.lit != null) { out += x.lit; continue; }
    if (x.ampm) { out += t.H < 12 ? 'AM' : 'PM'; continue; }
    if (x.ch === '[h]') { out += Math.floor(v * 24); continue; }
    switch (x.ch) {
      case 'y': out += x.n <= 2 ? pad(t.y % 100, 2) : t.y; break;
      case 'm':
        if (x.min) out += x.n >= 2 ? pad(t.M, 2) : t.M;
        else out += x.n === 1 ? t.m : x.n === 2 ? pad(t.m, 2) : x.n === 3 ? MON[t.m - 1].slice(0, 3) : x.n === 5 ? MON[t.m - 1][0] : MON[t.m - 1];
        break;
      case 'd': out += x.n === 1 ? t.d : x.n === 2 ? pad(t.d, 2) : x.n === 3 ? WDAY[t.wd].slice(0, 3) : WDAY[t.wd]; break;
      case 'h': H = ampm ? (t.H % 12 || 12) : t.H; out += x.n >= 2 ? pad(H, 2) : H; break;
      case 's': out += x.n >= 2 ? pad(t.S, 2) : t.S; break;
    }
  }
  return out;
}

function group(s) { return s.replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

function formatNumber(v, sec) {
  var toks = lex(sec), pre = '', post = '', core = '', state = 0;
  for (var i = 0; i < toks.length; i++) {
    var tk = toks[i], ph = tk.ph;
    var isCore = ph != null && /[0#?.,Ee+\-]/.test(ph) && (state < 2) &&
                 !(state === 0 && /[,+\-]/.test(ph)) && !(ph === '-' && !/E$/i.test(core));
    if (ph != null && /[0#?.]/.test(ph)) { state = 1; core += ph; continue; }
    if (state === 1 && isCore) { core += ph; continue; }
    if (state === 1) state = 2;
    var lit = tk.lit != null ? tk.lit : ph;
    if (lit === '%') { if (state === 0) pre += '%'; else post += '%'; v *= 100; continue; }
    if (state === 0) pre += lit; else post += lit;
  }
  if (!core) return pre + post;
  var exp = /E[+-]/i.exec(core);
  if (exp) {
    var mant = core.slice(0, exp.index), dp = (mant.split('.')[1] || '').length;
    var s = Math.abs(v).toExponential(dp).split('e');
    var e = parseInt(s[1], 10), ed = core.slice(exp.index + 2).length;
    return pre + s[0] + 'E' + (e < 0 ? '-' : '+') + pad(Math.abs(e), ed) + post;
  }
  var parts = core.split('.'), intP = parts[0], decP = parts[1] || '';
  var commas = intP.indexOf(',') >= 0;
  var minInt = (intP.replace(/[^0]/g, '')).length, dec = decP.replace(/[^0#?]/g, '').length;
  var minDec = decP.replace(/[^0]/g, '').length;
  var fixed = Math.abs(v).toFixed(dec), ip = fixed.split('.')[0], fp = fixed.split('.')[1] || '';
  while (fp.length > minDec && fp.slice(-1) === '0') fp = fp.slice(0, -1);
  if (ip === '0' && minInt === 0) ip = '';
  while (ip.length < minInt) ip = '0' + ip;
  if (commas) ip = group(ip);
  return pre + ip + (fp || decP.indexOf('0') >= 0 || (dec && fp) ? '.' + fp : (core.indexOf('.') >= 0 && !dec ? '.' : '')) + post;
}

function format(v, code) {
  if (v == null) return '';
  if (F.isErr(v)) return v.err;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (code == null || code === '' || /^general$/i.test(code)) return F.general(v);
  var secs = sections(code);
  if (typeof v === 'string') {
    var ts = secs[3] != null ? secs[3] : (secs.length === 1 && secs[0].indexOf('@') >= 0 ? secs[0] : null);
    if (ts == null) return v;
    return lex(ts).map(function (t) { return t.lit != null ? t.lit : t.ph === '@' ? v : t.ph; }).join('');
  }
  if (typeof v !== 'number') return String(v);
  var sec = secs[0], neg = v < 0;
  if (v < 0 && secs.length > 1) sec = secs[1];
  else if (v === 0 && secs.length > 2) sec = secs[2];
  if (/^\s*general\s*$/i.test(sec)) return F.general(neg && secs.length > 1 ? -v : v);
  if (sec.indexOf('?/?') >= 0) return F.general(v);
  try {
    if (isDateSec(sec)) return v < 0 ? '#####' : formatDate(v, sec);
    var s = formatNumber(Math.abs(v), sec);
    return neg && secs.length === 1 ? '-' + s : s;
  } catch (e) {
    return F.general(v);
  }
}

module.exports = { format: format, isDate: isDate, BUILTIN: BUILTIN };
