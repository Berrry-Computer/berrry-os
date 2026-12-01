// app.dotgraph@full — minimal graphviz DOT renderer.
//
// Parses a subset of DOT (digraph/graph, node + edge statements, [label=...],
// rankdir=TB|LR), lays it out with longest-path layering, and draws boxes +
// arrows. Pan by dragging; tap "Fit" to recenter.
//
// Params:
//   src   path to a .dot file under VIBE_DATA (e.g. "diagrams/foo.dot")
//   dot   inline DOT text (url-decoded by the host) — used if src is absent
// Falls back to a built-in demo graph (the terminal echo data-flow) if neither
// is given, so it renders something useful on first launch.

var DEFAULT_DOT =
  'digraph echo {\n' +
  '  rankdir=TB\n' +
  '  key   [label="key press"]\n' +
  '  input [label="input.c resolve char"]\n' +
  '  text  [label="env.input.text"]\n' +
  '  rndr  [label="terminal render()"]\n' +
  '  wr    [label="termWrite -> PTY"]\n' +
  '  tty   [label="tty: ICANON + ECHO"]\n' +
  '  bash  [label="bash echoes byte"]\n' +
  '  rd    [label="termGetLines -> cells"]\n' +
  '  draw  [label="draw to screen"]\n' +
  '  key -> input -> text -> rndr -> wr -> tty\n' +
  '  tty -> bash -> tty\n' +
  '  tty -> rd -> draw\n' +
  '}\n';

// ---- tokenizer ----
function tokenize(src) {
  var toks = [], i = 0, n = src.length;
  function isIdCh(c) { return /[A-Za-z0-9_.]/.test(c); }
  while (i < n) {
    var c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if ((c === '-' && src[i + 1] === '>') || (c === '-' && src[i + 1] === '-')) { toks.push({ t: '->' }); i += 2; continue; }
    if ('{}[]=;,'.indexOf(c) >= 0) { toks.push({ t: c }); i++; continue; }
    if (c === '"') {
      i++; var s = '';
      while (i < n && src[i] !== '"') { if (src[i] === '\\') { s += src[i + 1]; i += 2; } else { s += src[i]; i++; } }
      i++; toks.push({ t: 'id', v: s }); continue;
    }
    var j = i;
    while (j < n && isIdCh(src[j])) j++;
    if (j > i) { toks.push({ t: 'id', v: src.slice(i, j) }); i = j; continue; }
    i++;
  }
  return toks;
}

// ---- parser (subset) ----
function parseDot(src) {
  var toks = tokenize(src), p = 0;
  var nodes = {}, order = [], edges = [], rankdir = 'TB';
  function peek() { return toks[p]; }
  function next() { return toks[p++]; }
  function ensure(id) { if (!nodes[id]) { nodes[id] = { id: id, label: id }; order.push(id); } return nodes[id]; }
  function attrs() {
    var a = {};
    if (peek() && peek().t === '[') {
      next();
      while (peek() && peek().t !== ']') {
        if (peek().t === 'id') {
          var k = next().v, v = k;
          if (peek() && peek().t === '=') { next(); if (peek() && peek().t === 'id') v = next().v; }
          a[k.toLowerCase()] = v;
        } else next();
        if (peek() && peek().t === ',') next();
      }
      if (peek() && peek().t === ']') next();
    }
    return a;
  }
  while (peek() && peek().t !== '{') next();
  if (peek() && peek().t === '{') next();
  while (peek() && peek().t !== '}') {
    var tk = peek();
    if (tk.t === ';') { next(); continue; }
    if (tk.t === 'id') {
      var id = next().v;
      if (peek() && peek().t === '=') {
        next();
        var val = (peek() && peek().t === 'id') ? next().v : '';
        if (id.toLowerCase() === 'rankdir') rankdir = val.toUpperCase();
        if (peek() && peek().t === ';') next();
        continue;
      }
      if (peek() && peek().t === '->') {
        var chain = [id];
        while (peek() && peek().t === '->') { next(); if (peek() && peek().t === 'id') chain.push(next().v); else break; }
        var ea = attrs();
        for (var k = 0; k < chain.length; k++) ensure(chain[k]);
        for (var e = 0; e < chain.length - 1; e++) edges.push({ from: chain[e], to: chain[e + 1], label: ea.label || '' });
      } else {
        var na = attrs();
        var nn = ensure(id);
        if (na.label != null) nn.label = na.label;
      }
      if (peek() && peek().t === ';') next();
      continue;
    }
    next();
  }
  return { nodes: nodes, order: order, edges: edges, rankdir: rankdir };
}

