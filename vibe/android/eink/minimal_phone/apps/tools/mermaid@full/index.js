// app.mermaid@full - tiny Mermaid viewer for modal explanations.
// Supports focused subsets: flowchart TD/LR and sequenceDiagram messages.

var CHORD_AUDIO_PAGES = [
  {
    title: 'Tap To Sound',
    text: 'A tap creates or refreshes the live synth, then feeds PCM chunks into one Android AudioTrack.',
    mermaid:
      'sequenceDiagram\n' +
      '  participant User\n' +
      '  participant Chords\n' +
      '  participant Synth\n' +
      '  participant AudioTrack\n' +
      '  User->>Chords: tap play / chord (input cost)\n' +
      '  Chords->>Synth: start/refresh (state + alloc)\n' +
      '  Synth->>AudioTrack: PCM chunks (CPU + copy)\n' +
      '  AudioTrack->>User: sound (hardware drain)\n'
  },
  {
    title: 'Chunk Loop',
    text: 'Progression playback is a producer ahead of the speaker: JS keeps chunks queued while AudioTrack drains them at hardware pace.',
    mermaid:
      'sequenceDiagram\n' +
      '  participant Timer\n' +
      '  participant Synth\n' +
      '  participant JNI\n' +
      '  participant AudioTrack\n' +
      '  Timer->>Synth: frames (schedule jitter)\n' +
      '  Synth->>JNI: PCM16 (CPU + buffer reuse)\n' +
      '  JNI->>AudioTrack: queue (copy + write)\n' +
      '  AudioTrack-->>Timer: refill before empty (deadline)\n'
  },
  {
    title: 'Reload Split',
    text: 'Hot reload preserves widget state, but live audio handles are module globals and are reset.',
    mermaid:
      'sequenceDiagram\n' +
      '  participant Reload\n' +
      '  participant State\n' +
      '  participant Module\n' +
      '  participant UI\n' +
      '  participant Audio\n' +
      '  Reload->>State: state kept (disk truth)\n' +
      '  Reload->>Module: globals reset (live cost)\n' +
      '  State->>UI: may show on (stale flag)\n' +
      '  Module->>Audio: handles null (no stream)\n' +
      '  Audio-->>UI: stop (repair state)\n'
  },
  {
    title: 'Desired Rule',
    text: 'Persistent state should store settings. Playback truth should come from live audio resources.',
    mermaid:
      'sequenceDiagram\n' +
      '  participant State\n' +
      '  participant UI\n' +
      '  participant Audio\n' +
      '  participant User\n' +
      '  State->>UI: settings only (cheap)\n' +
      '  UI->>Audio: ask live truth (sync check)\n' +
      '  Audio-->>UI: playing if handles exist (valid)\n' +
      '  Audio-->>UI: stopped if missing (repair)\n' +
      '  User->>Audio: next tap starts fresh (startup)\n'
  }
];

var GRAPH_X_PAD = 4;
var GRAPH_Y_PAD = 2;
var MSG_LABEL_GAP = 8;
var MSG_LABEL_PAD_X = 3;
var MSG_LABEL_PAD_Y = 2;

function pagesFor(env) {
  var p = env.params || {};
  if (p.kind === 'chords_audio') return CHORD_AUDIO_PAGES;
  if (p.pages && p.pages.length) return p.pages;
  return CHORD_AUDIO_PAGES;
}

