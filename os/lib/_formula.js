// _formula.js -- spreadsheet formulas: parser, evaluator and the v1 function
// set (the ~40 functions most real sheets use; docs/office.md "Formulas").
//
//   parse(src)               'SUM(A1:A3)*2' (no leading '=') -> AST; throws
//                            {err:'#NAME?'|'#ERROR!', msg} on bad input
//   evaluate(ast, ctx)       -> number | string | boolean | null | {err}
//                            ctx.cell(sheet, r, c) -> value (sheet null = own)
//                            ctx.rows(sheet) -> used row count (for A:A)
//                            ctx.now() -> Date (optional)
//   supported(name)          true if FN has it
//   addr(r, c) / parseAddr('B4') / colName(c) / colIndex('AB')   (0-based)
//   serial(date) / fromSerial(n)   Excel date serials (1900 system)
//   general(v)               a value as Excel's General format shows it
//
// Errors are values ({err:'#DIV/0!'}); inside evaluation they are thrown and
// caught at the top, so IFERROR can catch them and every operator propagates.

var MAXROWS = 1048576;

function E(code) { return { err: code }; }
function isErr(v) { return v != null && typeof v === 'object' && v.err != null; }

// ---- addresses ----------------------------------------------------------

function colName(c) {
  var s = '';
  c++;
  while (c > 0) { var m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - m - 1) / 26; }
  return s;
}

function colIndex(s) {
  var c = 0;
  for (var i = 0; i < s.length; i++) c = c * 26 + (s.charCodeAt(i) & 31);
  return c - 1;
}

function addr(r, c) { return colName(c) + (r + 1); }

function parseAddr(a) {
  var m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(a);
  return m ? { r: parseInt(m[2], 10) - 1, c: colIndex(m[1].toUpperCase()) } : null;
}

// ---- dates --------------------------------------------------------------

var DAY = 86400000;
var EPOCH = Date.UTC(1899, 11, 30);

// Local wall-clock date -> serial (Excel has no time zones).
function serial(d) {
  var utc = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
  return (utc - EPOCH) / DAY;
}

// Serial -> {y, m (1-12), d, wd (0=Sun), H, M, S}.
function fromSerial(n) {
  var t = new Date(EPOCH + Math.round(n * DAY));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), wd: t.getUTCDay(),
           H: t.getUTCHours(), M: t.getUTCMinutes(), S: t.getUTCSeconds() };
}

function dateSerial(y, m, d) {
  if (y < 1900) y += 1900;
  return (Date.UTC(y, m - 1, d) - EPOCH) / DAY;
}

// ---- tokenizer ----------------------------------------------------------

var ERRS = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A'];