// Mark back-edges (DFS) so cycles don't inflate the longest-path ranking.
// Back-edges are still drawn; they just don't push rank.
function markBackEdges(g) {
  var adj = {};
  g.order.forEach(function (id) { adj[id] = []; });
  g.edges.forEach(function (e, i) { e.back = false; if (adj[e.from]) adj[e.from].push(i); });
  var color = {}; // 0 unseen, 1 on-stack, 2 done
  function dfs(u) {
    color[u] = 1;
    (adj[u] || []).forEach(function (ei) {
      var e = g.edges[ei], v = e.to;
      if (color[v] === 1) e.back = true;
      else if (!color[v]) dfs(v);
    });
    color[u] = 2;
  }
  g.order.forEach(function (id) { if (!color[id]) dfs(id); });
}

// ---- layered layout (longest-path ranks) ----
function layoutGraph(g, ctx, fontSize, k) {
  k = k || 1;
  var ids = g.order, rank = {};
  markBackEdges(g);
  ids.forEach(function (id) { rank[id] = 0; });
  for (var it = 0; it < ids.length; it++) {
    var changed = false;
    g.edges.forEach(function (e) {
      if (e.back) return;
      if (rank[e.to] < rank[e.from] + 1) { rank[e.to] = rank[e.from] + 1; changed = true; }
    });
    if (!changed) break;
  }
  var layers = {}, maxRank = 0;
  ids.forEach(function (id) { var r = rank[id]; (layers[r] = layers[r] || []).push(id); if (r > maxRank) maxRank = r; });

  ctx.setFont(fontSize, '');
  var nodeH = fontSize + Math.round(16 * k), box = {};
  ids.forEach(function (id) {
    var w = ctx.measureText(g.nodes[id].label).width + Math.round(24 * k);
    box[id] = { w: Math.max(w, Math.round(44 * k)), h: nodeH };
  });

  var nodeGap = Math.round(22 * k), rankGap = Math.round(46 * k), lr = (g.rankdir === 'LR');
  var pos = {}, totalW = 0, totalH = 0;

  if (!lr) {
    var maxLayerW = 0;
    for (var r0 = 0; r0 <= maxRank; r0++) {
      var a0 = layers[r0] || [], t0 = 0; a0.forEach(function (id) { t0 += box[id].w; });
      t0 += nodeGap * Math.max(0, a0.length - 1); if (t0 > maxLayerW) maxLayerW = t0;
    }
    for (var r = 0; r <= maxRank; r++) {
      var arr = layers[r] || [], tot = 0; arr.forEach(function (id) { tot += box[id].w; });
      tot += nodeGap * Math.max(0, arr.length - 1);
      var x = (maxLayerW - tot) / 2, y = r * (nodeH + rankGap);
      arr.forEach(function (id) { pos[id] = { x: x, y: y, w: box[id].w, h: box[id].h }; x += box[id].w + nodeGap; });
    }
    totalW = maxLayerW; totalH = (maxRank + 1) * nodeH + maxRank * rankGap;
  } else {
    var maxLayerH = 0;
    for (var s0 = 0; s0 <= maxRank; s0++) {
      var b0 = layers[s0] || [], h0 = 0; b0.forEach(function (id) { h0 += box[id].h; });
      h0 += nodeGap * Math.max(0, b0.length - 1); if (h0 > maxLayerH) maxLayerH = h0;
    }
    var xcur = 0, colGap = Math.round(64 * k);
    for (var s = 0; s <= maxRank; s++) {
      var lr2 = layers[s] || [], colW = 0; lr2.forEach(function (id) { colW = Math.max(colW, box[id].w); });
      var tt = 0; lr2.forEach(function (id) { tt += box[id].h; }); tt += nodeGap * Math.max(0, lr2.length - 1);
      var yy = (maxLayerH - tt) / 2;
      lr2.forEach(function (id) { pos[id] = { x: xcur, y: yy, w: box[id].w, h: box[id].h }; yy += box[id].h + nodeGap; });
      xcur += colW + colGap;
    }
    totalW = xcur; totalH = maxLayerH;
  }
  return { pos: pos, w: totalW, h: totalH, rank: rank };
}