function cleanLabel(s) {
  return (s || '').replace(/^["']|["']$/g, '');
}

function parseMermaid(src) {
  var lines = (src || '').split('\n');
  var nodes = {}, order = [], edges = [], rankdir = 'TD';
  function ensure(id, label) {
    if (!nodes[id]) { nodes[id] = { id: id, label: label || id }; order.push(id); }
    else if (label && label !== id) nodes[id].label = label;
    return nodes[id];
  }
  function nodeRef(raw) {
    raw = raw.replace(/;$/, '').trim();
    var m = /^([A-Za-z0-9_]+)\s*(?:\[(.*)\]|\((.*)\))?$/.exec(raw);
    if (!m) return { id: raw, label: raw };
    return { id: m[1], label: cleanLabel(m[2] || m[3] || m[1]) };
  }
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || line.indexOf('%%') === 0) continue;
    var fm = /^flowchart\s+(TD|TB|LR|RL)/i.exec(line);
    if (fm) { rankdir = fm[1].toUpperCase(); continue; }
    var parts = line.split(/\s*-->\s*/);
    if (parts.length >= 2) {
      var a = nodeRef(parts[0]), b = nodeRef(parts[1]);
      ensure(a.id, a.label); ensure(b.id, b.label);
      edges.push({ from: a.id, to: b.id });
    } else {
      var n = nodeRef(line);
      if (n.id) ensure(n.id, n.label);
    }
  }
  return { nodes: nodes, order: order, edges: edges, rankdir: rankdir };
}

function isSequence(src) {
  return /^\s*sequenceDiagram\b/i.test(src || '');
}

function parseSequence(src) {
  var lines = (src || '').split('\n');
  var parts = [], seen = {}, messages = [];
  function add(name) {
    name = (name || '').trim();
    if (!name || seen[name]) return;
    seen[name] = true;
    parts.push(name);
  }
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || line.indexOf('%%') === 0 || /^sequenceDiagram\b/i.test(line)) continue;
    var pm = /^participant\s+(.+)$/i.exec(line);
    if (pm) { add(pm[1]); continue; }
    var mm = /^(.+?)\s*(-{1,2}>>?)\s*(.+?)\s*:\s*(.+)$/.exec(line);
    if (mm) {
      var from = mm[1].trim(), to = mm[3].trim();
      add(from); add(to);
      messages.push({ from: from, to: to, dashed: mm[2].indexOf('--') === 0, text: mm[4].trim() });
    }
  }
  return { parts: parts, messages: messages };
}

function nodeRanks(g) {
  var rank = {}, incoming = {}, out = {};
  for (var i = 0; i < g.order.length; i++) {
    rank[g.order[i]] = 0;
    incoming[g.order[i]] = 0;
    out[g.order[i]] = [];
  }
  for (var e = 0; e < g.edges.length; e++) {
    incoming[g.edges[e].to] = (incoming[g.edges[e].to] || 0) + 1;
    out[g.edges[e].from].push(g.edges[e].to);
  }
  var q = [];
  for (var id in incoming) if (!incoming[id]) q.push(id);
  while (q.length) {
    var cur = q.shift(), next = out[cur] || [];
    for (var j = 0; j < next.length; j++) {
      if (rank[next[j]] < rank[cur] + 1) rank[next[j]] = rank[cur] + 1;
      incoming[next[j]]--;
      if (!incoming[next[j]]) q.push(next[j]);
    }
  }
  return rank;
}

