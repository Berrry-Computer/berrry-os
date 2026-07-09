// app.mermaid@full - tiny Mermaid flowchart viewer for modal explanations.
// Supports a focused subset: flowchart TD/LR, A["label"], and A --> B.

var CHORD_AUDIO_PAGES = [
  {
    title: 'Tap To Sound',
    text: 'A tap creates or refreshes the live synth, then feeds PCM chunks into one Android AudioTrack.',
    mermaid:
      'flowchart TD\n' +
      '  tap["tap play / chord"] --> js["chords render() input"]\n' +
      '  js --> synth["synth start"]\n' +
      '  synth --> stream["AudioTrack stream"]\n' +
      '  stream --> write["write PCM16"]\n' +
      '  write --> speaker["speaker"]\n'
  },
  {
    title: 'Chunk Loop',
    text: 'Progression playback is a producer ahead of the speaker: JS keeps chunks queued while AudioTrack drains them at hardware pace.',
    mermaid:
      'flowchart TD\n' +
      '  timer["JS timer"] --> plan["next frames"]\n' +
      '  plan --> synth["synth float"]\n' +
      '  synth --> pcm["PCM16 bytes"]\n' +
      '  pcm --> jni["JNI copy"]\n' +
      '  jni --> track["AudioTrack queue"]\n' +
      '  track --> speaker["speaker drain"]\n' +
      '  track --> refill["refill before empty"]\n'
  },
  {
    title: 'Reload Split',
    text: 'Hot reload preserves widget state, but live audio handles are module globals and are reset.',
    mermaid:
      'flowchart TD\n' +
      '  reload["hot reload"] --> state["env.state persists"]\n' +
      '  reload --> vars["module vars reset"]\n' +
      '  state --> ui["UI says on"]\n' +
      '  vars --> dead["audio handles null"]\n' +
      '  ui --> mismatch["UI can disagree with audio"]\n' +
      '  dead --> mismatch\n'
  },
  {
    title: 'Desired Rule',
    text: 'Persistent state should store settings. Playback truth should come from live audio resources.',
    mermaid:
      'flowchart TD\n' +
      '  settings["persistent settings"] --> page["page / bpm / capo"]\n' +
      '  live["live audio truth"] --> synth["_synth exists"]\n' +
      '  synth --> playing["playing"]\n' +
      '  miss["_synth missing"] --> stopped["force stopped"]\n' +
      '  stopped --> fresh["next tap starts fresh stream"]\n'
  }
];

var GRAPH_X_PAD = 4;
var GRAPH_Y_PAD = 2;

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
    while (out[last].length > 1 && ctx.measureText(out[last] + '..').width > w - pad * 2) {
      out[last] = out[last].slice(0, -1);
    }
    if (out[last] !== text) out[last] += '..';
  }
  return { fs: 9, lines: out, lh: 11 };
}

function drawGraph(ctx, g, x, y, w, h) {
  var lay = layoutGraph(g, ctx, w, h);
  var pos = lay.pos;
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
}

function drawExplanation(ctx, text, x, y, w, h) {
  ctx.clip(x, y, w, h);
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var lines = wrapText(ctx, text || '', w);
  var lh = FONT.body + 4;
  for (var i = 0; i < lines.length && y + i * lh < y + h; i++) {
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
        var textH = Math.min(96, Math.round(areaH * 0.16));
        var graphY = y + GRAPH_Y_PAD;
        var graphH = areaH - (graphY - y) - textH - GAP * 3;
        drawGraph(ctx, parseMermaid(p.mermaid), x, graphY, w, graphH);

        ctx.setLineWidth(RULE);
        ctx.drawLine(x + PAD, graphY + graphH + GAP, x + w - PAD, graphY + graphH + GAP);
        drawExplanation(ctx, p.text, x + PAD, graphY + graphH + GAP * 2, w - PAD * 2, textH);
      }
    });

    if (res.page !== s.page && env.cacheShared) {
      env.cacheShared('_modalHdr', { title: pages[res.page].title });
    }
    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, env.h - GAP - pagerH, env.w - PAD * 2, pagerH);
  }
};