function drawArrow(ctx, x1, y1, x2, y2, lw) {
  lw = lw || 2;
  ctx.setLineWidth(lw);
  ctx.drawLine(x1, y1, x2, y2);
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len, sz = 4 + lw * 3;
  var bx = x2 - ux * sz, by = y2 - uy * sz, px = -uy, py = ux;
  ctx.fillPolygon([x2, y2, bx + px * sz * 0.55, by + py * sz * 0.55, bx - px * sz * 0.55, by - py * sz * 0.55]);
}

// Reset to the fitted view. Nulling the pan makes render re-center on the next
// frame, which is where the layout (and therefore the fit scale) is known.
function fitView(s) { s.zoom = 1; s.panX = null; s.panY = null; }

module.exports = {
  init: function (env) {
    initState(env, { panX: null, panY: null, zoom: null, _dot: null });
  },

  // Input is handled here; render() is draw-only. Only render can lay the graph
  // out, so it publishes the fit scale through env.cache for the zoom math
  // (which has to keep the viewport centre fixed) to use here.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var s = env.state, w = env.w, h = env.h, top = dotTop(env);
      var input = env.input || {};
      var hit = input.hit;
      var changed = false, handled = false;

      if (hit === 'fit_btn') { fitView(s); return true; }

      var fitScale = (env.cache && env.cache('_dotFitScale')) || 1;
      if (hit === 'zoom_in' || hit === 'zoom_out') {
        if (s.zoom == null) s.zoom = 1;
        // As before: only zoom once the view has a pan origin (render sets one
        // on the first frame and after a Fit), so the centre can be kept fixed.
        if (s.panX == null) return false;
        var scale = fitScale * s.zoom;
        var vcx = w / 2, vcy = top + (h - top) / 2;
        var wx = (vcx - s.panX) / scale, wy = (vcy - s.panY) / scale;
        s.zoom *= hit === 'zoom_in' ? 1.3 : (1 / 1.3);
        s.zoom = Math.max(0.3, Math.min(5, s.zoom));
        scale = fitScale * s.zoom;
        s.panX = vcx - wx * scale;
        s.panY = vcy - wy * scale;
        return true;
      }

      // Swipe pans by ~1/3 viewport (e-ink: discrete beats continuous).
      var sw = input.swipe;
      if (sw && sw.active && s.panX != null) {
        var stepV = (h - top) * 0.34, stepH = w * 0.34;
        if (sw.dir === 'up') { s.panY -= stepV; changed = true; }
        else if (sw.dir === 'down') { s.panY += stepV; changed = true; }
        else if (sw.dir === 'left') { s.panX -= stepH; changed = true; }
        else if (sw.dir === 'right') { s.panX += stepH; changed = true; }
        handled = changed;
      }
      return { handled: handled, repaint: changed };
    });
  },

  // Retained tree (uiTreeMode, i.e. standalone, not in modal_host): the
  // graph as one full-screen card (repaints on pan/zoom) and the controls as
  // a card over it. Embedded (modal_host) and without a layer engine render()
  // paints the same tree.
  layout: function (env) { return uiTreeMode(env) ? dotTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, dotTree(env));
  },

  destroy: function () {}
};

function dotTop(env) { return isEmbedded(env) ? 0 : uiHeaderHeight(env); }