function layoutGraph(g, ctx, w, h) {
  ctx.setFont(FONT.small);
  var rank = nodeRanks(g), layers = [], maxRank = 0;
  var maxLayer = 1;
  for (var i = 0; i < g.order.length; i++) {
    var id = g.order[i], r = rank[id] || 0;
    if (!layers[r]) layers[r] = [];
    layers[r].push(id);
    if (layers[r].length > maxLayer) maxLayer = layers[r].length;
    if (r > maxRank) maxRank = r;
  }
  var lr = g.rankdir === 'LR' || g.rankdir === 'RL';
  var pos = {}, boxW = 132, boxH = 50;
  var colGap = 42, rowGap = 28;
  var rawW = lr ? (maxRank + 1) * boxW + maxRank * colGap
                : maxLayer * boxW + (maxLayer - 1) * colGap;
  var rawH = lr ? maxLayer * boxH + (maxLayer - 1) * rowGap
                : (maxRank + 1) * boxH + maxRank * rowGap;
  var scale = Math.min((w - GRAPH_X_PAD * 2) / Math.max(1, rawW), (h - GRAPH_Y_PAD * 2) / Math.max(1, rawH));
  if (!isFinite(scale) || scale <= 0) scale = 1;
  scale = Math.min(1.65, scale);
  var ox = Math.max(GRAPH_X_PAD, (w - rawW * scale) / 2);
  var oy = Math.max(GRAPH_Y_PAD, (h - rawH * scale) / 2);
  for (var li = 0; li <= maxRank; li++) {
    var layer = layers[li] || [];
    var layerW = lr ? boxW : layer.length * boxW + Math.max(0, layer.length - 1) * colGap;
    var layerH = lr ? layer.length * boxH + Math.max(0, layer.length - 1) * rowGap : boxH;
    var centerX = lr ? li * (boxW + colGap) : (rawW - layerW) / 2;
    var centerY = lr ? (rawH - layerH) / 2 : li * (boxH + rowGap);
    for (var ni = 0; ni < layer.length; ni++) {
      var id2 = layer[ni];
      if (lr) {
        pos[id2] = {
          x: ox + centerX * scale,
          y: oy + (centerY + ni * (boxH + rowGap)) * scale,
          w: boxW * scale,
          h: boxH * scale
        };
      } else {
        pos[id2] = {
          x: ox + (centerX + ni * (boxW + colGap)) * scale,
          y: oy + centerY * scale,
          w: boxW * scale,
          h: boxH * scale
        };
      }
    }
  }
  return { pos: pos, scale: scale };
}

function arrow(ctx, x1, y1, x2, y2) {
  ctx.setLineWidth(2);
  ctx.drawLine(x1, y1, x2, y2);
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len, px = -uy, py = ux, sz = 8;
  var bx = x2 - ux * sz, by = y2 - uy * sz;
  ctx.fillPolygon([x2, y2, bx + px * sz * 0.55, by + py * sz * 0.55, bx - px * sz * 0.55, by - py * sz * 0.55]);
}

function fitNodeLabel(ctx, text, w, h, baseFs) {
  var pad = 8;
  for (var fs = baseFs; fs >= 9; fs--) {
    ctx.setFont(fs);
    var lines = wrapText(ctx, text, w - pad * 2);
    var lh = fs + 2;
    if (lines.length * lh <= h - pad) return { fs: fs, lines: lines, lh: lh };
  }
  ctx.setFont(9);
  var maxLines = Math.max(1, Math.floor((h - pad) / 11));
  var out = wrapText(ctx, text, w - pad * 2).slice(0, maxLines);
  if (out.length) {
    var last = out.length - 1;
    while (out[last].length > 1 && ctx.measureText(out[last] + '...').width > w - pad * 2) {
      out[last] = out[last].slice(0, -1);
    }
    if (out[last] !== text) out[last] += '...';
  }
  return { fs: 9, lines: out, lh: 11 };
}

function drawGraph(ctx, g, x, y, w, h) {
  var lay = layoutGraph(g, ctx, w, h);
  var pos = lay.pos;
  var used = 0;
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');
  for (var e = 0; e < g.edges.length; e++) {
    var a = pos[g.edges[e].from], b = pos[g.edges[e].to];
    if (!a || !b) continue;
    arrow(ctx, x + a.x + a.w / 2, y + a.y + a.h, x + b.x + b.w / 2, y + b.y);
  }
  var fs = Math.max(9, Math.round(FONT.small * lay.scale));
  ctx.setFont(fs);
  for (var i = 0; i < g.order.length; i++) {
    var n = g.nodes[g.order[i]], p = pos[n.id];
    if (!p) continue;
    used = Math.max(used, p.y + p.h);
    ctx.setColor('#FFFFFF'); ctx.fillRect(x + p.x, y + p.y, p.w, p.h);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x + p.x, y + p.y, p.w, p.h);
    var fit = fitNodeLabel(ctx, n.label, p.w, p.h, fs);
    var lines = fit.lines, lh = fit.lh, ty = y + p.y + Math.max(3, (p.h - lines.length * lh) / 2);
    for (var l = 0; l < lines.length; l++) {
      var m = ctx.measureText(lines[l]);
      ctx.fillText(lines[l], x + p.x + (p.w - m.width) / 2, ty + l * lh);
    }
  }
  ctx.unclip();
  return Math.min(h, used + GRAPH_Y_PAD);
}

