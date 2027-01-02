// app.shakeedit@full -- shake to edit (docs/shake-to-edit.md).
//
// service.shake pushes this with params {spec, dir}. Nothing starts until the
// user presses Edit; a shake in a pocket only shows this screen.
//
//   confirm  starts with a text request; Annotate optionally opens mark mode.
//   mark     the app, frozen full size. Tools: Box (drag a rectangle), Pen
//            (free drawing), Text (tap, type a note on the screen). Every
//            mark is numbered; tapping one opens its comment card.
//   confirm  the marked app on top, a sheet below: app card (icon, name,
//            description, source), the marks with their comments, an
//            overall note, Cancel / Annotate / Edit.
//
// Edit renders the marked screen once more, full size, writes it as a PNG
// under vibe/data/shake/ and hands the agent a prompt listing every mark by
// number with its comment (an in-memory hand-off, lib/_agents.js, consumed by app.terminal).

var AGENTS = require('./_agents.js');

var LAUNCHER = 'apps/system/home_launcher@full+scroll__columns~int/index.js';
var MIN_BOX = 16;        // px: a smaller drag is a tap
var TAP_BOX = 72;        // px: the square a Box tap marks
var HIT_SLOP = 14;       // px around a mark that still counts as on it
var TOOLS = ['box', 'pen', 'text'];
var TOOL_LABEL = { box: 'Box', pen: 'Pen', text: 'Text' };

