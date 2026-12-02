// QuickJS gaps under hosts/ios/ClaudeHost/js (written for JavaScriptCore):
// evaluated by engine/claude_host/claude_host.c before bootstrap.js.
//
//   - Error.captureStackTrace / stackTraceLimit (V8/JSC API; Node code calls it)
//   - Intl: QuickJS has none. Claude Code 2.1.x uses Segmenter (grapheme
//     widths, word motion), DateTimeFormat (time zone, timestamps),
//     NumberFormat (token counts, costs), ListFormat, RelativeTimeFormat,
//     PluralRules, Collator, DisplayNames, Locale. en-US only, enough for a
//     terminal UI; anything fancier formats plainly instead of throwing.
//   - toLocaleString & co. routed through those.
(function () {
  'use strict';
  var G = globalThis;
  function def(o, k, v) { Object.defineProperty(o, k, { value: v, writable: true, configurable: true, enumerable: false }); }

  // ------------------------------------------------------------ Error
  if (typeof Error.captureStackTrace !== 'function') {
    def(Error, 'captureStackTrace', function captureStackTrace(obj) {
      if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return;
      var s = new Error().stack || '';
      // drop this frame
      var lines = String(s).split('\n');
      lines.shift();
      var head;
      try { head = obj.name !== undefined || obj.message !== undefined ? String(obj.name || 'Error') + (obj.message ? ': ' + obj.message : '') : 'Error'; }
      catch (e) { head = 'Error'; }
      try { Object.defineProperty(obj, 'stack', { value: head + '\n' + lines.join('\n'), writable: true, configurable: true, enumerable: false }); } catch (e) {}
    });
  }
  if (Error.stackTraceLimit === undefined) Error.stackTraceLimit = 10;

  // ------------------------------------------------------------ Intl
  if (typeof G.Intl === 'object' && G.Intl && G.Intl.Segmenter) return;
  var Intl = G.Intl || {};
  def(G, 'Intl', Intl);
  var LOCALE = 'en-US';
  function tz() {
    var env = G.__host && G.__host.env;
    return (env && env.TZ) || 'UTC';
  }
  def(Intl, 'getCanonicalLocales', function (l) { return l == null ? [] : [].concat(l).map(String); });
  def(Intl, 'supportedValuesOf', function () { return []; });
  function supported(l) { return [LOCALE]; }

  // ---- Segmenter
  var reMark = /^[\p{M}‌‍︀-️]$/u;
  var reMod = /^[\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]$/u;
  var reRI = /^\p{Regional_Indicator}$/u;
  var rePict = /^\p{Extended_Pictographic}$/u;
  function graphemes(str) {
    var out = [], cur = '', idx = 0, start = 0, prev = '', riCount = 0;
    for (var it = str[Symbol.iterator](), r = it.next(); !r.done; r = it.next()) {
      var c = r.value, join;
      if (!cur) join = false;
      else if (prev === '\r' && c === '\n') join = true;
      else if (reMark.test(c) || reMod.test(c)) join = true;
      else if (prev === '‍' && rePict.test(c)) join = true;
      else if (reRI.test(c) && reRI.test(prev) && riCount % 2 === 1) join = true;
      else if (/^[ᅠ-ᇿힰ-퟿]$/.test(c) && /^[ᄀ-ᅟ가-힣ᅠ-ᇿ]$/.test(prev)) join = true;
      else join = false;
      if (!join && cur) { out.push({ segment: cur, index: start }); cur = ''; start = idx; }
      if (reRI.test(c)) riCount = reRI.test(prev) && join ? riCount + 1 : 1; else riCount = 0;
      cur += c; idx += c.length; prev = c;
    }
    if (cur) out.push({ segment: cur, index: start });
    return out;
  }
  function words(str) {
    var out = [], re = /[\p{L}\p{N}\p{M}_'’]+|\r\n|\s|[\s\S]/gu, m;
    while ((m = re.exec(str))) out.push({ segment: m[0], index: m.index, isWordLike: /[\p{L}\p{N}]/u.test(m[0]) });
    return out;
  }
  function sentences(str) {
    var out = [], re = /[^.!?]*(?:[.!?]+\s*|$)/g, m;
    while ((m = re.exec(str)) && m[0]) out.push({ segment: m[0], index: m.index });
    return out;
  }
  function Segmenter(locales, options) {
    if (!(this instanceof Segmenter)) return new Segmenter(locales, options);
    this._g = (options && options.granularity) || 'grapheme';
  }
  Segmenter.prototype.segment = function (input) {
    var str = String(input), g = this._g;
    var list = g === 'word' ? words(str) : g === 'sentence' ? sentences(str) : graphemes(str);
    for (var i = 0; i < list.length; i++) list[i].input = str;
    var segs = {};
    segs[Symbol.iterator] = function () { return list[Symbol.iterator](); };
    segs.containing = function (index) {
      index = index === undefined ? 0 : +index;
      for (var i = 0; i < list.length; i++) if (index >= list[i].index && index < list[i].index + list[i].segment.length) return list[i];
      return undefined;
    };
    return segs;
  };
  Segmenter.prototype.resolvedOptions = function () { return { locale: LOCALE, granularity: this._g }; };
  Segmenter.supportedLocalesOf = supported;
  def(Intl, 'Segmenter', Segmenter);

  // ---- NumberFormat
  function group(intStr) { return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function fixed(n, minF, maxF) {
    var s = Math.abs(n).toFixed(maxF);
    if (maxF > minF) {
      var i = s.indexOf('.');
      if (i >= 0) {
        var end = s.length;
        while (end > i + 1 + minF && s[end - 1] === '0') end--;
        if (end === i + 1) end = i;
        s = s.slice(0, end);
      }
    }
    return s;
  }
  var UNITS = { byte: ['byte', 'B'], kilobyte: ['kilobyte', 'kB'], megabyte: ['megabyte', 'MB'], gigabyte: ['gigabyte', 'GB'],
    second: ['second', 'sec'], minute: ['minute', 'min'], hour: ['hour', 'hr'], day: ['day', 'day'], millisecond: ['millisecond', 'ms'],
    percent: ['percent', '%'] };
  var CUR = { USD: '$', EUR: '€', GBP: '£', JPY: '¥' };
  function NumberFormat(locales, o) {
    if (!(this instanceof NumberFormat)) return new NumberFormat(locales, o);
    o = o || {};
    this._o = o;
    var style = o.style || 'decimal';
    var defMax = style === 'currency' ? 2 : style === 'percent' ? 0 : 3;
    var defMin = style === 'currency' ? 2 : 0;
    this._min = o.minimumFractionDigits != null ? +o.minimumFractionDigits : defMin;
    this._max = o.maximumFractionDigits != null ? +o.maximumFractionDigits : Math.max(defMax, this._min);
    if (this._max < this._min) this._max = this._min;
    this._sig = o.maximumSignificantDigits != null ? +o.maximumSignificantDigits : null;
  }
  NumberFormat.prototype.format = function (n) {
    var o = this._o, style = o.style || 'decimal';
    if (typeof n === 'bigint') n = Number(n);
    n = +n;
    if (n !== n) return 'NaN';
    if (!isFinite(n)) return (n < 0 ? '-' : '') + '∞';
    if (style === 'percent') n *= 100;
    var suffix = '';
    var minF = this._min, maxF = this._max;
    if (o.notation === 'compact') {
      var a = Math.abs(n), units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
      for (var i = 0; i < units.length; i++) if (a >= units[i][0]) { n /= units[i][0]; suffix = units[i][1]; break; }
      if (o.maximumFractionDigits == null) { maxF = Math.abs(n) < 100 && suffix ? 1 : 0; if (Math.abs(n) < 100 && !suffix) maxF = 0; }
      if (o.minimumFractionDigits == null) minF = 0;
      if (suffix && Math.abs(+fixed(n, minF, maxF)) >= 1000 && suffix !== 'T') { n /= 1000; suffix = { K: 'M', M: 'B', B: 'T' }[suffix]; }
    }
    var s;
    if (this._sig != null) s = String(+Math.abs(n).toPrecision(this._sig));
    else s = fixed(n, minF, maxF);
    var neg = n < 0 && +s !== 0;
    var parts = s.split('.');
    if (o.useGrouping !== false && o.useGrouping !== 'false') parts[0] = group(parts[0]);
    if (o.minimumIntegerDigits) while (parts[0].length < o.minimumIntegerDigits) parts[0] = '0' + parts[0];
    s = parts.join('.') + suffix;
    if (style === 'percent') s += '%';
    else if (style === 'currency') {
      var c = String(o.currency || 'USD').toUpperCase();
      s = (CUR[c] || c + ' ') + s;
    } else if (style === 'unit') {
      var u = UNITS[o.unit] || [o.unit, o.unit];
      if (o.unitDisplay === 'long') s += ' ' + u[0] + (+parts[0].replace(/,/g, '') === 1 && !parts[1] ? '' : 's');
      else if (o.unitDisplay === 'narrow') s += u[1];
      else s += ' ' + u[1];
    }
    if (neg) s = '-' + s;
    else if (o.signDisplay === 'always' || (o.signDisplay === 'exceptZero' && +n !== 0)) s = '+' + s;
    return s;
  };
  NumberFormat.prototype.formatToParts = function (n) { return [{ type: 'literal', value: this.format(n) }]; };
  NumberFormat.prototype.resolvedOptions = function () {
    return Object.assign({ locale: LOCALE, numberingSystem: 'latn', style: 'decimal', minimumFractionDigits: this._min, maximumFractionDigits: this._max }, this._o);
  };
  NumberFormat.supportedLocalesOf = supported;
  def(Intl, 'NumberFormat', NumberFormat);

  // ---- DateTimeFormat (UTC or the host's local time; en-US shapes)
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function DateTimeFormat(locales, o) {
    if (!(this instanceof DateTimeFormat)) return new DateTimeFormat(locales, o);
    o = Object.assign({}, o || {});
    var any = ['weekday', 'era', 'year', 'month', 'day', 'hour', 'minute', 'second', 'dateStyle', 'timeStyle', 'fractionalSecondDigits', 'dayPeriod'].some(function (k) { return o[k] !== undefined; });
    if (!any) { o.year = 'numeric'; o.month = 'numeric'; o.day = 'numeric'; }
    if (o.dateStyle) {
      if (o.dateStyle === 'full') { o.weekday = 'long'; o.month = 'long'; o.day = 'numeric'; o.year = 'numeric'; }
      else if (o.dateStyle === 'long') { o.month = 'long'; o.day = 'numeric'; o.year = 'numeric'; }
      else if (o.dateStyle === 'medium') { o.month = 'short'; o.day = 'numeric'; o.year = 'numeric'; }
      else { o.month = 'numeric'; o.day = 'numeric'; o.year = '2-digit'; }
    }
    if (o.timeStyle) { o.hour = 'numeric'; o.minute = '2-digit'; if (o.timeStyle !== 'short') o.second = '2-digit'; }
    this._o = o;
    this._utc = o.timeZone ? /^(utc|gmt|etc\/utc)$/i.test(o.timeZone) : tz() === 'UTC';
  }
  DateTimeFormat.prototype.formatToParts = function (d) {
    d = d === undefined ? new Date() : new Date(+d);
    var o = this._o, u = this._utc, parts = [];
    if (isNaN(+d)) return [{ type: 'literal', value: 'Invalid Date' }];
    var Y = u ? d.getUTCFullYear() : d.getFullYear(), M = u ? d.getUTCMonth() : d.getMonth(), D = u ? d.getUTCDate() : d.getDate();
    var W = u ? d.getUTCDay() : d.getDay(), h = u ? d.getUTCHours() : d.getHours(), m = u ? d.getUTCMinutes() : d.getMinutes(), s = u ? d.getUTCSeconds() : d.getSeconds();
    function lit(v) { parts.push({ type: 'literal', value: v }); }
    function add(t, v) { parts.push({ type: t, value: String(v) }); }
    var date = [];
    if (o.weekday) { add('weekday', o.weekday === 'long' ? DAYS[W] : DAYS[W].slice(0, o.weekday === 'narrow' ? 1 : 3)); }
    var textMonth = o.month === 'long' || o.month === 'short' || o.month === 'narrow';
    if (o.weekday && (o.month || o.day || o.year)) lit(', ');
    if (textMonth) {
      add('month', o.month === 'long' ? MONTHS[M] : MONTHS[M].slice(0, o.month === 'narrow' ? 1 : 3));
      if (o.day) { lit(' '); add('day', o.day === '2-digit' ? p2(D) : D); }
      if (o.year) { lit(o.day ? ', ' : ' '); add('year', o.year === '2-digit' ? p2(Y % 100) : Y); }
    } else if (o.month || o.day || o.year) {
      var seq = [];
      if (o.month) seq.push(['month', o.month === '2-digit' ? p2(M + 1) : M + 1]);
      if (o.day) seq.push(['day', o.day === '2-digit' ? p2(D) : D]);
      if (o.year) seq.push(['year', o.year === '2-digit' ? p2(Y % 100) : Y]);
      seq.forEach(function (x, i) { if (i) lit('/'); add(x[0], x[1]); });
    }
    if (o.hour || o.minute || o.second) {
      if (parts.length) lit(', ');
      var h12 = o.hour12 !== undefined ? o.hour12 : o.hourCycle ? /h1[12]/.test(o.hourCycle) : true;
      var hh = h12 ? (h % 12 || 12) : h;
      if (o.hour) add('hour', o.hour === '2-digit' || (!h12 && (o.minute)) ? p2(hh) : hh);
      if (o.minute) { if (o.hour) lit(':'); add('minute', p2(m)); }
      if (o.second) { lit(':'); add('second', p2(s)); }
      if (o.fractionalSecondDigits) { lit('.'); add('fractionalSecond', String((u ? d.getUTCMilliseconds() : d.getMilliseconds()) + 1000).slice(1, 1 + o.fractionalSecondDigits)); }
      if (h12 && o.hour) { lit(' '); add('dayPeriod', h < 12 ? 'AM' : 'PM'); }
    }
    if (o.timeZoneName) { lit(' '); add('timeZoneName', u ? 'UTC' : tz()); }
    return parts;
  };
  DateTimeFormat.prototype.format = function (d) { return this.formatToParts(d).map(function (p) { return p.value; }).join(''); };
  DateTimeFormat.prototype.formatRange = function (a, b) { return this.format(a) + ' – ' + this.format(b); };
  DateTimeFormat.prototype.resolvedOptions = function () {
    var o = this._o;
    return Object.assign({}, o, { locale: LOCALE, calendar: 'gregory', numberingSystem: 'latn', timeZone: o.timeZone || tz(), hourCycle: o.hour12 === false ? 'h23' : 'h12' });
  };
  DateTimeFormat.supportedLocalesOf = supported;
  def(Intl, 'DateTimeFormat', DateTimeFormat);

  // ---- ListFormat
  function ListFormat(locales, o) {
    if (!(this instanceof ListFormat)) throw new TypeError("Constructor Intl.ListFormat requires 'new'");
    this._o = o || {};
  }
  ListFormat.prototype.format = function (list) {
    var a = Array.from(list || [], String), o = this._o;
    var word = o.type === 'disjunction' ? 'or' : o.type === 'unit' ? '' : (o.style === 'narrow' ? '' : o.style === 'short' ? '&' : 'and');
    if (a.length === 0) return '';
    if (a.length === 1) return a[0];
    if (o.type === 'unit') return a.join(o.style === 'narrow' ? ' ' : ', ');
    if (a.length === 2) return word ? a[0] + ' ' + word + ' ' + a[1] : a[0] + ', ' + a[1];
    return a.slice(0, -1).join(', ') + ', ' + (word ? word + ' ' : '') + a[a.length - 1];
  };
  ListFormat.prototype.formatToParts = function (list) { return [{ type: 'literal', value: this.format(list) }]; };
  ListFormat.prototype.resolvedOptions = function () { return { locale: LOCALE, type: this._o.type || 'conjunction', style: this._o.style || 'long' }; };
  ListFormat.supportedLocalesOf = supported;
  def(Intl, 'ListFormat', ListFormat);

  // ---- RelativeTimeFormat
  function RelativeTimeFormat(locales, o) {
    if (!(this instanceof RelativeTimeFormat)) throw new TypeError("Constructor Intl.RelativeTimeFormat requires 'new'");
    this._o = o || {};
  }
  var SHORT_UNIT = { second: 'sec.', minute: 'min.', hour: 'hr.', day: 'day', week: 'wk.', month: 'mo.', quarter: 'qtr.', year: 'yr.' };
  RelativeTimeFormat.prototype.format = function (v, unit) {
    v = +v;
    unit = String(unit).replace(/s$/, '');
    var o = this._o;
    if (o.numeric === 'auto') {
      if (v === 0 && unit === 'day') return 'today';
      if (v === 1 && unit === 'day') return 'tomorrow';
      if (v === -1 && unit === 'day') return 'yesterday';
      if (v === 0 && unit === 'second') return 'now';
      if (v === 0) return 'this ' + unit;
      if (v === 1 && unit !== 'second' && unit !== 'minute' && unit !== 'hour') return 'next ' + unit;
      if (v === -1 && unit !== 'second' && unit !== 'minute' && unit !== 'hour') return 'last ' + unit;
    }
    var n = Math.abs(v), name;
    if (o.style === 'short' || o.style === 'narrow') name = SHORT_UNIT[unit] || unit;
    else name = unit + (n === 1 ? '' : 's');
    var num = new NumberFormat().format(n);
    return v < 0 || Object.is(v, -0) ? num + ' ' + name + ' ago' : 'in ' + num + ' ' + name;
  };
  RelativeTimeFormat.prototype.formatToParts = function (v, u) { return [{ type: 'literal', value: this.format(v, u) }]; };
  RelativeTimeFormat.prototype.resolvedOptions = function () { return { locale: LOCALE, style: this._o.style || 'long', numeric: this._o.numeric || 'always', numberingSystem: 'latn' }; };
  RelativeTimeFormat.supportedLocalesOf = supported;
  def(Intl, 'RelativeTimeFormat', RelativeTimeFormat);

  // ---- PluralRules
  function PluralRules(locales, o) {
    if (!(this instanceof PluralRules)) throw new TypeError("Constructor Intl.PluralRules requires 'new'");
    this._o = o || {};
  }
  PluralRules.prototype.select = function (n) {
    n = +n;
    if (this._o.type === 'ordinal') {
      var a = n % 10, b = n % 100;
      if (a === 1 && b !== 11) return 'one';
      if (a === 2 && b !== 12) return 'two';
      if (a === 3 && b !== 13) return 'few';
      return 'other';
    }
    return n === 1 ? 'one' : 'other';
  };
  PluralRules.prototype.resolvedOptions = function () { return { locale: LOCALE, type: this._o.type || 'cardinal', pluralCategories: ['one', 'other'] }; };
  PluralRules.supportedLocalesOf = supported;
  def(Intl, 'PluralRules', PluralRules);

  // ---- Collator
  function Collator(locales, o) {
    if (!(this instanceof Collator)) return new Collator(locales, o);
    var opts = this._o = o || {};
    var base = opts.sensitivity === 'base' || opts.sensitivity === 'accent';
    var numeric = !!opts.numeric;
    this.compare = function (a, b) {
      a = String(a); b = String(b);
      if (base) { a = a.toLowerCase(); b = b.toLowerCase(); }
      if (numeric) {
        var re = /(\d+)|(\D+)/g, x = a.match(re) || [], y = b.match(re) || [];
        for (var i = 0; i < Math.min(x.length, y.length); i++) {
          var p = x[i], q = y[i];
          if (/^\d/.test(p) && /^\d/.test(q)) { if (+p !== +q) return +p < +q ? -1 : 1; }
          else if (p !== q) return p < q ? -1 : 1;
        }
        return x.length - y.length < 0 ? -1 : x.length > y.length ? 1 : 0;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    };
  }
  Collator.prototype.resolvedOptions = function () { return { locale: LOCALE, usage: 'sort', sensitivity: this._o.sensitivity || 'variant', numeric: !!this._o.numeric }; };
  Collator.supportedLocalesOf = supported;
  def(Intl, 'Collator', Collator);

  // ---- DisplayNames, Locale
  function DisplayNames(locales, o) { this._o = o || {}; }
  DisplayNames.prototype.of = function (code) { return code === 'en' ? 'English' : code === 'US' ? 'United States' : String(code); };
  DisplayNames.prototype.resolvedOptions = function () { return { locale: LOCALE, type: this._o.type }; };
  DisplayNames.supportedLocalesOf = supported;
  def(Intl, 'DisplayNames', DisplayNames);
  function Locale(tag) {
    if (!(this instanceof Locale)) throw new TypeError("Constructor Intl.Locale requires 'new'");
    var t = String(tag || LOCALE).replace(/_/g, '-').split('-');
    this.language = t[0].toLowerCase();
    this.region = t.length > 1 && /^[A-Za-z]{2}$|^\d{3}$/.test(t[t.length - 1]) ? t[t.length - 1].toUpperCase() : undefined;
    this.baseName = this.language + (this.region ? '-' + this.region : '');
  }
  Locale.prototype.toString = function () { return this.baseName; };
  Locale.prototype.maximize = function () { return this; };
  Locale.prototype.minimize = function () { return this; };
  def(Intl, 'Locale', Locale);

  // ------------------------------------------------------------ toLocale*String
  var nf = new NumberFormat();
  def(Number.prototype, 'toLocaleString', function (l, o) { return (o ? new NumberFormat(l, o) : nf).format(+this); });
  if (typeof BigInt === 'function') def(BigInt.prototype, 'toLocaleString', function (l, o) { return (o ? new NumberFormat(l, o) : nf).format(this); });
  def(Date.prototype, 'toLocaleString', function (l, o) {
    return new DateTimeFormat(l, o || { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(this);
  });
  def(Date.prototype, 'toLocaleDateString', function (l, o) { return new DateTimeFormat(l, o || { year: 'numeric', month: 'numeric', day: 'numeric' }).format(this); });
  def(Date.prototype, 'toLocaleTimeString', function (l, o) { return new DateTimeFormat(l, o || { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(this); });
})();