function dotTree(env) {
  var s = env.state, w = env.w, h = env.h;
  // Standalone: our own Back header. Embedded (modal_host): the host draws it.
  var top = dotTop(env);

  if (s._dot == null) {
    var src = env.params && env.params.src;
    var inline = env.params && env.params.dot;
    var txt = src ? env.fs.read(src) : (inline || null);
    s._dot = txt || DEFAULT_DOT;
  }

  var g = parseDot(s._dot);
  if (env.cacheShared) env.cacheShared('_modalHdr', { title: 'DOT Graph' });

  // Base label size at DPI (16 at 600x800, ~2.6x on the A142); layout gaps
  // scale with it so the graph's proportions are the same on every screen.
  var k = Math.max(1, uiScale(env));
  var fontSize = uiPx(env, FONT.small);
  var minFs = Math.max(14, uiPx(env, 14));
  var mc = env._ctx;
  mc.save();
  var lay = layoutGraph(g, mc, fontSize, k);
  mc.restore();

  // Keep the fitted graph clear of the [-][+][Fit] cluster at the bottom.
  var ctlH = Math.max(48, uiPx(env, 60)) + 2 * GAP + PAD;
  var avail = w - 2 * PAD, availH = h - top - PAD - ctlH;
  // "Fit" = whole graph visible (width AND height), keeping aspect. Small
  // graphs may grow up to 1.5x so they fill the content rect.
  var fitScale = Math.min(avail / Math.max(1, lay.w), availH / Math.max(1, lay.h));
  if (!isFinite(fitScale) || fitScale <= 0) fitScale = 1;
  fitScale = Math.min(fitScale, 1.5);
  if (s.zoom == null) s.zoom = 1;
  var scale = fitScale * s.zoom;

  // Publish the fit scale for onInput's zoom math (it cannot lay out).
  if (env.cache) env.cache('_dotFitScale', fitScale);

  // The modal header's action is cacheShared traffic, not input, so it stays
  // here (same split as app.pick@full).
  if (env.cacheShared && env.cacheShared('_modalActionFired')) {
    env.cacheShared('_modalActionFired', null);
    fitView(s); scale = fitScale;
  }

  // initial centering (also after Fit)
  if (s.panX == null) {
    s.panX = (w - lay.w * scale) / 2;
    s.panY = top + PAD + Math.max(0, (availH - lay.h * scale) / 2);
  }
  var panX = s.panX, panY = s.panY;
  var graphCard = ui.canvas({
    key: 'graph', x: 0, y: 0, w: w, h: h, origin: 'widget',
    deps: [w, h, s._dot, scale, panX, panY], transition: _UI_CUT,
    draw: function (ctx) {
      function TX(x) { return x * scale + s.panX; }
      function TY(y) { return y * scale + s.panY; }
      var lw = uiLine(env, 2);

      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, 0, w, h);
      ctx.setColor('#000000');
      ctx.clip(0, top, w, h - top);

      // edges first (under boxes)
      g.edges.forEach(function (e) {
        var a = lay.pos[e.from], b = lay.pos[e.to];
        if (!a || !b) return;
        var x1, y1, x2, y2, mx, my;
        if (e.back) {
          // route along the right side so it doesn't slice through boxes
          var off = 26 * k * scale;
          if (g.rankdir === 'LR') {
            x1 = TX(a.x + a.w / 2); y1 = TY(a.y); x2 = TX(b.x + b.w / 2); y2 = TY(b.y);
            var ya = TY(Math.min(a.y, b.y)) - off;
            ctx.setLineWidth(lw);
            ctx.drawLine(x1, y1, x1, ya); ctx.drawLine(x1, ya, x2, ya);
            drawArrow(ctx, x2, ya, x2, y2, lw);
            mx = (x1 + x2) / 2; my = ya;
          } else {
            x1 = TX(a.x + a.w); y1 = TY(a.y + a.h / 2); x2 = TX(b.x + b.w); y2 = TY(b.y + b.h / 2);
            var xr = TX(Math.max(a.x + a.w, b.x + b.w)) + off;
            ctx.setLineWidth(lw);
            ctx.drawLine(x1, y1, xr, y1); ctx.drawLine(xr, y1, xr, y2);
            drawArrow(ctx, xr, y2, x2, y2, lw);
            mx = xr; my = (y1 + y2) / 2;
          }
          if (!e.label) return;
          ctx.setFont(Math.max(minFs, uiPx(env, 12) * scale), '');
          var bm = ctx.measureText(e.label);
          ctx.setColor('#FFFFFF'); ctx.fillRect(mx - bm.width / 2 - 2, my - bm.height / 2 - 1, bm.width + 4, bm.height + 2);
          ctx.setColor('#000000'); ctx.fillText(e.label, mx - bm.width / 2, my - bm.height / 2);
          return;
        }
        if (g.rankdir === 'LR') {
          x1 = TX(a.x + a.w); y1 = TY(a.y + a.h / 2);
          x2 = TX(b.x); y2 = TY(b.y + b.h / 2);
        } else {
          x1 = TX(a.x + a.w / 2); y1 = TY(a.y + a.h);
          x2 = TX(b.x + b.w / 2); y2 = TY(b.y);
        }
        drawArrow(ctx, x1, y1, x2, y2, lw);
        if (e.label) {
          mx = (x1 + x2) / 2; my = (y1 + y2) / 2;
          ctx.setFont(Math.max(minFs, uiPx(env, 12) * scale), '');
          var m = ctx.measureText(e.label);
          ctx.setColor('#FFFFFF'); ctx.fillRect(mx - m.width / 2 - 2, my - m.height / 2 - 1, m.width + 4, m.height + 2);
          ctx.setColor('#000000'); ctx.fillText(e.label, mx - m.width / 2, my - m.height / 2);
        }
      });

      // nodes
      var fs = Math.max(minFs, Math.round(fontSize * scale));
      g.order.forEach(function (id) {
        var nd = lay.pos[id]; if (!nd) return;
        var x = TX(nd.x), y = TY(nd.y), bw = nd.w * scale, bh = nd.h * scale;
        ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, bw, bh);   // square corners
        ctx.setColor('#000000'); ctx.setLineWidth(lw); ctx.strokeRect(x, y, bw, bh);
        ctx.setFont(fs, '');
        var lbl = g.nodes[id].label, m = ctx.measureText(lbl);
        ctx.fillText(lbl, x + (bw - m.width) / 2, y + (bh - m.height) / 2);
      });

      ctx.unclip();

    }
  }).enter({ opacity: 1, scale: 1 });

  // Control cluster (always shown, embedded or not): [-] [+] [Fit].
  // Big touch targets on an OPAQUE panel — drawButton only strokes an outline,
  // so without a solid backing the graph lines bleed through and the glyphs
  // vanish on e-ink.
  // Round 4: joined plain keys (one shared 2px edge), natural size on tall
  // screens, on an opaque backing with no frame of its own.
  var bh2 = Math.max(48, uiPx(env, 60)), zw = uiPx(env, 72), ipad = GAP;
  var clusterW = zw * 3;
  var ox = w - PAD - clusterW;
  var cy0 = h - PAD - bh2;

  var cardY = cy0 - ipad - 4;
  var controls = ui.canvas({
    key: 'controls', x: 0, y: cardY, w: w, h: h - cardY, origin: 'widget', zones: true,
    deps: [w, h, Math.round(s.zoom * 100), bh2, zw], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(ox - ipad, cy0 - ipad, clusterW + ipad * 2, bh2 + ipad * 2);
      ctx.setColor('#000000');
      drawSegmented(ctx, env, ['−', '+', 'Fit'], ox, cy0, clusterW, bh2, -1,
                    ['zoom_out', 'zoom_in', 'fit_btn'], { size: FONT.body });

      // zoom % readout on its own opaque chip
      ctx.setFont(FONT.small, '');
      var zt = Math.round(s.zoom * 100) + '%';
      var zm = ctx.measureText(zt);
      var zry = Math.floor(cy0 + (bh2 - FONT.small) / 2);
      ctx.setColor('#FFFFFF'); ctx.fillRect(PAD - 4, zry - 4, zm.width + 8, FONT.small + 8);
      ctx.setColor('#000000'); ctx.fillText(zt, PAD, zry);
    }
  }).enter({ opacity: 1, scale: 1 });
  return ui.zstack({ key: 'dot' }, [graphCard, controls, ui.header(env, 'DOT Graph')]);
}