function drawSeqArrow(ctx, x1, y, x2, dashed) {
  ctx.setLineWidth(2);
  if (dashed) {
    var dir = x2 >= x1 ? 1 : -1, step = 12 * dir, gap = 5 * dir, cur = x1;
    while ((dir > 0 && cur < x2) || (dir < 0 && cur > x2)) {
      var nx = cur + step;
      if ((dir > 0 && nx > x2) || (dir < 0 && nx < x2)) nx = x2;
      ctx.drawLine(cur, y, nx, y);
      cur = nx + gap;
    }
  } else {
    ctx.drawLine(x1, y, x2, y);
  }
  var dir2 = x2 >= x1 ? 1 : -1, sz = 8;
  ctx.fillPolygon([x2, y, x2 - dir2 * sz, y - sz * 0.55, x2 - dir2 * sz, y + sz * 0.55]);
}

function drawParticipant(ctx, name, cx, y, w, h, fs) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(cx - w / 2, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(cx - w / 2, y, w, h);
  var fit = fitNodeLabel(ctx, name, w, h, fs);
  var ty = y + Math.max(3, (h - fit.lines.length * fit.lh) / 2);
  for (var i = 0; i < fit.lines.length; i++) {
    var m = ctx.measureText(fit.lines[i]);
    ctx.fillText(fit.lines[i], cx - m.width / 2, ty + i * fit.lh);
  }
}

function drawSequence(ctx, seq, x, y, w, h) {
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');
  var n = Math.max(1, seq.parts.length);
  var headerH = 44, msgTop = 38, rowH = 54;
  var boxW = Math.min(118, Math.max(76, (w - GRAPH_X_PAD * 2) / n - 10));
  var rawH = headerH + msgTop + Math.max(1, seq.messages.length) * rowH + 8;
  var scale = Math.min((w - GRAPH_X_PAD * 2) / Math.max(1, n * boxW + (n - 1) * 24),
                       (h - GRAPH_Y_PAD * 2) / Math.max(1, rawH));
  if (!isFinite(scale) || scale <= 0) scale = 1;
  scale = Math.min(1.35, scale);
  var fs = Math.max(9, Math.round(FONT.small * scale));
  var top = y + Math.max(GRAPH_Y_PAD, (h - rawH * scale) / 2);
  var gap = n > 1 ? (w - GRAPH_X_PAD * 2 - boxW * scale) / (n - 1) : 0;
  var xs = {};
  for (var i = 0; i < n; i++) {
    var px = n > 1 ? x + GRAPH_X_PAD + boxW * scale / 2 + gap * i : x + w / 2;
    xs[seq.parts[i]] = px;
    drawParticipant(ctx, seq.parts[i], px, top, boxW * scale, headerH * scale, fs);
    ctx.setLineWidth(1);
    ctx.drawLine(px, top + headerH * scale, px, top + rawH * scale);
  }
  ctx.setFont(fs);
  for (var m = 0; m < seq.messages.length; m++) {
    var msg = seq.messages[m], yy = top + (headerH + msgTop + m * rowH) * scale;
    var x1 = xs[msg.from], x2 = xs[msg.to];
    if (x1 == null || x2 == null) continue;
    drawSeqArrow(ctx, x1, yy, x2, msg.dashed);
    var label = msg.text;
    var maxW = w - PAD * 2;
    var lines = wrapText(ctx, label, maxW);
    if (lines.length > 2) lines = lines.slice(0, 2);
    var labelH = lines.length * (fs + 2);
    var tx = (x1 + x2) / 2, ty = yy - labelH - MSG_LABEL_GAP - MSG_LABEL_PAD_Y;
    var bgW = 0;
    for (var bw = 0; bw < lines.length; bw++) bgW = Math.max(bgW, ctx.measureText(lines[bw]).width);
    var minTx = x + PAD + bgW / 2 + MSG_LABEL_PAD_X;
    var maxTx = x + w - PAD - bgW / 2 - MSG_LABEL_PAD_X;
    if (tx < minTx) tx = minTx;
    if (tx > maxTx) tx = maxTx;
    ctx.setColor('#FFFFFF');
    ctx.fillRect(tx - bgW / 2 - MSG_LABEL_PAD_X, ty - MSG_LABEL_PAD_Y,
                 bgW + MSG_LABEL_PAD_X * 2, labelH + MSG_LABEL_PAD_Y * 2);
    ctx.setColor('#000000');
    for (var l = 0; l < lines.length; l++) {
      var tw = ctx.measureText(lines[l]).width;
      ctx.fillText(lines[l], tx - tw / 2, ty + l * (fs + 2));
    }
  }
  ctx.unclip();
  return Math.min(h, top - y + rawH * scale);
}