function tokenize(src) {
  var out = [], i = 0, n = src.length, m;
  var re = {
    num: /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/,
    // [Sheet!|'Sheet'!] A1[:B2] | A:B | 1:3
    ref: /^((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+)(?![\w(])/,
    name: /^[A-Za-z_][A-Za-z0-9_.]*/
  };
  while (i < n) {
    var c = src[i], rest = src.slice(i);
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') { i++; continue; }
    if (c === '"') {
      var s = '', j = i + 1;
      for (;;) {
        if (j >= n) throw { err: '#ERROR!', msg: 'unclosed string' };
        if (src[j] === '"') { if (src[j + 1] === '"') { s += '"'; j += 2; continue; } break; }
        s += src[j++];
      }
      out.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    if (c === '#') {
      var hit = null;
      for (var k = 0; k < ERRS.length; k++) if (rest.toUpperCase().startsWith(ERRS[k])) hit = ERRS[k];
      if (!hit) throw { err: '#ERROR!', msg: 'bad error literal' };
      out.push({ t: 'err', v: hit }); i += hit.length; continue;
    }
    if ((m = re.ref.exec(rest)) && !/^[A-Za-z_][\w.]*\(/.test(rest)) {
      out.push({ t: 'ref', v: m[0] }); i += m[0].length; continue;
    }
    if ((m = re.num.exec(rest))) { out.push({ t: 'num', v: parseFloat(m[0]) }); i += m[0].length; continue; }
    if ((m = re.name.exec(rest))) {
      var up = m[0].toUpperCase();
      i += m[0].length;
      if (src[i] === '(') out.push({ t: 'fn', v: up.replace(/^_XLFN\./, '') });
      else if (up === 'TRUE' || up === 'FALSE') out.push({ t: 'bool', v: up === 'TRUE' });
      else out.push({ t: 'name', v: m[0] });
      continue;
    }
    var two = src.substr(i, 2);
    if (two === '<=' || two === '>=' || two === '<>') { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/^&=<>%(),:;'.indexOf(c) >= 0) { out.push({ t: 'op', v: c === ';' ? ',' : c }); i++; continue; }
    throw { err: '#ERROR!', msg: 'unexpected ' + c };
  }
  return out;
}

// ---- parser (precedence climbing) ---------------------------------------

function refNode(text) {
  var sheet = null, bang = text.lastIndexOf('!');
  if (bang >= 0) {
    sheet = text.slice(0, bang);
    if (sheet.charAt(0) === "'") sheet = sheet.slice(1, -1).replace(/''/g, "'");
    text = text.slice(bang + 1);
  }
  text = text.replace(/\$/g, '').toUpperCase();
  var parts = text.split(':');
  if (parts.length === 1) { var a = parseAddr(parts[0]); return { t: 'ref', sheet: sheet, r: a.r, c: a.c }; }
  var p = parts[0], q = parts[1], r1, c1, r2, c2;
  if (/^[A-Z]+$/.test(p)) { c1 = colIndex(p); c2 = colIndex(q); r1 = 0; r2 = MAXROWS - 1; }
  else if (/^\d+$/.test(p)) { r1 = +p - 1; r2 = +q - 1; c1 = 0; c2 = 16383; }
  else { var x = parseAddr(p), y = parseAddr(q); r1 = x.r; c1 = x.c; r2 = y.r; c2 = y.c; }
  return { t: 'range', sheet: sheet, r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}

var BIN = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

function parse(src) {
  var toks = tokenize(src), pos = 0;
  function peek() { return toks[pos]; }
  function isOp(v) { var t = toks[pos]; return t && t.t === 'op' && t.v === v; }
  function expect(v) { if (!isOp(v)) throw { err: '#ERROR!', msg: 'expected ' + v }; pos++; }

  function primary() {
    var t = toks[pos++];
    if (!t) throw { err: '#ERROR!', msg: 'unexpected end' };
    if (t.t === 'num') return { t: 'num', v: t.v };
    if (t.t === 'str') return { t: 'str', v: t.v };
    if (t.t === 'bool') return { t: 'bool', v: t.v };
    if (t.t === 'err') return { t: 'err', v: t.v };
    if (t.t === 'ref') return refNode(t.v);
    if (t.t === 'name') return { t: 'name', v: t.v };
    if (t.t === 'fn') {
      expect('(');
      var args = [];
      if (!isOp(')')) {
        for (;;) {
          if (isOp(',') || isOp(')')) args.push({ t: 'missing' });
          else args.push(expr(0));
          if (isOp(',')) { pos++; continue; }
          break;
        }
      }
      expect(')');
      return { t: 'fn', name: t.v, args: args };
    }
    if (t.t === 'op' && t.v === '(') { var e = expr(0); expect(')'); return e; }
    if (t.t === 'op' && (t.v === '-' || t.v === '+')) {
      var u = unary();
      return t.v === '-' ? { t: 'neg', a: u } : u;
    }
    throw { err: '#ERROR!', msg: 'unexpected ' + t.v };
  }

  // Unary minus binds tighter than ^ in Excel (-2^2 = 4); % is postfix.
  function unary() {
    var e = primary();
    while (isOp('%')) { pos++; e = { t: 'pct', a: e }; }
    return e;
  }

  function expr(minPrec) {
    var left = unary();
    for (;;) {
      var t = peek();
      if (!t || t.t !== 'op' || !BIN[t.v] || BIN[t.v] < minPrec) return left;
      var prec = BIN[t.v];
      pos++;
      var right = expr(t.v === '^' ? prec + 1 : prec + 1);
      left = { t: 'bin', op: t.v, a: left, b: right };
    }
  }

  var ast = expr(0);
  if (pos < toks.length) throw { err: '#ERROR!', msg: 'unexpected ' + toks[pos].v };
  return ast;
}

// ---- coercion -----------------------------------------------------------

function general(v) {
  if (v == null) return '';
  if (isErr(v)) return v.err;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    if (!isFinite(v)) return '#NUM!';
    if (v === Math.floor(v) && Math.abs(v) < 1e15) return String(v);
    var s = Number(v.toPrecision(15)).toString();
    return s;
  }
  return String(v);
}

function num(v) {
  if (isErr(v)) throw v;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v == null || v === '') return 0;
  var s = String(v).trim().replace(/,/g, ''), pct = false;
  if (s.slice(-1) === '%') { pct = true; s = s.slice(0, -1); }
  s = s.replace(/^\$/, '');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) throw E('#VALUE!');
  return pct ? parseFloat(s) / 100 : parseFloat(s);
}

function str(v) { if (isErr(v)) throw v; return general(v); }

function bool(v) {
  if (isErr(v)) throw v;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (v == null) return false;
  var s = String(v).toUpperCase();
  if (s === 'TRUE') return true;
  if (s === 'FALSE') return false;
  throw E('#VALUE!');
}

// Excel order: numbers < text < booleans; text compares case-insensitively.
function rank(v) { return typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : typeof v === 'boolean' ? 2 : 0; }
function cmp(a, b) {
  if (a == null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b == null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  var ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) { a = a.toLowerCase(); b = b.toLowerCase(); }
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---- ranges -------------------------------------------------------------

function Range(rows) { this.rows = rows; }
Range.prototype.each = function (fn) {
  for (var i = 0; i < this.rows.length; i++) for (var j = 0; j < this.rows[i].length; j++) fn(this.rows[i][j], i, j);
};
Range.prototype.flat = function () { var o = []; this.each(function (v) { o.push(v); }); return o; };
Range.prototype.h = function () { return this.rows.length; };
Range.prototype.w = function () { return this.rows.length ? this.rows[0].length : 0; };

function asRange(v) { return v instanceof Range ? v : new Range([[v]]); }

// ---- evaluation ---------------------------------------------------------

function ev(n, ctx) {
  switch (n.t) {
    case 'num': case 'str': case 'bool': return n.v;
    case 'err': throw E(n.v);
    case 'missing': return null;
    case 'name': throw E('#NAME?');
    case 'ref': {
      var v = ctx.cell(n.sheet, n.r, n.c);
      if (v === undefined && ctx.sheetMissing && ctx.sheetMissing(n.sheet)) throw E('#REF!');
      return v === undefined ? null : v;
    }
    case 'range': {
      var r2 = n.r2;
      if (n.r2 - n.r1 > 100000 && ctx.rows) r2 = Math.min(n.r2, n.r1 + Math.max(0, ctx.rows(n.sheet) - 1 - n.r1));
      var c2 = n.c2;
      if (n.c2 - n.c1 > 1000 && ctx.cols) c2 = Math.min(n.c2, n.c1 + Math.max(0, ctx.cols(n.sheet) - 1 - n.c1));
      var rows = [];
      for (var r = n.r1; r <= r2; r++) {
        var row = [];
        for (var c = n.c1; c <= c2; c++) { var x = ctx.cell(n.sheet, r, c); row.push(x === undefined ? null : x); }
        rows.push(row);
      }
      return new Range(rows);
    }
    case 'neg': return -num(scalar(ev(n.a, ctx)));
    case 'pct': return num(scalar(ev(n.a, ctx))) / 100;
    case 'bin': {
      var a = scalar(ev(n.a, ctx)), b = scalar(ev(n.b, ctx));
      if (isErr(a)) throw a;
      if (isErr(b)) throw b;
      switch (n.op) {
        case '+': return num(a) + num(b);
        case '-': return num(a) - num(b);
        case '*': return num(a) * num(b);
        case '/': { var d = num(b); if (d === 0) throw E('#DIV/0!'); return num(a) / d; }
        case '^': return Math.pow(num(a), num(b));
        case '&': return str(a) + str(b);
        case '=': return cmp(a, b) === 0;
        case '<>': return cmp(a, b) !== 0;
        case '<': return cmp(a, b) < 0;
        case '>': return cmp(a, b) > 0;
        case '<=': return cmp(a, b) <= 0;
        case '>=': return cmp(a, b) >= 0;
      }
      throw E('#VALUE!');
    }
    case 'fn': {
      var name = n.name;
      // Lazy ones: only the branch taken is evaluated.
      if (name === 'IF') {
        var test = bool(scalar(ev(n.args[0], ctx)));
        var br = test ? n.args[1] : n.args[2];
        if (!br) return test ? true : false;
        return br.t === 'missing' ? 0 : ev(br, ctx);
      }
      if (name === 'IFERROR' || name === 'IFNA') {
        try {
          var val = ev(n.args[0], ctx);
          if (isErr(val)) throw val;
          return val;
        } catch (e) {
          if (!isErr(e) || (name === 'IFNA' && e.err !== '#N/A')) throw e;
          return n.args[1] ? ev(n.args[1], ctx) : 0;
        }
      }
      // Error tests see the error as a value instead of propagating it.
      if (name === 'ISERROR' || name === 'ISNA' || name === 'ISERR') {
        var tv;
        try { tv = scalar(ev(n.args[0], ctx)); } catch (e) { if (!isErr(e)) throw e; tv = e; }
        if (!isErr(tv)) return false;
        return name === 'ISERROR' || (name === 'ISNA' ? tv.err === '#N/A' : tv.err !== '#N/A');
      }
      if (name === 'IFS') {
        for (var q = 0; q + 1 < n.args.length; q += 2) if (bool(scalar(ev(n.args[q], ctx)))) return ev(n.args[q + 1], ctx);
        throw E('#N/A');
      }
      if (name === 'SWITCH') {
        var sv = scalar(ev(n.args[0], ctx)), q2;
        for (q2 = 1; q2 + 1 < n.args.length; q2 += 2) if (cmp(scalar(ev(n.args[q2], ctx)), sv) === 0) return ev(n.args[q2 + 1], ctx);
        if (q2 < n.args.length) return ev(n.args[q2], ctx);   // default
        throw E('#N/A');
      }
      if (name === 'CHOOSE') {
        var ci = Math.floor(num(scalar(ev(n.args[0], ctx))));
        if (ci < 1 || ci >= n.args.length) throw E('#VALUE!');
        return ev(n.args[ci], ctx);
      }
      var f = FN[name];
      if (!f) throw E('#NAME?');
      var args = [];
      for (var i = 0; i < n.args.length; i++) args.push(ev(n.args[i], ctx));
      return f(args, ctx);
    }
  }
  throw E('#VALUE!');
}

// A range used where one value is wanted: a 1x1 range is its value.
function scalar(v) {
  if (v instanceof Range) {
    if (v.h() === 1 && v.w() === 1) return v.rows[0][0];
    throw E('#VALUE!');
  }
  return v;
}

function evaluate(ast, ctx) {
  try {
    var v = ev(ast, ctx);
    if (v instanceof Range) v = v.h() && v.w() ? v.rows[0][0] : null;
    if (typeof v === 'number' && !isFinite(v)) return E('#NUM!');
    return v;
  } catch (e) {
    if (isErr(e)) return e;
    throw e;
  }
}

// ---- function helpers ---------------------------------------------------

// Numbers for SUM/AVERAGE/...: in ranges only real numbers count (text,
// booleans, blanks skipped); a direct argument is coerced. Errors propagate.
function nums(args) {
  var out = [];
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (a instanceof Range) a.each(function (v) { if (isErr(v)) throw v; if (typeof v === 'number') out.push(v); });
    else if (a != null) out.push(num(a));
  }
  return out;
}

function argN(args, i, dflt) { return args[i] == null && dflt !== undefined ? dflt : num(scalar(args[i])); }
function argS(args, i, dflt) { return args[i] == null && dflt !== undefined ? dflt : str(scalar(args[i])); }

function roundTo(x, d, mode) {
  var p = Math.pow(10, d), s = x < 0 ? -1 : 1, a = Math.abs(x) * p;
  a = Number(a.toPrecision(15));
  a = mode === 'up' ? Math.ceil(a) : mode === 'down' ? Math.floor(a) : Math.round(a);
  return s * a / p;
}

// SUMIF-style criteria: 5, ">5", "<>x", "=", "ap*", "?b".
function criterion(c) {
  if (typeof c === 'number' || typeof c === 'boolean') return function (v) { return cmp(v, c) === 0 && v != null; };
  var s = c == null ? '' : String(c), m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(s), op = m[1] || '=', rhs = m[2];
  var n = rhs !== '' && !isNaN(Number(rhs)) ? Number(rhs) : null;
  var wild = n == null && /[*?]/.test(rhs);
  var re = wild ? new RegExp('^' + rhs.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]') + '$', 'i') : null;
  return function (v) {
    if (op === '=' && rhs === '') return v == null || v === '';
    if (op === '<>' && rhs === '') return !(v == null || v === '');
    if (n != null) {
      var x = typeof v === 'number' ? v : (typeof v === 'string' && v !== '' && !isNaN(Number(v)) ? Number(v) : null);
      if (x == null) return op === '<>';
      switch (op) { case '=': return x === n; case '<>': return x !== n; case '<': return x < n;
                    case '>': return x > n; case '<=': return x <= n; case '>=': return x >= n; }
    }
    if (v == null) v = '';
    if (typeof v !== 'string') return op === '<>';
    if (re) return op === '<>' ? !re.test(v) : op === '=' ? re.test(v) : false;
    var k = cmp(v, rhs);
    switch (op) { case '=': return k === 0; case '<>': return k !== 0; case '<': return k < 0;
                  case '>': return k > 0; case '<=': return k <= 0; case '>=': return k >= 0; }
    return false;
  };
}

// Cells of `sum` whose matching cells in each (range, criterion) pair pass.
function ifs(sumRange, pairs) {
  var out = [], R = asRange(sumRange);
  var tests = pairs.map(function (p) { return { r: asRange(p[0]), f: criterion(scalar(p[1])) }; });
  R.each(function (v, i, j) {
    for (var k = 0; k < tests.length; k++) {
      var row = tests[k].r.rows[i];
      if (!row || !tests[k].f(row[j] === undefined ? null : row[j])) return;
    }
    out.push(v);
  });
  return out;
}

// One row or column of a range as a list; INDEX/MATCH/XLOOKUP vectors.
function vector(r) {
  r = asRange(r);
  if (r.h() === 1) return r.rows[0].slice();
  if (r.w() === 1) return r.rows.map(function (x) { return x[0]; });
  throw E('#N/A');
}

function match(list, v, type) {
  var i;
  if (type === 0) {
    var f = typeof v === 'string' && /[*?]/.test(v) ? criterion('=' + v) : null;
    for (i = 0; i < list.length; i++) if (f ? f(list[i]) : (list[i] != null && cmp(list[i], v) === 0)) return i;
    return -1;
  }
  var best = -1;
  for (i = 0; i < list.length; i++) {
    if (list[i] == null || rank(list[i]) !== rank(v)) continue;
    var k = cmp(list[i], v);
    if (type > 0 ? k <= 0 : k >= 0) best = i; else break;
  }
  return best;
}

function textFmt(v, fmt) {
  try { return require('_numfmt').format(v, fmt); } catch (e) { return general(v); }
}

var FN = {
  SUM: function (a) { return nums(a).reduce(function (s, x) { return s + x; }, 0); },
  AVERAGE: function (a) { var n = nums(a); if (!n.length) throw E('#DIV/0!'); return n.reduce(function (s, x) { return s + x; }, 0) / n.length; },
  MIN: function (a) { var n = nums(a); return n.length ? Math.min.apply(null, n) : 0; },
  MAX: function (a) { var n = nums(a); return n.length ? Math.max.apply(null, n) : 0; },
  COUNT: function (a) {
    var c = 0;
    a.forEach(function (x) {
      if (x instanceof Range) x.each(function (v) { if (typeof v === 'number') c++; });
      else { try { if (x != null) { num(x); c++; } } catch (e) {} }
    });
    return c;
  },
  COUNTA: function (a) {
    var c = 0;
    a.forEach(function (x) {
      if (x instanceof Range) x.each(function (v) { if (v != null && v !== '') c++; });
      else if (x != null) c++;
    });
    return c;
  },
  COUNTBLANK: function (a) { var c = 0; asRange(a[0]).each(function (v) { if (v == null || v === '') c++; }); return c; },
  ROUND: function (a) { return roundTo(argN(a, 0), argN(a, 1, 0)); },
  ROUNDUP: function (a) { return roundTo(argN(a, 0), argN(a, 1, 0), 'up'); },
  ROUNDDOWN: function (a) { return roundTo(argN(a, 0), argN(a, 1, 0), 'down'); },
  ABS: function (a) { return Math.abs(argN(a, 0)); },
  INT: function (a) { return Math.floor(argN(a, 0)); },
  MOD: function (a) { var x = argN(a, 0), d = argN(a, 1); if (d === 0) throw E('#DIV/0!'); return x - d * Math.floor(x / d); },
  AND: function (a) {
    var r = true, any = false;
    a.forEach(function (x) {
      if (x instanceof Range) x.each(function (v) { if (isErr(v)) throw v; if (typeof v === 'boolean' || typeof v === 'number') { any = true; r = r && bool(v); } });
      else if (x != null) { any = true; r = r && bool(x); }
    });
    if (!any) throw E('#VALUE!');
    return r;
  },
  OR: function (a) {
    var r = false, any = false;
    a.forEach(function (x) {
      if (x instanceof Range) x.each(function (v) { if (isErr(v)) throw v; if (typeof v === 'boolean' || typeof v === 'number') { any = true; r = r || bool(v); } });
      else if (x != null) { any = true; r = r || bool(x); }
    });
    if (!any) throw E('#VALUE!');
    return r;
  },
  NOT: function (a) { return !bool(scalar(a[0])); },
  SUMIF: function (a) {
    var vals = ifs(a[2] != null ? a[2] : a[0], [[a[0], a[1]]]);
    return vals.reduce(function (s, v) { if (isErr(v)) throw v; return s + (typeof v === 'number' ? v : 0); }, 0);
  },
  SUMIFS: function (a) {
    var pairs = [];
    for (var i = 1; i + 1 < a.length; i += 2) pairs.push([a[i], a[i + 1]]);
    return ifs(a[0], pairs).reduce(function (s, v) { if (isErr(v)) throw v; return s + (typeof v === 'number' ? v : 0); }, 0);
  },
  COUNTIF: function (a) { return ifs(a[0], [[a[0], a[1]]]).length; },
  COUNTIFS: function (a) {
    var pairs = [];
    for (var i = 0; i + 1 < a.length; i += 2) pairs.push([a[i], a[i + 1]]);
    return ifs(a[0], pairs).length;
  },
  AVERAGEIF: function (a) {
    var vals = ifs(a[2] != null ? a[2] : a[0], [[a[0], a[1]]]).filter(function (v) { return typeof v === 'number'; });
    if (!vals.length) throw E('#DIV/0!');
    return vals.reduce(function (s, v) { return s + v; }, 0) / vals.length;
  },
  VLOOKUP: function (a) {
    var v = scalar(a[0]), t = asRange(a[1]), col = argN(a, 2), approx = a[3] == null ? true : bool(scalar(a[3]));
    if (col < 1) throw E('#VALUE!');
    if (col > t.w()) throw E('#REF!');
    var i = match(t.rows.map(function (r) { return r[0]; }), v, approx ? 1 : 0);
    if (i < 0) throw E('#N/A');
    return t.rows[i][col - 1];
  },
  HLOOKUP: function (a) {
    var v = scalar(a[0]), t = asRange(a[1]), row = argN(a, 2), approx = a[3] == null ? true : bool(scalar(a[3]));
    if (row > t.h()) throw E('#REF!');
    var i = match(t.rows[0], v, approx ? 1 : 0);
    if (i < 0) throw E('#N/A');
    return t.rows[row - 1][i];
  },
  MATCH: function (a) {
    var type = a[2] == null ? 1 : argN(a, 2);
    var i = match(vector(a[1]), scalar(a[0]), type > 0 ? 1 : type < 0 ? -1 : 0);
    if (i < 0) throw E('#N/A');
    return i + 1;
  },
  INDEX: function (a) {
    var t = asRange(a[0]), r = argN(a, 1, 0), c = argN(a, 2, 0);
    if (t.h() === 1 && a.length < 3) { c = r; r = 1; }
    if (r === 0 && t.h() === 1) r = 1;
    if (c === 0 && t.w() === 1) c = 1;
    if (r < 1 || c < 1 || r > t.h() || c > t.w()) throw E('#REF!');
    return t.rows[r - 1][c - 1];
  },
  XLOOKUP: function (a) {
    var v = scalar(a[0]), keys = vector(a[1]), ret = asRange(a[2]);
    var mode = a[4] == null ? 0 : argN(a, 4), i = -1, k;
    if (mode === 0 || mode === 2) i = match(keys, v, 0);
    else {
      for (k = 0; k < keys.length; k++) {
        if (keys[k] == null) continue;
        var d = cmp(keys[k], v);
        if (d === 0) { i = k; break; }
        if (mode === -1 && d < 0 && (i < 0 || cmp(keys[k], keys[i]) > 0)) i = k;
        if (mode === 1 && d > 0 && (i < 0 || cmp(keys[k], keys[i]) < 0)) i = k;
      }
    }
    if (i < 0) { if (a.length > 3 && a[3] != null) return scalar(a[3]); throw E('#N/A'); }
    if (ret.w() === 1) return ret.rows[i][0];
    if (ret.h() === 1) return ret.rows[0][i];
    return ret.rows[i][0];
  },
  CONCAT: function (a) {
    var s = '';
    a.forEach(function (x) { if (x instanceof Range) x.each(function (v) { s += str(v); }); else s += str(x); });
    return s;
  },
  LEFT: function (a) { return argS(a, 0).slice(0, argN(a, 1, 1)); },
  RIGHT: function (a) { var s = argS(a, 0), n = argN(a, 1, 1); return n ? s.slice(-n) : ''; },
  MID: function (a) { var s = argS(a, 0), st = argN(a, 1), n = argN(a, 2); if (st < 1 || n < 0) throw E('#VALUE!'); return s.substr(st - 1, n); },
  LEN: function (a) { return argS(a, 0).length; },
  TRIM: function (a) { return argS(a, 0).trim().replace(/ +/g, ' '); },
  UPPER: function (a) { return argS(a, 0).toUpperCase(); },
  LOWER: function (a) { return argS(a, 0).toLowerCase(); },
  TEXT: function (a) { return textFmt(scalar(a[0]), argS(a, 1)); },
  VALUE: function (a) { return num(scalar(a[0])); },
  TODAY: function (a, ctx) { return Math.floor(serial(ctx && ctx.now ? ctx.now() : new Date())); },
  NOW: function (a, ctx) { return serial(ctx && ctx.now ? ctx.now() : new Date()); },
  DATE: function (a) { return dateSerial(argN(a, 0), argN(a, 1), argN(a, 2)); },
  YEAR: function (a) { return fromSerial(argN(a, 0)).y; },
  MONTH: function (a) { return fromSerial(argN(a, 0)).m; },
  DAY: function (a) { return fromSerial(argN(a, 0)).d; }
};
FN.CONCATENATE = FN.CONCAT;

// ---- v2: the next tier by real-sheet usage --------------------------------

function sum(a) { return a.reduce(function (x, y) { return x + y; }, 0); }
function sorted(a) { return a.slice().sort(function (x, y) { return x - y; }); }
function variance(a, pop) {
  if (a.length < (pop ? 1 : 2)) throw E('#DIV/0!');
  var m = sum(a) / a.length;
  return sum(a.map(function (x) { return (x - m) * (x - m); })) / (a.length - (pop ? 0 : 1));
}
function ifsNums(a, start) {
  var pairs = [];
  for (var i = start; i + 1 < a.length; i += 2) pairs.push([a[i], a[i + 1]]);
  return ifs(a[0], pairs).filter(function (v) { if (isErr(v)) throw v; return typeof v === 'number'; });
}
function days(a) { return Math.floor(num(scalar(a))); }
function weekday(n) { return fromSerial(n).wd; }     // 0 = Sunday
function addMonths(n, m) { var t = fromSerial(n), y = t.y, mo = t.m - 1 + m; y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12; return { y: y, m: mo + 1, d: t.d }; }
function holidays(a) { var h = {}; if (a != null) asRange(a).each(function (v) { if (typeof v === 'number') h[Math.floor(v)] = true; }); return h; }

var V2 = {
  // math
  PRODUCT: function (a) { return nums(a).reduce(function (x, y) { return x * y; }, 1); },
  POWER: function (a) { return Math.pow(argN(a, 0), argN(a, 1)); },
  SQRT: function (a) { var x = argN(a, 0); if (x < 0) throw E('#NUM!'); return Math.sqrt(x); },
  SIGN: function (a) { var x = argN(a, 0); return x > 0 ? 1 : x < 0 ? -1 : 0; },
  TRUNC: function (a) { var x = argN(a, 0), p = Math.pow(10, argN(a, 1, 0)); return (x < 0 ? Math.ceil(x * p) : Math.floor(x * p)) / p; },
  CEILING: function (a) { var x = argN(a, 0), m = argN(a, 1, 1); return m ? Math.ceil(x / m) * m : 0; },
  FLOOR: function (a) { var x = argN(a, 0), m = argN(a, 1, 1); if (!m) throw E('#DIV/0!'); return Math.floor(x / m) * m; },
  EXP: function (a) { return Math.exp(argN(a, 0)); },
  LN: function (a) { var x = argN(a, 0); if (x <= 0) throw E('#NUM!'); return Math.log(x); },
  LOG10: function (a) { var x = argN(a, 0); if (x <= 0) throw E('#NUM!'); return Math.log(x) / Math.LN10; },
  LOG: function (a) { var x = argN(a, 0), b = argN(a, 1, 10); if (x <= 0 || b <= 0 || b === 1) throw E('#NUM!'); return Math.log(x) / Math.log(b); },
  PI: function () { return Math.PI; },
  RAND: function () { return Math.random(); },
  SUMPRODUCT: function (a) {
    var rs = a.map(asRange), h = rs[0].h(), w = rs[0].w(), t = 0;
    rs.forEach(function (r) { if (r.h() !== h || r.w() !== w) throw E('#VALUE!'); });
    for (var i = 0; i < h; i++) for (var j = 0; j < w; j++) {
      var p = 1;
      for (var k = 0; k < rs.length; k++) { var v = rs[k].rows[i][j]; if (isErr(v)) throw v; p *= typeof v === 'number' ? v : 0; }
      t += p;
    }
    return t;
  },
  // statistics
  MEDIAN: function (a) { var x = sorted(nums(a)), n = x.length; if (!n) throw E('#NUM!'); return n % 2 ? x[(n - 1) / 2] : (x[n / 2 - 1] + x[n / 2]) / 2; },
  LARGE: function (a) { var x = sorted(nums([a[0]])), k = argN(a, 1); if (k < 1 || k > x.length) throw E('#NUM!'); return x[x.length - k]; },
  SMALL: function (a) { var x = sorted(nums([a[0]])), k = argN(a, 1); if (k < 1 || k > x.length) throw E('#NUM!'); return x[k - 1]; },
  RANK: function (a) {
    var v = argN(a, 0), x = nums([a[1]]), asc = a[2] != null && argN(a, 2) !== 0;
    if (x.indexOf(v) < 0) throw E('#N/A');
    return 1 + x.filter(function (y) { return asc ? y < v : y > v; }).length;
  },
  STDEV: function (a) { return Math.sqrt(variance(nums(a))); },
  STDEVP: function (a) { return Math.sqrt(variance(nums(a), true)); },
  VAR: function (a) { return variance(nums(a)); },
  VARP: function (a) { return variance(nums(a), true); },
  AVERAGEIFS: function (a) { var v = ifsNums(a, 1); if (!v.length) throw E('#DIV/0!'); return sum(v) / v.length; },
  MAXIFS: function (a) { var v = ifsNums(a, 1); return v.length ? Math.max.apply(null, v) : 0; },
  MINIFS: function (a) { var v = ifsNums(a, 1); return v.length ? Math.min.apply(null, v) : 0; },
  // logic / info
  ISBLANK: function (a) { var v = scalar(a[0]); return v == null || v === ''; },
  ISNUMBER: function (a) { return typeof scalar(a[0]) === 'number'; },
  ISTEXT: function (a) { return typeof scalar(a[0]) === 'string'; },
  ISERROR: function (a) { return isErr(scalar(a[0])); },
  ISNA: function (a) { var v = scalar(a[0]); return isErr(v) && v.err === '#N/A'; },
  NA: function () { throw E('#N/A'); },
  ROWS: function (a) { return asRange(a[0]).h(); },
  COLUMNS: function (a) { return asRange(a[0]).w(); },
  // text
  SUBSTITUTE: function (a) {
    var s = argS(a, 0), f = argS(a, 1), r = argS(a, 2), k = a[3] != null ? argN(a, 3) : 0;
    if (!f) return s;
    if (!k) return s.split(f).join(r);
    var i = -1;
    for (var c = 0; c < k; c++) { i = s.indexOf(f, i + 1); if (i < 0) return s; }
    return s.slice(0, i) + r + s.slice(i + f.length);
  },
  FIND: function (a) { var f = argS(a, 0), s = argS(a, 1), st = argN(a, 2, 1), i = s.indexOf(f, st - 1); if (i < 0) throw E('#VALUE!'); return i + 1; },
  SEARCH: function (a) {
    var f = argS(a, 0), s = argS(a, 1), st = argN(a, 2, 1);
    var re = new RegExp(f.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]'), 'i');
    var m = re.exec(s.slice(st - 1));
    if (!m) throw E('#VALUE!');
    return m.index + st;
  },
  TEXTJOIN: function (a) {
    var d = argS(a, 0), skip = bool(scalar(a[1])), out = [];
    a.slice(2).forEach(function (x) {
      (x instanceof Range ? x.flat() : [x]).forEach(function (v) { if (isErr(v)) throw v; var t = general(v); if (!(skip && t === '')) out.push(t); });
    });
    return out.join(d);
  },
  PROPER: function (a) { return argS(a, 0).toLowerCase().replace(/(^|[^a-zÀ-ɏ])([a-zÀ-ɏ])/g, function (m, p, c) { return p + c.toUpperCase(); }); },
  REPT: function (a) { var n = argN(a, 1); if (n < 0) throw E('#VALUE!'); return new Array(Math.floor(n) + 1).join(argS(a, 0)); },
  EXACT: function (a) { return argS(a, 0) === argS(a, 1); },
  // dates
  WEEKDAY: function (a) {
    var wd = weekday(days(a[0])), t = a[1] != null ? argN(a, 1) : 1;
    if (t === 1) return wd + 1;
    if (t === 2) return wd === 0 ? 7 : wd;
    if (t === 3) return wd === 0 ? 6 : wd - 1;
    throw E('#NUM!');
  },
  EDATE: function (a) { var t = addMonths(argN(a, 0), argN(a, 1)), last = new Date(Date.UTC(t.y, t.m, 0)).getUTCDate(); return dateSerial(t.y, t.m, Math.min(t.d, last)); },
  EOMONTH: function (a) { var t = addMonths(argN(a, 0), argN(a, 1)); return dateSerial(t.y, t.m + 1, 0); },
  TIME: function (a) { return ((argN(a, 0) * 3600 + argN(a, 1) * 60 + argN(a, 2)) % 86400) / 86400; },
  HOUR: function (a) { return fromSerial(argN(a, 0)).H; },
  MINUTE: function (a) { return fromSerial(argN(a, 0)).M; },
  SECOND: function (a) { return fromSerial(argN(a, 0)).S; },
  DAYS: function (a) { return days(a[0]) - days(a[1]); },
  NETWORKDAYS: function (a) {
    var s = days(a[0]), e = days(a[1]), h = holidays(a[2]), sg = 1, n = 0;
    if (s > e) { var t0 = s; s = e; e = t0; sg = -1; }
    for (var d = s; d <= e; d++) { var w = weekday(d); if (w !== 0 && w !== 6 && !h[d]) n++; }
    return sg * n;
  },
  DATEDIF: function (a) {
    var s = days(a[0]), e = days(a[1]), u = argS(a, 2).toUpperCase();
    if (s > e) throw E('#NUM!');
    var x = fromSerial(s), y = fromSerial(e);
    var months = (y.y - x.y) * 12 + (y.m - x.m) - (y.d < x.d ? 1 : 0);
    if (u === 'D') return e - s;
    if (u === 'M') return months;
    if (u === 'Y') return Math.floor(months / 12);
    if (u === 'YM') return months % 12;
    if (u === 'MD') { var back = addMonths(s, months); return e - dateSerial(back.y, back.m, back.d); }
    if (u === 'YD') { var yy = addMonths(s, Math.floor(months / 12) * 12); return e - dateSerial(yy.y, yy.m, yy.d); }
    throw E('#NUM!');
  },
  // finance (Excel sign convention: money paid out is negative)
  PMT: function (a) {
    var r = argN(a, 0), n = argN(a, 1), pv = argN(a, 2), fv = argN(a, 3, 0), t = argN(a, 4, 0);
    if (!r) return -(pv + fv) / n;
    var f = Math.pow(1 + r, n);
    return -(r * (pv * f + fv)) / ((1 + r * t) * (f - 1));
  },
  FV: function (a) {
    var r = argN(a, 0), n = argN(a, 1), pmt = argN(a, 2), pv = argN(a, 3, 0), t = argN(a, 4, 0);
    if (!r) return -(pv + pmt * n);
    var f = Math.pow(1 + r, n);
    return -(pv * f + pmt * (1 + r * t) * (f - 1) / r);
  },
  PV: function (a) {
    var r = argN(a, 0), n = argN(a, 1), pmt = argN(a, 2), fv = argN(a, 3, 0), t = argN(a, 4, 0);
    if (!r) return -(fv + pmt * n);
    var f = Math.pow(1 + r, n);
    return -(fv + pmt * (1 + r * t) * (f - 1) / r) / f;
  },
  NPV: function (a) {
    var r = argN(a, 0), v = nums(a.slice(1)), t = 0;
    for (var i = 0; i < v.length; i++) t += v[i] / Math.pow(1 + r, i + 1);
    return t;
  },
  IRR: function (a) {
    var v = nums([a[0]]), r = a[1] != null ? argN(a, 1) : 0.1;
    for (var it = 0; it < 100; it++) {
      var f = 0, df = 0;
      for (var i = 0; i < v.length; i++) { f += v[i] / Math.pow(1 + r, i); df -= i * v[i] / Math.pow(1 + r, i + 1); }
      if (Math.abs(f) < 1e-10) return r;
      if (!df) break;
      r -= f / df;
    }
    throw E('#NUM!');
  }
};
for (var v2 in V2) FN[v2] = V2[v2];
FN['STDEV.S'] = FN.STDEV; FN['STDEV.P'] = FN.STDEVP; FN['VAR.S'] = FN.VAR; FN['VAR.P'] = FN.VARP; FN['RANK.EQ'] = FN.RANK;

// Rewrite the references in formula text `f` (on sheet `own`) after rows or
// columns of sheet `target` were inserted (n > 0, at `at`) or deleted
// (n < 0: rows at .. at-n-1). Like Excel: refs past the point move, ranges
// grow/shrink, a deleted single ref becomes #REF!. $ refs move too.
function shiftRefs(f, own, target, axis, at, n) {
  var out = '', i = 0, re = /^((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+)(?![\w(])/;
  function mv(v) {           // one coordinate; returns null when deleted
    if (n > 0) return v >= at ? v + n : v;
    if (v >= at && v < at - n) return null;
    return v >= at - n ? v + n : v;
  }
  while (i < f.length) {
    if (f[i] === '"') { var j = f.indexOf('"', i + 1); while (j >= 0 && f[j + 1] === '"') j = f.indexOf('"', j + 2); j = j < 0 ? f.length : j + 1; out += f.slice(i, j); i = j; continue; }
    var rest = f.slice(i), m = re.exec(rest), prev = i ? f[i - 1] : '';
    if (m && !/[A-Za-z0-9_.$]/.test(prev)) {
      var sheet = m[1] ? m[1].slice(0, -1).replace(/^'|'$/g, '').replace(/''/g, "'") : own;
      if (sheet == null || target == null || sheet.toLowerCase() !== String(target).toLowerCase()) { out += m[0]; i += m[0].length; continue; }
      var parts = m[2].split(':'), pre = m[1] || '';
      var pt = parts.map(function (x) {
        var mm = /^(\$?)([A-Za-z]{0,3})(\$?)(\d*)$/.exec(x);
        return { cd: mm[1], c: mm[2] ? colIndex(mm[2].toUpperCase()) : null, rd: mm[3], r: mm[4] ? +mm[4] - 1 : null };
      });
      var key = axis === 'row' ? 'r' : 'c', bad = false;
      if (pt.length === 1) {
        if (pt[0][key] != null) { var nv = mv(pt[0][key]); if (nv == null) bad = true; else pt[0][key] = nv; }
      } else if (pt[0][key] != null) {
        var a = pt[0][key], b = pt[1][key];
        if (n > 0) { a = mv(a); b = mv(b); }
        else {
          var lo = at, hi = at - n - 1;
          var na = a >= lo && a <= hi ? at : mv(a), nb = b >= lo && b <= hi ? at - 1 : mv(b);
          if (b > hi && b >= lo) nb = b + n;
          if (a < lo) na = a;
          a = na; b = nb;
          if (b < a) bad = true;
        }
        pt[0][key] = a; pt[1][key] = b;
      }
      if (bad) out += pre + '#REF!';
      else out += pre + pt.map(function (q) { return (q.c != null ? q.cd + colName(q.c) : '') + (q.r != null ? q.rd + (q.r + 1) : ''); }).join(':');
      i += m[0].length; continue;
    }
    var w = /^[A-Za-z_][\w.]*/.exec(rest);
    if (w) { out += w[0]; i += w[0].length; continue; }
    out += f[i++];
  }
  return out;
}

function supported(name) { return ['IF', 'IFERROR', 'IFNA', 'IFS', 'SWITCH', 'CHOOSE', 'ISERR'].indexOf(name) >= 0 || !!FN[name]; }

// Every function name an AST calls (for "needs Excel" detection).
function functions(ast, out) {
  out = out || [];
  if (!ast || typeof ast !== 'object') return out;
  if (ast.t === 'fn' && out.indexOf(ast.name) < 0) out.push(ast.name);
  if (ast.args) ast.args.forEach(function (x) { functions(x, out); });
  if (ast.a) functions(ast.a, out);
  if (ast.b) functions(ast.b, out);
  return out;
}

module.exports = {
  parse: parse, evaluate: evaluate, supported: supported, functions: functions, shiftRefs: shiftRefs,
  addr: addr, parseAddr: parseAddr, colName: colName, colIndex: colIndex,
  serial: serial, fromSerial: fromSerial, dateSerial: dateSerial,
  general: general, isErr: isErr, cmp: cmp, FN: FN
};
