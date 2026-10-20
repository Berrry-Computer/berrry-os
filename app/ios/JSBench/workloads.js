// JS side of the engine benchmark. Plain ES5-ish so it runs identically in
// JavaScriptCore and QuickJS. The C harness times calls to the __bench_* functions.
// __host is installed natively (C stubs) by each engine.

// ---- render loop: 2000 native host calls per frame (5 fns x 400) ----
var __renderCtx = null;
function __bench_render_setup() {
  __renderCtx = {
    setColor: __host.setColor,
    fillRect: __host.fillRect,
    fillText: __host.fillText,
    measureText: __host.measureText,
    hitZone: __host.hitZone
  };
  __renderLabels = [];
  for (var i = 0; i < 400; i++) __renderLabels.push('Item ' + i + ' - row');
}
var __renderLabels;
function __bench_render() {
  var ctx = __renderCtx, acc = 0;
  for (var i = 0; i < 400; i++) {
    var y = (i * 2) % 800;
    ctx.setColor((i & 1) ? '#000000' : '#ffffff');
    ctx.fillRect(10, y, 580, 20);
    var label = __renderLabels[i];
    var m = ctx.measureText(label);
    ctx.fillText(label, 600 - m.width - 20, y + ((20 - m.height) >> 1));
    ctx.hitZone(0, y, 600, 20, 'row_' + (i & 31));
    acc += m.width;
  }
  return acc;
}

// ---- JSON: parse+stringify a ~200KB env.state-like object ----
var __jsonState, __jsonText;
function __bench_json_setup() {
  var items = [];
  for (var i = 0; i < 900; i++) {
    items.push({
      id: 'evt-' + i,
      title: 'Weekly sync with team ' + (i % 17) + ' about item ' + i,
      start: 1781580000000 + i * 3600000,
      end: 1781580000000 + i * 3600000 + 1800000,
      allDay: (i % 7) === 0,
      tags: ['work', 'tag' + (i % 5), 'p' + (i % 3)],
      loc: { lat: 37.77 + i / 1e4, lon: -122.41 - i / 1e4, name: 'Room ' + (i % 40) },
      notes: (i % 3) ? '' : 'Bring the quarterly numbers and the "draft" doc — v' + i
    });
  }
  __jsonState = { version: 3, page: 2, scroll: 120, selected: 'evt-42', items: items,
    prefs: { theme: 'eink', columns: 4, font: 18 } };
  __jsonText = JSON.stringify(__jsonState);
  return __jsonText.length;
}
function __bench_json() {
  var o = JSON.parse(__jsonText);
  var s = JSON.stringify(o);
  return s.length + o.items.length;
}

// ---- pure JS compute mix: markdown/ANSI parsing, sort, object churn, strings ----
var __mdText, __ansiText;
function __bench_compute_setup() {
  var lines = [];
  for (var i = 0; i < 600; i++) {
    lines.push('## Heading ' + i);
    lines.push('Some **bold text ' + i + '** and `code_' + i + '()` with a [link](https://ex.com/' + i + ') here.');
    lines.push('- list item ' + i + ' with *emphasis* and more words to wrap around the line');
  }
  __mdText = lines.join('\n');
  var a = [];
  for (var j = 0; j < 500; j++) {
    a.push('\x1b[1;3' + (j % 8) + 'muser@host\x1b[0m:~/src/proj' + j + '$ ls -la file_' + j + '.txt\r\n');
  }
  __ansiText = a.join('');
  return __mdText.length + __ansiText.length;
}
function __mdInline(s) {
  return s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
          .replace(/\*([^*]+)\*/g, '<i>$1</i>');
}
function __bench_compute() {
  var acc = 0;
  // 1. markdown-ish
  var out = [], lines = __mdText.split('\n');
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i], m;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) out.push('<h' + m[1].length + '>' + __mdInline(m[2]) + '</h>');
    else if (l.indexOf('- ') === 0) out.push('<li>' + __mdInline(l.slice(2)) + '</li>');
    else out.push('<p>' + __mdInline(l) + '</p>');
  }
  acc += out.join('\n').length;
  // 2. ANSI terminal parser, char by char into cell objects
  var cells = [], attr = 0, s = __ansiText, n = s.length;
  for (var k = 0; k < n; k++) {
    var c = s.charCodeAt(k);
    if (c === 27 && s.charCodeAt(k + 1) === 91) {
      var p = k + 2, num = 0, params = [];
      while (p < n) {
        var d = s.charCodeAt(p);
        if (d >= 48 && d <= 57) num = num * 10 + (d - 48);
        else if (d === 59) { params.push(num); num = 0; }
        else { params.push(num); break; }
        p++;
      }
      attr = params.length ? params[params.length - 1] : 0;
      k = p;
    } else if (c >= 32) {
      cells.push({ ch: c, a: attr });
    }
  }
  acc += cells.length;
  // 3. sort records by string then number
  var recs = [];
  for (var r = 0; r < 3000; r++) recs.push({ name: 'n' + ((r * 7919) % 3001), v: (r * 31) % 97 });
  recs.sort(function (x, y) { return x.name < y.name ? -1 : x.name > y.name ? 1 : x.v - y.v; });
  acc += recs[0].v;
  // 4. object property churn
  var objs = [];
  for (var q = 0; q < 5000; q++) {
    var o = { id: q, x: q * 2, y: q * 3 };
    o['k' + (q % 13)] = q;
    if (q & 1) delete o.x;
    o.z = (o.x || 0) + o.y;
    objs.push(o);
  }
  var sum = 0;
  for (var t = 0; t < objs.length; t++) { var ob = objs[t]; for (var key in ob) sum += ob[key] | 0; }
  acc += sum & 0xffff;
  // 5. string building
  var sb = '';
  for (var u = 0; u < 3000; u++) sb += String.fromCharCode(97 + (u % 26)) + u;
  acc += sb.length;
  return acc;
}

// ---- JIT probe: tight numeric loop. An interpreter (LLInt / QuickJS) runs this
// ~10-50x slower than any JIT tier, so it shows whether JIT is actually active. ----
function __bench_jit_probe() {
  var s = 0;
  for (var i = 0; i < 2000000; i++) s = (s * 31 + (i ^ (s >>> 7))) | 0;
  return s;
}