function drawExplanation(ctx, text, x, y, w, h) {
  ctx.clip(x, y, w, h);
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var lines = wrapText(ctx, text || '', w);
  var lh = FONT.body + 4;
  var maxLines = Math.max(1, Math.floor(h / lh));
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    var last = lines.length - 1;
    while (lines[last].length > 1 && ctx.measureText(lines[last] + '...').width > w) {
      lines[last] = lines[last].slice(0, -1);
    }
    lines[last] += '...';
  }
  for (var i = 0; i < lines.length && i < maxLines; i++) {
    ctx.fillText(lines[i], x, y + i * lh);
  }
  ctx.unclip();
}

module.exports = {
  name: 'app.mermaid',
  params: {},

  init: function(env) {
    initState(env, { page: 0 });
  },

  render: function(ctx, env) {
    var pages = pagesFor(env), s = env.state;
    if (s.page >= pages.length) s.page = 0;
    if (env.cacheShared) env.cacheShared('_modalHdr', { title: pages[s.page].title });
    ctx.clear('#FFFFFF');

    var pagerH = uiCompactPagerHeight(env);
    var areaH = env.h - pagerH - GAP;
    var res = pageList(ctx, env, {
      items: pages.length,
      y: 0,
      h: areaH,
      rowH: areaH,
      cols: 1,
      stateKey: 'page',
      wrap: false,
      indicator: false,
      renderItem: function(i, x, y, w) {
        var p = pages[i];
        var minTextH = Math.min(70, Math.round(areaH * 0.12));
        var graphY = y + GRAPH_Y_PAD;
        var graphH = areaH - (graphY - y) - minTextH - GAP * 3;
        var usedH = isSequence(p.mermaid)
          ? drawSequence(ctx, parseSequence(p.mermaid), x, graphY, w, graphH)
          : drawGraph(ctx, parseMermaid(p.mermaid), x, graphY, w, graphH);
        usedH = Math.max(1, Math.min(graphH, Math.ceil(usedH || graphH)));

        ctx.setLineWidth(RULE);
        var lineY = graphY + usedH + GAP;
        var textY = lineY + GAP;
        ctx.drawLine(x + PAD, lineY, x + w - PAD, lineY);
        drawExplanation(ctx, p.text, x + PAD, textY, w - PAD * 2, Math.max(0, areaH - textY));
      }
    });

    if (res.page !== s.page && env.cacheShared) {
      env.cacheShared('_modalHdr', { title: pages[res.page].title });
    }
    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, env.h - GAP - pagerH, env.w - PAD * 2, pagerH);
  }
};