var _snap = null;        // {key, img}: the app as it looked, at our size
var _info = null;        // {key, label, desc, meta}
var _live = null;        // gesture in progress: {t:'box', x0,y0,x1,y1} | {t:'pen', p:[...]}
var _export = false;     // next render: draw the marked screen and hand off

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function provider(env) { return AGENTS.defaultProvider(env); }
function providerLabel(p) { return p === 'codex' ? 'Codex' : (p === 'fx' ? 'Fx' : 'Claude'); }
function absDir(p) { return String(p.dir || '').replace(/^vibe\//, VIBE_ROOT + '/'); }

function st(env) {
  var s = env.state;
  if (!s.marks) s.marks = [];
  if (!s.tool) s.tool = 'box';
  if (!s.step || !s.textFirst) s.step = 'confirm';
  s.textFirst = true;
  if (s.note == null) s.note = '';
  return s;
}

function reset(env) {
  var s = env.state;
  s.marks = []; s.step = 'confirm'; s.note = ''; s.open = null; s.cdraft = '';
  _snap = null; _live = null; _export = false;
}

// ---- app info: launcher label, header comment, file stats -----------------

function ago(ms) {
  var s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' d ago';
}

function appInfo(env, p) {
  var key = p.spec + '|' + p.dir;
  if (_info && _info.key === key) return _info;
  var name = String(p.spec || '').replace(/^[^.]+\./, '').replace(/[@(+].*$/, '');
  var label = name.charAt(0).toUpperCase() + name.slice(1).replace(/[._]/g, ' ');
  var src = env.fs.readAbs(VIBE_CODE + '/' + LAUNCHER) || '';
  var esc = String(p.spec).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  var m = new RegExp("spec:\\s*'" + esc + "'\\s*,\\s*label:\\s*'([^']+)'").exec(src);
  if (m) label = m[1];

  // First comment paragraph of index.js, minus a leading "app.foo@full - ".
  var head = env.fs.readHead(absDir(p) + '/index.js', 800) || '';
  var lines = head.split('\n'), desc = [];
  for (var i = 0; i < lines.length; i++) {
    var t = lines[i].replace(/^\s*\/\/\s?/, '');
    if (/^-{2,}/.test(t.trim())) continue;            // '// --- section ---'
    if (!/^\s*\/\//.test(lines[i]) || !t.trim()) { if (desc.length) break; else continue; }
    desc.push(t.trim());
  }
  var d = desc.join(' ').replace(/^[\w.]+@\w+[^\s]*\s*(-+|—|:)\s*/, '');
  var dot = d.search(/\.\s/);
  if (dot > 0) d = d.slice(0, dot + 1);

  var ents = env.fs.readDirStat(absDir(p)) || [], files = 0, newest = 0;
  for (var j = 0; j < ents.length; j++) {
    if (ents[j].isDir) continue;
    files++;
    if (ents[j].mtime > newest) newest = ents[j].mtime;
  }
  var meta = String(p.dir || '').replace(VIBE_CODE + '/', '').replace(/^.*\/minimal_phone\//, '') +
             (files ? ' · ' + files + (files === 1 ? ' file' : ' files') : '') +
             (newest ? ' · edited ' + ago(newest) : '');
  _info = { key: key, label: label, desc: d, meta: meta };
  return _info;
}

// ---- grayscale PNG (stored deflate: no zlib in JS) -------------------------

var _crcT = null;
function crc32(buf) {
  if (!_crcT) {
    _crcT = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      _crcT[n] = c >>> 0;
    }
  }
  var crc = 0xFFFFFFFF;
  for (var i = 0; i < buf.length; i++) crc = _crcT[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function u32(out, q, v) { out[q] = v >>> 24; out[q + 1] = v >> 16 & 255; out[q + 2] = v >> 8 & 255; out[q + 3] = v & 255; }

function pngGray(img) {
  var w = img.width, h = img.height, d = img.data;
  var raw = new Uint8Array((w + 1) * h);           // filter byte 0 per row
  for (var y = 0, j = 0; y < h; y++) {
    var o = y * (w + 1) + 1;
    for (var x = 0; x < w; x++, j += 4) raw[o + x] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  }
  var nb = Math.ceil(raw.length / 65535);
  var z = new Uint8Array(2 + raw.length + nb * 5 + 4), q = 0;
  z[q++] = 0x78; z[q++] = 0x01;
  for (var s = 0; s < raw.length; s += 65535) {
    var len = Math.min(65535, raw.length - s);
    z[q++] = s + len >= raw.length ? 1 : 0;
    z[q++] = len & 255; z[q++] = len >> 8; z[q++] = ~len & 255; z[q++] = (~len >> 8) & 255;
    z.set(raw.subarray(s, s + len), q); q += len;
  }
  var a = 1, b = 0;
  for (var i = 0; i < raw.length; i++) { a = (a + raw[i]) % 65521; b = (b + a) % 65521; }
  z[q++] = b >> 8; z[q++] = b & 255; z[q++] = a >> 8; z[q++] = a & 255;
  var ihdr = new Uint8Array(13);
  u32(ihdr, 0, w); u32(ihdr, 4, h); ihdr[8] = 8;   // 8-bit, color type 0 (gray)
  var chunks = [['IHDR', ihdr], ['IDAT', z.subarray(0, q)], ['IEND', new Uint8Array(0)]];
  var total = 8;
  for (var c = 0; c < chunks.length; c++) total += 12 + chunks[c][1].length;
  var out = new Uint8Array(total), p = 8;
  out.set([137, 80, 78, 71, 13, 10, 26, 10]);
  for (var ci = 0; ci < chunks.length; ci++) {
    var data = chunks[ci][1], td = new Uint8Array(4 + data.length);
    for (var t = 0; t < 4; t++) td[t] = chunks[ci][0].charCodeAt(t);
    td.set(data, 4);
    u32(out, p, data.length); p += 4;
    out.set(td, p); p += td.length;
    u32(out, p, crc32(td)); p += 4;
  }
  return out;
}

// ---- marks: geometry, hit test, drawing -----------------------------------

function bbox(m) {
  if (m.t === 'box') return { x: m.x, y: m.y, w: m.w, h: m.h };
  if (m.t === 'text') return { x: m.x - 6, y: m.y - 6, w: (m.tw || 120) + 12, h: FONT.body + 12 };
  var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (var i = 0; i + 1 < m.p.length; i += 2) {
    x0 = Math.min(x0, m.p[i]); x1 = Math.max(x1, m.p[i]);
    y0 = Math.min(y0, m.p[i + 1]); y1 = Math.max(y1, m.p[i + 1]);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// Topmost mark under (x, y). A box counts near its edge or inside; a stroke
// near any of its points; a text note anywhere on its label.
function markAt(ms, x, y) {
  for (var i = ms.length - 1; i >= 0; i--) {
    var m = ms[i], b = bbox(m);
    if (x < b.x - HIT_SLOP || y < b.y - HIT_SLOP || x > b.x + b.w + HIT_SLOP || y > b.y + b.h + HIT_SLOP) continue;
    if (m.t !== 'pen') return i;
    for (var k = 0; k + 1 < m.p.length; k += 2) {
      var dx = m.p[k] - x, dy = m.p[k + 1] - y;
      if (dx * dx + dy * dy < (HIT_SLOP * 2) * (HIT_SLOP * 2)) return i;
    }
  }
  return -1;
}

function tag(ctx, n, x, y) {
  ctx.setFont(FONT.body, 'bold');
  var tw = ctx.measureText(n).width;
  ctx.setColor(THEME.ink); ctx.fillRect(x - 2, y - 2, tw + 14, FONT.body + 10);
  ctx.setColor(THEME.bg); ctx.fillText(n, x + 5, y + 3); ctx.setColor(THEME.ink);
}

function haloRect(ctx, x, y, w, h) {
  ctx.setColor(THEME.bg); ctx.setLineWidth(7); ctx.strokeRect(x, y, w, h);
  ctx.setColor(THEME.ink); ctx.setLineWidth(4); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
}

function haloLine(ctx, pts) {
  if (pts.length < 4) { ctx.fillCircle(pts[0], pts[1], 4); return; }
  ctx.setLineCap('round'); ctx.setLineJoin('round');
  ctx.setColor(THEME.bg); ctx.setLineWidth(8); ctx.strokePolyline(pts, false);
  ctx.setColor(THEME.ink); ctx.setLineWidth(4); ctx.strokePolyline(pts, false);
  ctx.setLineWidth(1); ctx.setLineCap('butt'); ctx.setLineJoin('miter');
}

function drawMark(ctx, m, n, selected) {
  // number tag above the mark when there is room, so it hides nothing inside
  if (m.t === 'box') { haloRect(ctx, m.x, m.y, m.w, m.h); tag(ctx, String(n), m.x, m.y >= 36 ? m.y - 32 : m.y); }
  else if (m.t === 'pen') { haloLine(ctx, m.p); tag(ctx, String(n), m.p[0] - 8, m.p[1] - 34); }
  else {
    ctx.setFont(FONT.body, 'bold');
    var t = m.c || '…';
    m.tw = ctx.measureText(t).width;
    ctx.setColor(THEME.bg); ctx.fillRect(m.x - 6, m.y - 6, m.tw + 12, FONT.body + 12);
    ctx.setColor(THEME.ink); ctx.setLineWidth(RULE); ctx.strokeRect(m.x - 6, m.y - 6, m.tw + 12, FONT.body + 12); ctx.setLineWidth(1);
    ctx.fillText(t, m.x, m.y);
    tag(ctx, String(n), m.x - 6, m.y - 36);
  }
  if (selected) {
    var b = bbox(m);
    ctx.setLineDash([6, 5]); ctx.setLineWidth(2);
    ctx.strokeRect(b.x - 10, b.y - 10, b.w + 20, b.h + 20);
    ctx.setLineDash([]); ctx.setLineWidth(1);
  }
}

function describe(m, n) {
  var b = bbox(m), r = function(v) { return Math.round(v); };
  if (m.t === 'box') return n + ' box x' + r(b.x) + ' y' + r(b.y) + ' ' + r(b.w) + 'x' + r(b.h) + (m.c ? ': ' + m.c : '');
  if (m.t === 'pen') return n + ' drawing around x' + r(b.x) + '-' + r(b.x + b.w) + ' y' + r(b.y) + '-' + r(b.y + b.h) + (m.c ? ': ' + m.c : '');
  return n + ' note at x' + r(m.x) + ' y' + r(m.y) + ': "' + (m.c || '') + '"';
}

// ---- snapshot --------------------------------------------------------------

// The app draws itself at our size into this frame and we keep the pixels.
// embedded:true makes a layout() app paint its tree into the frame instead of
// reconciling it into layers, which this copy would never see (there is no
// screenshot API). It also drops the app's own header, so the picture is the
// app's body. Its hit zones from that frame sit under ours.
function snapshot(ctx, env, p) {
  var sourceParams = p.sourceParams || {};
  var key = p.spec + '|' + JSON.stringify(sourceParams) + '|' + env.w + 'x' + env.h;
  if (_snap && _snap.key === key) return;
  // A screen image (2-10 MB) must not outlive this hand-off: take it out of
  // the shared cache whether or not it fits this screen.
  var captured = env.cacheShared && env.cacheShared('_shakeSnapshot');
  if (captured) env.cacheShared('_shakeSnapshot', null);
  if (captured && captured.spec === p.spec && captured.img &&
      captured.img.width === env.w && captured.img.height === env.h) {
    _snap = { key: key, img: captured.img, mode: 'live screen capture with annotations' };
    return;
  }
  ctx.clear(THEME.bg);
  if (p.spec && !/^app\.shakeedit@/.test(p.spec)) {
    try { env.render(p.spec, { x: 0, y: 0, w: env.w, h: env.h, embedded: true, params: sourceParams }); }
    catch (e) { env.log('shakeedit: snapshot ' + e); }
  }
  _snap = { key: key, img: ctx.getImageData(0, 0, env.w, env.h), mode: 'embedded app render with annotations' };
}

function drawScreen(ctx, env, s, sel) {
  if (_snap) ctx.putImageData(_snap.img, 0, 0);
  else ctx.clear(THEME.bg);
  for (var i = 0; i < s.marks.length; i++) drawMark(ctx, s.marks[i], i + 1, i === sel);
}

function drawPreview(ctx, env, s, maxH) {
  ctx.clear(THEME.bg);
  if (!_snap || !_snap.img || !ctx.drawImage) { drawScreen(ctx, env, s, -1); return; }
  var img = _snap.img, iw = img.width || env.w, ih = img.height || env.h;
  var pad = 8, aw = Math.max(1, env.w - pad * 2), ah = Math.max(1, maxH - pad * 2);
  var scale = Math.min(aw / iw, ah / ih);
  var pw = Math.round(iw * scale), ph = Math.round(ih * scale);
  var px = Math.round((env.w - pw) / 2), py = Math.round((maxH - ph) / 2);
  ctx.drawImage(img, px, py, pw, ph);
  ctx.setColor(THEME.ink); ctx.setLineWidth(1);
  ctx.strokeRect(px, py, pw, ph);
  if (s.marks && s.marks.length && ctx.save && ctx.translate && ctx.scale && ctx.restore) {
    ctx.save();
    ctx.translate(px, py);
    ctx.scale(pw / iw, ph / ih);
    for (var i = 0; i < s.marks.length; i++) drawMark(ctx, s.marks[i], i + 1, false);
    ctx.restore();
  }
}

// ---- hand-off --------------------------------------------------------------

function saveContext(env, base, screenshot) {
  var p = env.params || {}, s = st(env);
  var rel = base + '.json';
  var context = {
    version: 1,
    exportedAt: new Date().toISOString(),
    app: { name: appInfo(env, p).label, spec: p.spec, sourceDir: absDir(p), params: p.sourceParams || {} },
    // Captured before opening this editor, so it contains the original stack.
    navigation: p.sourceNavigation || null,
    viewport: { width: env.w, height: env.h },
    screenshot: screenshot ? VIBE_DATA + '/' + screenshot : null,
    screenshotMode: (_snap && _snap.mode) || 'embedded app render with annotations',
    request: String(s.note || '').trim(),
    annotations: s.marks
  };
  try {
    if (env.fs.write && env.fs.write(rel, JSON.stringify(context, null, 2))) return rel;
  } catch (e) { env.log('shakeedit: context ' + e); }
  return null;
}

function handoff(env, rel, contextRel) {
  var p = env.params || {}, s = st(env);
  var prov = provider(env), lines = [];
  var note = String(s.note || '').trim();
  var prompt = note ? note + '\n\n' : '';
  prompt += 'Edit ' + appInfo(env, p).label + ' (app: ' + p.spec + '; source: ' + p.dir + '/).';
  if (rel) {
    prompt += ' Screenshot: ' + VIBE_DATA + '/' + rel + ' (' + env.w + 'x' + env.h +
              (s.marks.length ? ', with numbered marks' : '') + '); look at it first.';
  } else {
    prompt += ' Screenshot could not be saved.';
  }
  prompt += contextRel ? '\nContext: ' + VIBE_DATA + '/' + contextRel +
    ' (navigation push stack, screen parameters, and annotations); read it before editing.' :
    '\nContext file could not be saved.';
  if (s.marks.length) {
    prompt += ' I marked the screen:';
    for (var i = 0; i < s.marks.length; i++) lines.push(describe(s.marks[i], i + 1));
    prompt += ' ' + lines.join('; ') + '.';
  }
  if (!note && !s.marks.some(function(m) { return m.c; }))
    prompt += s.marks.length ? ' Ask me what to change there.' : ' Read it, then ask me what to change.';
  AGENTS.handoff(env, {
    provider: prov,
    action: 'new',
    sessionId: prov === 'claude' ? uuid() : '',
    prompt: prompt,
    cwd: AGENTS.agentCwd(env, prov)
  });
  env.log('shakeedit: edit ' + p.spec + ' marks=' + s.marks.length + ' png=' + (rel || '-'));
  reset(env);
  env.back();
  env.navigate('app.terminal@full()');
}

// ---- layout (shared by render and onInput) ---------------------------------

function barRect(env) {
  var bh = uiTouchSize(env, 64, { min: 60, max: 110 });
  return { x: 0, y: env.h - bh, w: env.w, h: bh };
}

function barButtons(env) {
  var b = barRect(env), ids = ['request', 'tool:box', 'tool:pen', 'tool:text', 'undo', 'next'];
  var labels = ['Back', 'Box', 'Pen', 'Text', 'Undo', 'Done'];
  var g = 6, w = Math.floor((env.w - g * (ids.length + 1)) / ids.length), out = [];
  for (var i = 0; i < ids.length; i++)
    out.push({ id: ids[i], label: labels[i], x: g + i * (w + g), y: b.y + GAP, w: w, h: b.h - GAP * 2 });
  return out;
}

// Comment card for mark `i`: below the mark when it fits, else above.
function cardRect(env, m) {
  var b = bbox(m), h = uiTouchSize(env, 56, { min: 52, max: 96 }) * 2 + PAD * 2 + FONT.body + GAP;
  var bar = barRect(env), y = b.y + b.h + 18;
  if (y + h > bar.y - GAP) y = Math.max(GAP, b.y - 18 - h);
  return { x: PAD, y: y, w: env.w - PAD * 2, h: h };
}

function sheetTop(env) { return Math.round(env.h * 0.44); }

// ---- input -----------------------------------------------------------------

function openCard(env, s, i) {
  s.open = i;
  s.cdraft = s.marks[i].c || '';
}

function closeCard(env, s, keep) {
  if (s.open == null) return;
  var m = s.marks[s.open];
  if (m) {
    if (keep) m.c = String(s.cdraft || '').trim();
    if (m.t === 'text' && !m.c) s.marks.splice(s.open, 1);   // an empty note is no note
  }
  s.open = null; s.cdraft = '';
  if (env.hideKeyboard) env.hideKeyboard();
}

function changeStep(env, s, step) {
  closeCard(env, s, true);
  _live = null;
  s.focus = null;
  s.step = step;
  if (env.hideKeyboard) env.hideKeyboard();
}

function markInput(env, s, ev, inp) {
  var hit = inp.hit, kind = ev && ev.kind;

  // These always return to the request, including while a comment is open.
  if (hit === 'request' || hit === 'next') {
    changeStep(env, s, 'confirm'); return true;
  }

  if (s.open != null) {                       // comment card owns the input
    if (hit === 'c_done') { closeCard(env, s, true); return true; }
    if (hit === 'c_del') { s.marks.splice(s.open, 1); s.open = null; s.cdraft = ''; return true; }
    if (inp.key === 'Escape' || inp.key === 'Back' || hit === 'back_btn') { closeCard(env, s, true); return claimed(); }
    if (hit === 'c_out') { closeCard(env, s, true); return true; }
    var f = fieldInput(env, s, 'cdraft', { id: 'c_fld', focused: true });
    if (f.submitted) { closeCard(env, s, true); return true; }
    return f.repaint;
  }

  if (inp.key === 'Escape' || inp.key === 'Back' || hit === 'back_btn') {
    changeStep(env, s, 'confirm'); return claimed();
  }
  if (hit && hit.indexOf('tool:') === 0) { s.tool = hit.slice(5); return true; }
  if (hit === 'undo') { s.marks.pop(); return true; }

  var bar = barRect(env), dr = inp.drag;
  if ((kind === 'drag' || kind === 'dragend') && dr && dr.startY < bar.y) {
    var x = dr.x, y = Math.min(dr.y, bar.y - 2);
    if (s.tool === 'pen') {
      if (!_live || _live.t !== 'pen') _live = { t: 'pen', p: [dr.startX, dr.startY] };
      var lp = _live.p, lx = lp[lp.length - 2], ly = lp[lp.length - 1];
      if ((x - lx) * (x - lx) + (y - ly) * (y - ly) > 16) lp.push(x, y);
      if (kind === 'dragend' || dr.ended) {
        if (lp.length >= 4) { s.marks.push({ t: 'pen', p: lp.map(Math.round), c: '' }); openCard(env, s, s.marks.length - 1); }
        _live = null;
      }
      return true;
    }
    if (s.tool === 'box') {
      var x0 = Math.min(dr.startX, x), y0 = Math.min(dr.startY, y);
      var x1 = Math.max(dr.startX, x), y1 = Math.max(dr.startY, y);
      _live = { t: 'box', x0: x0, y0: y0, x1: x1, y1: y1 };
      if (kind === 'dragend' || dr.ended) {
        _live = null;
        if (x1 - x0 >= MIN_BOX && y1 - y0 >= MIN_BOX) {
          s.marks.push({ t: 'box', x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0), c: '' });
          openCard(env, s, s.marks.length - 1);
        }
      }
      return true;
    }
    return false;
  }
  if (kind === 'cancel' && _live) { _live = null; return true; }

  if (hit === 'canvas' && inp.touch) {
    var tx = inp.touch.x, ty = inp.touch.y;
    var at = markAt(s.marks, tx, ty);
    if (at >= 0) { openCard(env, s, at); return true; }
    if (s.tool === 'box') {
      var hb = TAP_BOX / 2;
      s.marks.push({ t: 'box', x: Math.max(0, Math.round(tx - hb)), y: Math.max(0, Math.round(ty - hb)), w: TAP_BOX, h: TAP_BOX, c: '' });
      openCard(env, s, s.marks.length - 1);
      return true;
    }
    if (s.tool === 'text') {
      s.marks.push({ t: 'text', x: Math.round(tx), y: Math.round(ty), c: '' });
      openCard(env, s, s.marks.length - 1);
      return true;
    }
  }
  return false;
}

function confirmInput(env, s, ev, inp) {
  var hit = inp.hit;
  if (hit === 'marks') { changeStep(env, s, 'mark'); return true; }
  if (inp.key === 'Escape' || inp.key === 'Back' || hit === 'back_btn') {
    reset(env); env.back(); return claimed();
  }
  if (hit === 'cancel') { reset(env); env.back(); return true; }
  if (hit === 'edit') { _export = true; return true; }
  if (hit && hit.indexOf('row:') === 0) { changeStep(env, s, 'mark'); openCard(env, s, +hit.slice(4)); return true; }
  var hw = env.system && env.system.hardwareKeyboard;
  var f = fieldInput(env, s, 'note', { id: 'note', focused: hw ? true : undefined, multiline: true, prose: true });
  if (f.submitted) { _export = true; return true; }
  return f.repaint;
}

// ---- drawing ---------------------------------------------------------------

function btn(ctx, env, label, x, y, w, h, id, on) {
  drawButton(ctx, env, label, x, y, w, h, id, on ? { filled: true } : undefined);
}

function renderMark(ctx, env, s) {
  drawScreen(ctx, env, s, s.open);
  var bar = barRect(env);
  env.hitZone(0, 0, env.w, bar.y, 'canvas');

  if (_live && _live.t === 'box') {
    ctx.setLineWidth(3); ctx.setLineDash([8, 5]);
    ctx.strokeRect(_live.x0, _live.y0, _live.x1 - _live.x0, _live.y1 - _live.y0);
    ctx.setLineDash([]); ctx.setLineWidth(1);
  } else if (_live && _live.t === 'pen') haloLine(ctx, _live.p);

  // tool bar
  ctx.setColor(THEME.ink); ctx.fillRect(0, bar.y - RULE, env.w, RULE);
  ctx.setColor(THEME.bg); ctx.fillRect(0, bar.y, env.w, bar.h);
  ctx.setColor(THEME.ink);
  var bs = barButtons(env);
  for (var i = 0; i < bs.length; i++) {
    var b = bs[i], on = b.id === 'next' || b.id === 'tool:' + s.tool;
    ctx.setFont(FONT.small, 'bold');
    btn(ctx, env, b.label, b.x, b.y, b.w, b.h, b.id, on);
  }

  // what to do, over the app just above the bar
  if (s.open == null) {
    var hint = s.marks.length ? 'Tap a mark to comment · Done returns to request'
             : s.tool === 'pen' ? 'Draw on what to change · Done returns to request'
             : s.tool === 'text' ? 'Tap to add a note · Done returns to request'
             : 'Box what to change · Done returns to request';
    ctx.setFont(FONT.small, 'bold');
    var tw = ctx.measureText(hint).width;
    var hintY = bar.y - GAP - FONT.small - 12;
    ctx.setColor(THEME.ink); ctx.fillRect(env.w - PAD - tw - 16, hintY, tw + 16, FONT.small + 12);
    ctx.setColor(THEME.bg); ctx.fillText(hint, env.w - PAD - tw - 8, hintY + 6);
    ctx.setColor(THEME.ink);
    return;
  }

  // comment card on the open mark
  var m = s.marks[s.open], c = cardRect(env, m);
  env.hitZone(0, 0, env.w, bar.y, 'c_out');               // tap outside: done
  ctx.setColor(THEME.bg); ctx.fillRect(c.x, c.y, c.w, c.h);
  ctx.setColor(THEME.ink); ctx.setLineWidth(4); ctx.strokeRect(c.x, c.y, c.w, c.h); ctx.setLineWidth(1);
  env.hitZone(c.x, c.y, c.w, c.h, 'c_card');
  var y = c.y + PAD;
  tag(ctx, String(s.open + 1), c.x + PAD, y);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(m.t === 'text' ? 'Note on the screen' : 'What should change here?', c.x + PAD + 36, y);
  y += FONT.body + GAP + 4;
  var fh = uiTouchSize(env, 56, { min: 52, max: 96 });
  ctx.setFont(FONT.body);
  inputField(ctx, env, s, 'cdraft', {
    id: 'c_fld', managed: true, x: c.x + PAD, y: y, w: c.w - PAD * 2, h: fh, focused: true,
    placeholder: m.t === 'text' ? 'Type the note' : 'e.g. bigger, add rain %'
  });
  y += fh + GAP;
  var bw = Math.floor((c.w - PAD * 2 - GAP) / 2);
  ctx.setFont(FONT.small, 'bold');
  btn(ctx, env, 'Delete mark', c.x + PAD, y, bw, fh, 'c_del');
  btn(ctx, env, 'Save note', c.x + PAD + bw + GAP, y, bw, fh, 'c_done', true);
}

function renderConfirm(ctx, env, s, p) {
  var top = sheetTop(env), W = env.w, H = env.h;
  drawPreview(ctx, env, s, top);
  ctx.setColor(THEME.bg); ctx.fillRect(0, top, W, H - top);
  ctx.setColor(THEME.ink); ctx.fillRect(0, top, W, RULE * 2);
  env.hitZone(0, 0, W, top, 'peek');                      // the app above is a picture
  var info = appInfo(env, p), y = top + 14;

  // app card
  var ic = Math.round(Math.min(64, Math.max(44, H * 0.06)));
  ctx.setColor(THEME.ink); ctx.setLineWidth(RULE); ctx.strokeRect(PAD, y, ic, ic); ctx.setLineWidth(1);
  try { env.renderIcon(p.spec, { x: PAD + 4, y: y + 4, w: ic - 8, h: ic - 8 }); } catch (e) {}
  var tx = PAD + ic + GAP + 4, tw = W - tx - PAD, ty = y;
  ctx.setColor(THEME.ink); ctx.setFont(FONT.body, 'bold');
  ctx.fillText('Edit ' + info.label, tx, ty, tw); ty += FONT.body + 4;
  ctx.setFont(FONT.small);
  ctx.fillText('Annotations are optional', tx, ty, tw); ty += FONT.small + 4;
  y = Math.max(y + ic, ty) + 10;

  // bottom: note + buttons
  var bh = uiTouchSize(env, 56, { min: 52, max: 96 });
  var by = H - PAD - bh;
  var minFieldH = Math.max(bh, (FONT.body + 8) * 3 + GAP * 2);

  // marks with their comments, as many as fit
  var rowH = Math.max(40, FONT.body + 20), rows = Math.max(0, Math.floor((by - GAP * 2 - minFieldH - y) / rowH));
  var shown = Math.max(0, Math.min(s.marks.length, s.marks.length > rows ? rows - 1 : rows));
  for (var i = 0; i < shown; i++) {
    var m = s.marks[i], ry = y + i * rowH;
    tag(ctx, String(i + 1), PAD + 2, ry + 6);
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText(m.t === 'box' ? 'Box' : m.t === 'pen' ? 'Pen' : 'Text', PAD + 36, ry + 9);
    ctx.setFont(FONT.body);
    var txt = m.t === 'text' ? '"' + (m.c || '') + '"' : (m.c || 'no comment: tap to add');
    ctx.fillText(txt, PAD + 84, ry + 6, W - PAD * 2 - 84);
    ctx.fillRect(PAD, ry + rowH - 4, W - PAD * 2, 1);
    env.hitZone(PAD, ry, W - PAD * 2, rowH, 'row:' + i);
  }
  if (shown < s.marks.length && rows > 0) {
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText('+' + (s.marks.length - shown) + ' more', PAD, y + shown * rowH + 10);
  }

  var usedRows = shown + (shown < s.marks.length && rows > 0 ? 1 : 0);
  var fy = y + usedRows * rowH + GAP;
  var fieldH = Math.max(bh, by - GAP - fy);

  var hw = env.system && env.system.hardwareKeyboard;
  ctx.setFont(FONT.body);
  inputField(ctx, env, s, 'note', {
    id: 'note', managed: true, x: PAD, y: fy, w: W - PAD * 2, h: fieldH,
    multiline: true, prose: true, verticalAlign: 'top',
    maxLines: Math.max(1, Math.floor((fieldH - GAP * 2) / (FONT.body + 8))),
    focused: hw ? true : undefined, placeholder: 'What would you like to change?'
  });
  var bw = Math.floor((W - PAD * 2 - GAP * 2) / 3);
  ctx.setFont(FONT.small, 'bold');
  btn(ctx, env, 'Cancel', PAD, by, bw, bh, 'cancel');
  btn(ctx, env, s.marks.length ? 'Annotations (' + s.marks.length + ')' : 'Annotate', PAD + bw + GAP, by, bw, bh, 'marks');
  btn(ctx, env, 'Edit with ' + providerLabel(provider(env)), PAD + (bw + GAP) * 2, by, bw, bh, 'edit', true);
}

module.exports = {
  name: 'app.shakeedit',
  // Navigation lives in the bottom bar; a fallback key would sit on the
  // frozen app being marked up (and look like that app's own Back).
  backFallback: false,

  init: function(env) { st(env); },

  onInput: function(events, env) {
    if (env.embedded) return false;   // pager/modal preview: look, don't act
    return eachInputEvent(env, events, function(env, ev) {
      var s = st(env), inp = env.input || {};
      return s.step === 'confirm' ? confirmInput(env, s, ev, inp) : markInput(env, s, ev, inp);
    });
  },

  render: function(ctx, env) {
    var p = env.params || {}, s = st(env);
    snapshot(ctx, env, p);
    if (_export) {
      // The marked screen at full size, nothing else, then hand off.
      _export = false;
      drawScreen(ctx, env, s, -1);
      var base = 'shake/' + new Date().toISOString().replace(/[:.]/g, '-');
      var rel = null;
      if (env.fs.writeBytes) {
        rel = base + '.png';
        try { if (!env.fs.writeBytes(rel, pngGray(ctx.getImageData(0, 0, env.w, env.h)))) rel = null; }
        catch (e) { env.log('shakeedit: png ' + e); rel = null; }
      }
      handoff(env, rel, saveContext(env, base, rel));
      return;
    }
    if (s.step === 'confirm') renderConfirm(ctx, env, s, p);
    else renderMark(ctx, env, s);
  },

  destroy: function(env) { _snap = null; _live = null; _info = null; _export = false; if (env.cacheShared) env.cacheShared('_shakeSnapshot', null); }
};
