// Compact Mermaid renderer shared by pager/page widgets.
// It handles the Mermaid diagram families with native e-ink primitives:
// exact SVG parity is out of scope, but valid Mermaid source should render as
// an intelligible diagram or structured syntax view instead of going blank.

var GRAPH_X_PAD = 4;
var GRAPH_Y_PAD = 2;
var MSG_LABEL_GAP = 8;
var MSG_LABEL_PAD_X = 3;
var MSG_LABEL_PAD_Y = 2;

function trim(s) { return (s == null ? '' : String(s)).replace(/^\s+|\s+$/g, ''); }
function clamp01(n) { return Math.max(0, Math.min(1, n)); }
function cleanLabel(s) {
  return trim(s).replace(/^["'`]|["'`]$/g, '').replace(/<br\s*\/?>/ig, ' ');
}

function stripDirectives(src) {
  var lines = (src || '').split('\n'), out = [], inFront = false;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var t = trim(line);
    if (i === 0 && t === '---') { inFront = true; continue; }
    if (inFront) {
      if (t === '---') inFront = false;
      continue;
    }
    if (!t || t.indexOf('%%') === 0) continue;
    if (/^%%\{/.test(t)) continue;
    out.push(line);
  }
  return out;
}

function diagramType(src) {
  var lines = stripDirectives(src);
  for (var i = 0; i < lines.length; i++) {
    var t = trim(lines[i]);
    if (!t) continue;
    if (/^(graph|flowchart)\b/i.test(t)) return 'flowchart';
    if (/^sequenceDiagram\b/i.test(t)) return 'sequence';
    if (/^classDiagram(?:-v2)?\b/i.test(t)) return 'class';
    if (/^stateDiagram(?:-v2)?\b/i.test(t)) return 'state';
    if (/^erDiagram\b/i.test(t)) return 'er';
    if (/^journey\b/i.test(t)) return 'journey';
    if (/^gantt\b/i.test(t)) return 'gantt';
    if (/^pie\b/i.test(t)) return 'pie';
    if (/^gitGraph\b/i.test(t)) return 'git';
    if (/^mindmap\b/i.test(t)) return 'mindmap';
    if (/^timeline\b/i.test(t)) return 'timeline';
    if (/^quadrantChart\b/i.test(t)) return 'quadrant';
    if (/^requirementDiagram\b/i.test(t)) return 'requirement';
    if (/^sankey-beta\b/i.test(t)) return 'sankey';
    if (/^xyChart-beta\b/i.test(t)) return 'xychart';
    if (/^block-beta\b/i.test(t)) return 'block';
    if (/^packet-beta\b/i.test(t)) return 'packet';
    if (/^architecture-beta\b/i.test(t)) return 'architecture';
    if (/^c4\w*\b/i.test(t)) return 'c4';
    break;
  }
  return 'flowchart';
}

function graphNew(rankdir) {
  return { nodes: {}, order: [], edges: [], rankdir: rankdir || 'TD' };
}
function graphEnsure(g, id, label, shape) {
  id = trim(id);
  if (!id) return null;
  if (!g.nodes[id]) {
    g.nodes[id] = { id: id, label: cleanLabel(label || id), shape: shape || 'rect' };
    g.order.push(id);
  } else {
    if (label && cleanLabel(label) !== id) g.nodes[id].label = cleanLabel(label);
    if (shape) g.nodes[id].shape = shape;
  }
  return g.nodes[id];
}

function addNodeLine(g, id, text) {
  var n = graphEnsure(g, id, id, 'record');
  if (!n.lines) n.lines = [];
  if (text) n.lines.push(cleanLabel(text));
}

function parseNodeRef(raw) {
  raw = trim(raw).replace(/;$/, '');
  raw = raw.replace(/^&/, '');
  raw = raw.replace(/^:::\w+/, '');
  var m;
  m = /^([A-Za-z0-9_.:-]+)\s*\[\((.*)\)\]$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'cylinder' };
  m = /^([A-Za-z0-9_.:-]+)\s*\(\((.*)\)\)$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'circle' };
  m = /^([A-Za-z0-9_.:-]+)\s*\{\{(.*)\}\}$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'hex' };
  m = /^([A-Za-z0-9_.:-]+)\s*\{(.*)\}$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'diamond' };
  m = /^([A-Za-z0-9_.:-]+)\s*>\s*(.*)\]$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'flag' };
  m = /^([A-Za-z0-9_.:-]+)\s*\[\[(.*)\]\]$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'double' };
  m = /^([A-Za-z0-9_.:-]+)\s*\[(.*)\]$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'rect' };
  m = /^([A-Za-z0-9_.:-]+)\s*\((.*)\)$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'round' };
  m = /^([A-Za-z0-9_.:-]+)\s*"([^"]+)"$/.exec(raw);
  if (m) return { id: m[1], label: cleanLabel(m[2]), shape: 'rect' };
  m = /^([A-Za-z0-9_.:-]+)$/.exec(raw);
  if (m) return { id: m[1], label: m[1], shape: 'rect' };
  return { id: raw, label: raw, shape: 'rect' };
}

function splitEdge(line) {
  var best = null, quote = null, bracket = 0, paren = 0, brace = 0;
  function inNodeLabel() { return quote || bracket > 0 || paren > 0 || brace > 0; }
  function edgeAt(i) {
    var s = line.slice(i);
    var m = /^(?:<)?[-.=ox]+(?:\|[^|]*\|)?[-.=ox]*(?:>|x|o)?/.exec(s);
    if (!m || m[0].length < 2) return null;
    if (m[0].indexOf('-') < 0 && m[0].indexOf('=') < 0 && m[0].indexOf('.') < 0) return null;
    return m[0];
  }
  for (var i = 0; i < line.length; i++) {
    var c = line[i], prev = i > 0 ? line[i - 1] : '';
    if (quote) {
      if (c === quote && prev !== '\\') quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '[') { bracket++; continue; }
    if (c === ']') { if (bracket > 0) bracket--; continue; }
    if (c === '(') { paren++; continue; }
    if (c === ')') { if (paren > 0) paren--; continue; }
    if (c === '{') { brace++; continue; }
    if (c === '}') { if (brace > 0) brace--; continue; }
    if (inNodeLabel()) continue;
    var op = edgeAt(i);
    if (op) { best = { index: i, op: op, end: i + op.length }; break; }
  }
  if (!best) return null;
  var left = trim(line.slice(0, best.index));
  var right = trim(line.slice(best.end));
  var label = '';
  var lm = /\|([^|]+)\|/.exec(best.op);
  if (lm) label = cleanLabel(lm[1]);
  var leadLabel = /^\|([^|]+)\|\s*(.+)$/.exec(right);
  if (leadLabel) {
    label = cleanLabel(leadLabel[1]);
    right = trim(leadLabel[2]);
  }
  var colon = right.indexOf(':');
  if (!label && colon >= 0 && colon < 40) {
    label = cleanLabel(right.slice(0, colon));
    right = trim(right.slice(colon + 1));
  }
  return { left: left, right: right, op: best.op, label: label };
}

function parseGraph(src) {
  var lines = stripDirectives(src), g = graphNew('TD'), stack = [];
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line) continue;
    var fm = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)/i.exec(line);
    if (fm) { g.rankdir = fm[1].toUpperCase(); continue; }
    var sm = /^subgraph\s+(.+)$/i.exec(line);
    if (sm) {
      var sg = parseNodeRef(sm[1]);
      graphEnsure(g, 'subgraph_' + stack.length + '_' + sg.id, sg.label, 'round');
      stack.push(sg.id);
      continue;
    }
    if (/^end$/i.test(line)) { stack.pop(); continue; }
    if (/^(classDef|class|style|linkStyle|click|direction)\b/i.test(line)) continue;
    var edge = splitEdge(line);
    if (edge) {
      var a = parseNodeRef(edge.left), b = parseNodeRef(edge.right);
      graphEnsure(g, a.id, a.label, a.shape);
      graphEnsure(g, b.id, b.label, b.shape);
      g.edges.push({
        from: a.id,
        to: b.id,
        label: edge.label,
        dashed: edge.op.indexOf('.') >= 0,
        thick: edge.op.indexOf('=') >= 0,
        open: edge.op.indexOf('o') >= 0,
        cross: edge.op.indexOf('x') >= 0
      });
      continue;
    }
    var n = parseNodeRef(line);
    if (n.id && !/^[{};]+$/.test(n.id)) graphEnsure(g, n.id, n.label, n.shape);
  }
  return g;
}

function parseSequence(src) {
  var lines = stripDirectives(src);
  var parts = [], seen = {}, messages = [], boxes = [];
  function add(name, label) {
    name = trim(name);
    if (!name || seen[name]) return;
    seen[name] = true;
    parts.push({ id: name, label: cleanLabel(label || name) });
  }
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^sequenceDiagram\b/i.test(line)) continue;
    var pm = /^(participant|actor)\s+([A-Za-z0-9_.:-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pm) { add(pm[2], pm[3] || pm[2]); continue; }
    var bm = /^box(?:\s+(.+))?$/i.exec(line);
    if (bm) { boxes.push(cleanLabel(bm[1] || 'box')); continue; }
    var am = /^(activate|deactivate|destroy)\s+([A-Za-z0-9_.:-]+)/i.exec(line);
    if (am) { add(am[2]); messages.push({ kind: am[1].toLowerCase(), who: am[2], text: am[1] + ' ' + am[2] }); continue; }
    var nm = /^note\s+(over|left of|right of)\s+([^:]+):\s*(.+)$/i.exec(line);
    if (nm) {
      var targets = nm[2].split(/\s*,\s*/);
      for (var nt = 0; nt < targets.length; nt++) add(targets[nt]);
      messages.push({ kind: 'note', where: nm[1].toLowerCase(), targets: targets, text: cleanLabel(nm[3]) });
      continue;
    }
    var bs = /^(opt|loop|alt|par|critical|break)\s*(.*)$/i.exec(line);
    if (bs) { messages.push({ kind: 'blockStart', block: bs[1], text: cleanLabel(bs[2] || bs[1]) }); continue; }
    var bm2 = /^(else|and|option)\s*(.*)$/i.exec(line);
    if (bm2) { messages.push({ kind: 'blockMid', block: bm2[1], text: cleanLabel(bm2[2] || bm2[1]) }); continue; }
    if (/^end$/i.test(line)) { messages.push({ kind: 'blockEnd', text: 'end' }); continue; }
    if (/^(create|autonumber|rect)\b/i.test(line)) {
      messages.push({ kind: 'note', text: line });
      continue;
    }
    var mm = /^(.+?)\s*(-{1,2}|={1,2})[)>x]*>{1,2}\+?-?\s*(.+?)\s*:\s*(.+)$/.exec(line);
    if (mm) {
      var from = trim(mm[1]), to = trim(mm[3]);
      add(from); add(to);
      messages.push({ from: from, to: to, dashed: mm[2].indexOf('--') === 0, text: cleanLabel(mm[4]) });
    }
  }
  return { parts: parts, messages: messages, boxes: boxes };
}

function parseClass(src) {
  var g = graphNew('TD'), lines = stripDirectives(src);
  var current = null;
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^classDiagram/i.test(line) || /^(direction|namespace|classDef|style)\b/i.test(line)) continue;
    if (/^}$/.test(line)) { current = null; continue; }
    var cm = /^class\s+([A-Za-z0-9_.:-]+)(?:\s*\{)?/i.exec(line);
    if (cm) {
      graphEnsure(g, cm[1], cm[1], 'record');
      current = line.indexOf('{') >= 0 ? cm[1] : null;
      continue;
    }
    if (current && !/^[{}]$/.test(line)) { addNodeLine(g, current, line); continue; }
    var rm = /^([A-Za-z0-9_.:-]+)\s+([<|>*o.{}-]+|--|<\|--|--\|>|<\|..\s*)\s+([A-Za-z0-9_.:-]+)(?:\s*:\s*(.*))?/.exec(line);
    if (rm) {
      graphEnsure(g, rm[1], rm[1], 'record');
      graphEnsure(g, rm[3], rm[3], 'record');
      g.edges.push({ from: rm[1], to: rm[3], label: cleanLabel(rm[4] || rm[2]), dashed: rm[2].indexOf('..') >= 0 });
      continue;
    }
    var mm = /^([A-Za-z0-9_.:-]+)\s*:\s*(.+)$/.exec(line);
    if (mm) addNodeLine(g, mm[1], mm[2]);
  }
  return g;
}

function parseClassDiagram(src) {
  var lines = stripDirectives(src);
  var out = { classes: {}, order: [], rels: [], rankdir: 'TD' };
  var current = null;

  function ensure(name) {
    name = trim(name);
    if (!name) return null;
    if (!out.classes[name]) {
      out.classes[name] = { id: name, name: name, attrs: [], methods: [] };
      out.order.push(name);
    }
    return out.classes[name];
  }

  function addMember(cls, raw) {
    raw = cleanLabel(raw);
    if (!raw) return;
    var target = raw.indexOf('(') >= 0 || /^[+\-#~]?\w+\s*\(/.test(raw) ? cls.methods : cls.attrs;
    target.push(raw);
  }

  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^classDiagram/i.test(line)) continue;
    var dm = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(line);
    if (dm) { out.rankdir = dm[1].toUpperCase(); continue; }
    if (/^(namespace|classDef|style|cssClass|click|link)\b/i.test(line)) continue;
    if (/^}$/.test(line)) { current = null; continue; }

    var cm = /^class\s+([A-Za-z0-9_.:-]+)(?:\s*\{)?/i.exec(line);
    if (cm) {
      current = line.indexOf('{') >= 0 ? cm[1] : null;
      ensure(cm[1]);
      continue;
    }
    if (current && !/^[{}]$/.test(line)) {
      addMember(ensure(current), line);
      continue;
    }

    var rel = /^([A-Za-z0-9_.:-]+)\s+([<|>*o.{}.-]+)\s+([A-Za-z0-9_.:-]+)(?:\s*:\s*(.*))?$/.exec(line);
    if (rel) {
      ensure(rel[1]); ensure(rel[3]);
      out.rels.push({ from: rel[1], to: rel[3], op: rel[2], label: cleanLabel(rel[4] || '') });
      continue;
    }

    var mm = /^([A-Za-z0-9_.:-]+)\s*:\s*(.+)$/.exec(line);
    if (mm) {
      addMember(ensure(mm[1]), mm[2]);
      continue;
    }
  }
  return out;
}

function parseState(src) {
  var g = graphNew('TD'), lines = stripDirectives(src);
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^stateDiagram/i.test(line) || /^(direction|state\s+\w+\s*\{)$/i.test(line) || /^end$/i.test(line)) continue;
    var sm = /^state\s+"?([^"]+)"?\s+as\s+([A-Za-z0-9_.:-]+)/i.exec(line);
    if (sm) { graphEnsure(g, sm[2], sm[1], 'round'); continue; }
    var edge = /(.+?)\s*-->\s*(.+?)(?:\s*:\s*(.+))?$/.exec(line);
    if (edge) {
      var a = parseNodeRef(edge[1]), b = parseNodeRef(edge[2]);
      graphEnsure(g, a.id, a.id === '[*]' ? 'start/end' : a.label, a.id === '[*]' ? 'circle' : 'round');
      graphEnsure(g, b.id, b.id === '[*]' ? 'start/end' : b.label, b.id === '[*]' ? 'circle' : 'round');
      g.edges.push({ from: a.id, to: b.id, label: cleanLabel(edge[3] || '') });
      continue;
    }
    graphEnsure(g, line, line, 'round');
  }
  return g;
}

function parseStateDiagram(src) {
  var lines = stripDirectives(src);
  var out = { states: {}, order: [], transitions: [], notes: [], rankdir: 'TD' };
  var endCount = 0;
  function ensure(id, label, terminalKind) {
    id = trim(id);
    if (!id) return null;
    if (!out.states[id]) {
      out.states[id] = { id: id, label: cleanLabel(label || id), terminal: !!terminalKind, terminalKind: terminalKind || '' };
      out.order.push(id);
    } else if (label) {
      out.states[id].label = cleanLabel(label);
    }
    return out.states[id];
  }
  function terminalId(raw, isTo) {
    raw = trim(raw);
    if (raw !== '[*]') return raw;
    if (isTo) return '__state_end_' + (++endCount);
    return '__state_start';
  }
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^stateDiagram/i.test(line) || /^end$/i.test(line)) continue;
    var dm = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(line);
    if (dm) { out.rankdir = dm[1].toUpperCase(); continue; }
    if (/^state\s+[A-Za-z0-9_.:-]+\s*\{$/i.test(line)) continue;
    var sm = /^state\s+"?([^"]+)"?\s+as\s+([A-Za-z0-9_.:-]+)/i.exec(line);
    if (sm) { ensure(sm[2], sm[1]); continue; }
    var note = /^note\s+(?:right of|left of|over)\s+([A-Za-z0-9_.:-]+)\s*:\s*(.+)$/i.exec(line);
    if (note) { ensure(note[1]); out.notes.push({ state: note[1], text: cleanLabel(note[2]) }); continue; }
    var edge = /^(.+?)\s*-->\s*(.+?)(?:\s*:\s*(.+))?$/.exec(line);
    if (edge) {
      var rawFrom = trim(edge[1]), rawTo = trim(edge[2]);
      var from = terminalId(rawFrom, false), to = terminalId(rawTo, true);
      ensure(from, rawFrom === '[*]' ? '' : rawFrom, rawFrom === '[*]' ? 'start' : '');
      ensure(to, rawTo === '[*]' ? '' : rawTo, rawTo === '[*]' ? 'end' : '');
      out.transitions.push({ from: from, to: to, label: cleanLabel(edge[3] || '') });
      continue;
    }
    ensure(line);
  }
  return out;
}

function parseER(src) {
  var g = graphNew('TD'), lines = stripDirectives(src);
  var current = null;
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (current && line === '}') { current = null; continue; }
    if (!line || /^erDiagram/i.test(line) || line === '}') continue;
    if (current && !/^[{}]$/.test(line)) {
      var field = /^([A-Za-z0-9_.:-]+)\s+([A-Za-z0-9_.:-]+)(?:\s+(.+))?$/.exec(line);
      addNodeLine(g, current, field ? (field[1] + ' ' + field[2]) : line);
      continue;
    }
    var rm = /^([A-Za-z0-9_.:-]+)\s+([|o}{.-]+)\s+([A-Za-z0-9_.:-]+)\s*:\s*(.*)$/.exec(line);
    if (rm) {
      graphEnsure(g, rm[1], rm[1], 'record');
      graphEnsure(g, rm[3], rm[3], 'record');
      g.edges.push({ from: rm[1], to: rm[3], label: cleanLabel(rm[4] || rm[2]) });
      continue;
    }
    var em = /^([A-Za-z0-9_.:-]+)\s*\{/.exec(line);
    if (em) {
      graphEnsure(g, em[1], em[1], 'record');
      current = em[1];
    }
  }
  return g;
}

function parseERDiagram(src) {
  var lines = stripDirectives(src);
  var out = { entities: {}, order: [], rels: [], rankdir: 'TD' };
  var current = null;

  function ensure(name) {
    name = trim(name);
    if (!name) return null;
    if (!out.entities[name]) {
      out.entities[name] = { id: name, name: name, attrs: [] };
      out.order.push(name);
    }
    return out.entities[name];
  }

  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (current && line === '}') { current = null; continue; }
    if (!line || /^erDiagram/i.test(line) || line === '}') continue;
    var dm = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(line);
    if (dm) { out.rankdir = dm[1].toUpperCase(); continue; }
    if (current && !/^[{}]$/.test(line)) {
      var field = /^([A-Za-z0-9_.:-]+)\s+([A-Za-z0-9_.:-]+)(?:\s+(.+))?$/.exec(line);
      ensure(current).attrs.push(cleanLabel(field ? (field[1] + ' ' + field[2]) : line));
      continue;
    }
    var rel = /^([A-Za-z0-9_.:-]+)\s+([|o}{.-]+)\s+([A-Za-z0-9_.:-]+)\s*:\s*(.*)$/.exec(line);
    if (rel) {
      ensure(rel[1]); ensure(rel[3]);
      out.rels.push({
        from: rel[1],
        to: rel[3],
        op: rel[2],
        label: cleanLabel(rel[4] || '')
      });
      continue;
    }
    var em = /^([A-Za-z0-9_.:-]+)\s*\{/.exec(line);
    if (em) {
      ensure(em[1]);
      current = em[1];
    }
  }
  return out;
}

function parseMindmap(src) {
  var lines = stripDirectives(src), out = { nodes: [], byId: {}, root: '', maxDepth: 0 }, stack = [];
  var baseLevel = null;
  for (var i = 0; i < lines.length; i++) {
    var raw = lines[i];
    var line = trim(raw);
    if (!line || /^mindmap/i.test(line)) continue;
    var indent = raw.match(/^\s*/)[0].length;
    var level = Math.floor(indent / 2);
    if (baseLevel == null) baseLevel = level;
    var depth = Math.max(0, level - baseLevel);
    var ref = parseNodeRef(line.replace(/^[-*]\s*/, ''));
    var id = 'm' + i;
    var parent = depth > 0 ? stack[depth - 1] : '';
    var node = { id: id, label: ref.label, depth: depth, parent: parent, children: [], shape: depth ? 'rect' : 'circle' };
    out.nodes.push(node);
    out.byId[id] = node;
    if (!out.root) out.root = id;
    if (parent && out.byId[parent]) out.byId[parent].children.push(id);
    stack[depth] = id;
    stack.length = depth + 1;
    out.maxDepth = Math.max(out.maxDepth, depth);
  }
  return out;
}

function parseListDiagram(src, headingRe) {
  var lines = stripDirectives(src), items = [], section = '';
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || headingRe.test(line)) continue;
    if (/^(title|dateFormat|axisFormat|excludes|todayMarker|accTitle|accDescr)\b/i.test(line)) continue;
    if (/^section\s+(.+)/i.test(line)) { section = cleanLabel(line.replace(/^section\s+/i, '')); continue; }
    items.push({ section: section, text: cleanLabel(line) });
  }
  return items;
}

function parseTimeMs(raw) {
  raw = trim(raw).replace(/,/g, '');
  var m = /^([0-9.]+)\s*(ms|s|sec|secs)?$/i.exec(raw);
  if (!m) return 0;
  var n = parseFloat(m[1]) || 0;
  return /^s|^sec/i.test(m[2] || '') ? n * 1000 : n;
}

function taskId(label, explicit) {
  explicit = trim(explicit || '');
  if (explicit && !/^(active|done|crit|milestone)$/i.test(explicit)) return explicit;
  return trim(label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'task';
}

function parseGantt(src) {
  var lines = stripDirectives(src), out = { title: '', tasks: [], byId: {}, max: 0 }, section = '';
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^gantt\b/i.test(line)) continue;
    var tm = /^title\s+(.+)/i.exec(line);
    if (tm) { out.title = cleanLabel(tm[1]); continue; }
    if (/^(dateFormat|axisFormat|excludes|todayMarker|accTitle|accDescr)\b/i.test(line)) continue;
    var sm = /^section\s+(.+)/i.exec(line);
    if (sm) { section = cleanLabel(sm[1]); continue; }
    var p = line.split(':');
    if (p.length < 2) continue;
    var label = cleanLabel(p.shift());
    var bits = p.join(':').split(',').map(function(bit) { return trim(bit); }).filter(Boolean);
    if (bits.length < 2) {
      var lone = { section: section, id: taskId(label), label: label, start: 0, dur: 1, deps: [] };
      out.tasks.push(lone);
      out.byId[lone.id] = lone;
      out.max = Math.max(out.max, 1);
      continue;
    }
    while (bits.length && /^(active|done|crit|milestone)$/i.test(bits[0])) bits.shift();
    var id = bits.length >= 3 ? taskId(label, bits.shift()) : taskId(label);
    var startToken = bits[0] || '0ms';
    var deps = [];
    var start = parseTimeMs(startToken);
    var after = /^after\s+(.+)$/i.exec(startToken);
    if (after) {
      deps = after[1].split(/\s+/).map(function(s) { return trim(s); }).filter(Boolean);
      start = 0;
      for (var d = 0; d < deps.length; d++) {
        var prev = out.byId[deps[d]];
        if (prev) start = Math.max(start, prev.start + prev.dur);
      }
    }
    var dur = parseTimeMs(bits[1]);
    if (dur <= 0) dur = 1;
    var task = { section: section, id: id, label: label, start: start, dur: dur, deps: deps };
    out.tasks.push(task);
    out.byId[id] = task;
    out.max = Math.max(out.max, start + dur);
  }
  if (out.max <= 0) out.max = 1;
  return out;
}

function parsePie(src) {
  var lines = stripDirectives(src), items = [], title = '';
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^pie\b/i.test(line)) continue;
    var tm = /^title\s+(.+)/i.exec(line);
    if (tm) { title = cleanLabel(tm[1]); continue; }
    var m = /^"?([^":]+)"?\s*:\s*([0-9.]+)/.exec(line);
    if (m) items.push({ label: cleanLabel(m[1]), value: parseFloat(m[2]) || 0 });
  }
  return { title: title, items: items };
}

function parseGit(src) {
  var lines = stripDirectives(src), items = [];
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^gitGraph\b/i.test(line)) continue;
    items.push(cleanLabel(line));
  }
  return items;
}

function parseQuadrant(src) {
  var lines = stripDirectives(src), out = { title: '', x0: '', x1: '', y0: '', y1: '', items: [] };
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^quadrantChart\b/i.test(line)) continue;
    var tm = /^title\s+(.+)/i.exec(line);
    if (tm) { out.title = cleanLabel(tm[1]); continue; }
    var xm = /^x-axis\s+(.+?)\s*-->\s*(.+)$/i.exec(line);
    if (xm) { out.x0 = cleanLabel(xm[1]); out.x1 = cleanLabel(xm[2]); continue; }
    var ym = /^y-axis\s+(.+?)\s*-->\s*(.+)$/i.exec(line);
    if (ym) { out.y0 = cleanLabel(ym[1]); out.y1 = cleanLabel(ym[2]); continue; }
    if (/^quadrant-[1-4]\b/i.test(line)) continue;
    var m = /^([^:]+):\s*\[\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\]/.exec(line);
    if (m) out.items.push({ label: cleanLabel(m[1]), x: parseFloat(m[2]) || 0, y: parseFloat(m[3]) || 0 });
  }
  return out;
}

function parseRequirement(src) {
  var lines = stripDirectives(src), out = { nodes: [], rels: [] }, cur = null;
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^requirementDiagram\b/i.test(line)) continue;
    if (cur && line === '}') { out.nodes.push(cur); cur = null; continue; }
    var bm = /^(requirement|functionalRequirement|interfaceRequirement|performanceRequirement|physicalRequirement|designConstraint|element)\s+([A-Za-z0-9_.:-]+)\s*\{?/i.exec(line);
    if (bm) { cur = { kind: bm[1], id: bm[2], props: {} }; if (line.indexOf('{') < 0) { out.nodes.push(cur); cur = null; } continue; }
    if (cur) {
      var pm = /^([A-Za-z0-9_.:-]+)\s*:\s*(.+)$/.exec(line);
      if (pm) cur.props[pm[1].toLowerCase()] = cleanLabel(pm[2]);
      continue;
    }
    var rm = /^([A-Za-z0-9_.:-]+)\s*-\s*([A-Za-z0-9_.:-]+)\s*->\s*([A-Za-z0-9_.:-]+)$/.exec(line);
    if (rm) out.rels.push({ from: rm[1], kind: rm[2], to: rm[3] });
  }
  if (cur) out.nodes.push(cur);
  return out;
}

function parseSankey(src) {
  var lines = stripDirectives(src), rows = [];
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^sankey-beta\b/i.test(line)) continue;
    var p = line.split(',');
    if (p.length >= 3) rows.push({ from: cleanLabel(p[0]), to: cleanLabel(p[1]), value: parseFloat(p[2]) || 0 });
  }
  return rows;
}

function parseXYChart(src) {
  var lines = stripDirectives(src), out = { title: '', labels: [], bars: [], line: [], y0: 0, y1: 100 };
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^xyChart-beta\b/i.test(line)) continue;
    var tm = /^title\s+"?([^"]+)"?/i.exec(line);
    if (tm) { out.title = cleanLabel(tm[1]); continue; }
    var xm = /^x-axis\s*\[(.*)\]/i.exec(line);
    if (xm) { out.labels = xm[1].split(',').map(function(s) { return cleanLabel(s); }); continue; }
    var ym = /^y-axis\s+"?[^"]*"?\s*([0-9.-]+)\s*-->\s*([0-9.-]+)/i.exec(line);
    if (ym) { out.y0 = parseFloat(ym[1]) || 0; out.y1 = parseFloat(ym[2]) || 100; continue; }
    var bm = /^bar\s*\[(.*)\]/i.exec(line);
    if (bm) { out.bars = bm[1].split(',').map(function(s) { return parseFloat(s) || 0; }); continue; }
    var lm = /^line\s*\[(.*)\]/i.exec(line);
    if (lm) { out.line = lm[1].split(',').map(function(s) { return parseFloat(s) || 0; }); continue; }
  }
  return out;
}

function parsePacket(src) {
  var lines = stripDirectives(src), out = { title: '', fields: [] };
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^packet-beta\b/i.test(line)) continue;
    var tm = /^title\s+(.+)/i.exec(line);
    if (tm) { out.title = cleanLabel(tm[1]); continue; }
    var fm = /^([0-9]+)\s*-\s*([0-9]+)\s*:\s*"?([^"]+)"?/i.exec(line);
    if (fm) out.fields.push({ a: parseInt(fm[1], 10), b: parseInt(fm[2], 10), label: cleanLabel(fm[3]) });
  }
  return out;
}

function parseBlock(src) {
  var lines = stripDirectives(src), out = { columns: 1, nodes: [], byId: {}, edges: [] };
  function ensure(id, label) {
    id = trim(id);
    if (!id || /^(-->|---|<--)$/.test(id) || /^-+$/.test(id)) return null;
    if (!out.byId[id]) {
      out.byId[id] = { id: id, label: cleanLabel(label || id) };
      out.nodes.push(out.byId[id]);
    } else if (label && cleanLabel(label) !== id) {
      out.byId[id].label = cleanLabel(label);
    }
    return out.byId[id];
  }
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^block-beta\b/i.test(line)) continue;
    var cm = /^columns\s+([0-9]+)/i.exec(line);
    if (cm) { out.columns = Math.max(1, parseInt(cm[1], 10) || 1); continue; }
    var parts = line.split(/\s*-->\s*/);
    if (parts.length > 1) {
      for (var p = 0; p < parts.length; p++) {
        var ref = parseNodeRef(parts[p]);
        ensure(ref.id, ref.label);
        if (p > 0) {
          var prev = parseNodeRef(parts[p - 1]);
          out.edges.push({ from: prev.id, to: ref.id });
        }
      }
      continue;
    }
    var re = /([A-Za-z0-9_.:-]+)\s*(?:\["([^"]+)"\])?/g, m;
    while ((m = re.exec(line))) {
      ensure(m[1], m[2] || m[1]);
    }
  }
  return out;
}

function parseArchitecture(src) {
  var lines = stripDirectives(src), out = { groups: [], groupById: {}, services: [], byId: {}, links: [] };
  function ensureGroup(id, label, kind) {
    if (!out.groupById[id]) {
      out.groupById[id] = { id: id, label: cleanLabel(label || id), kind: cleanLabel(kind || ''), services: [] };
      out.groups.push(out.groupById[id]);
    }
    return out.groupById[id];
  }
  function ensureService(id, label, kind, group) {
    if (!out.byId[id]) {
      out.byId[id] = { id: id, label: cleanLabel(label || id), kind: cleanLabel(kind || ''), group: group || '' };
      out.services.push(out.byId[id]);
    } else {
      if (label && cleanLabel(label) !== id) out.byId[id].label = cleanLabel(label);
      if (kind) out.byId[id].kind = cleanLabel(kind);
      if (group) out.byId[id].group = group;
    }
    if (group) {
      var g = ensureGroup(group, group, '');
      if (g.services.indexOf(id) < 0) g.services.push(id);
    }
    return out.byId[id];
  }
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^architecture-beta\b/i.test(line)) continue;
    var gm = /^group\s+([A-Za-z0-9_.:-]+)(?:\(([^)]*)\))?\[([^\]]+)\]/i.exec(line);
    if (gm) { ensureGroup(gm[1], gm[3], gm[2] || ''); continue; }
    var sm = /^service\s+([A-Za-z0-9_.:-]+)(?:\(([^)]*)\))?\[([^\]]+)\](?:\s+in\s+([A-Za-z0-9_.:-]+))?/i.exec(line);
    if (sm) { ensureService(sm[1], sm[3], sm[2] || '', sm[4] || ''); continue; }
    var lm = /^([A-Za-z0-9_.-]+)(?::([A-Z]))?\s*--\s*(?:([A-Z]):)?([A-Za-z0-9_.-]+)/i.exec(line);
    if (lm) {
      ensureService(lm[1], lm[1], '', '');
      ensureService(lm[4], lm[4], '', '');
      out.links.push({ from: lm[1], to: lm[4], fromSide: lm[2] || '', toSide: lm[3] || '' });
    }
  }
  return out;
}

function parseC4(src) {
  var lines = stripDirectives(src), out = { title: '', nodes: [], byId: {}, rels: [] };
  function ensure(id, label, kind) {
    if (!out.byId[id]) {
      out.byId[id] = { id: id, label: cleanLabel(label || id), kind: cleanLabel(kind || 'System') };
      out.nodes.push(out.byId[id]);
    } else {
      if (label && cleanLabel(label) !== id) out.byId[id].label = cleanLabel(label);
      if (kind) out.byId[id].kind = cleanLabel(kind);
    }
    return out.byId[id];
  }
  for (var i = 0; i < lines.length; i++) {
    var line = trim(lines[i]);
    if (!line || /^c4\w*/i.test(line)) continue;
    var tm = /^title\s+(.+)/i.exec(line);
    if (tm) { out.title = cleanLabel(tm[1]); continue; }
    var nm = /^(Person|System|Container|Component|Boundary)\s*\(\s*([A-Za-z0-9_.:-]+)\s*,\s*"([^"]+)"/i.exec(line);
    if (nm) { ensure(nm[2], nm[3], nm[1]); continue; }
    var rm = /^Rel\s*\(\s*([A-Za-z0-9_.:-]+)\s*,\s*([A-Za-z0-9_.:-]+)\s*,\s*"([^"]+)"/i.exec(line);
    if (rm) {
      ensure(rm[1], rm[1], '');
      ensure(rm[2], rm[2], '');
      out.rels.push({ from: rm[1], to: rm[2], label: cleanLabel(rm[3]) });
    }
  }
  return out;
}

function nodeRanks(g) {
  var rank = {}, incoming = {}, out = {};
  for (var i = 0; i < g.order.length; i++) {
    rank[g.order[i]] = 0;
    incoming[g.order[i]] = 0;
    out[g.order[i]] = [];
  }
  for (var e = 0; e < g.edges.length; e++) {
    if (!out[g.edges[e].from]) out[g.edges[e].from] = [];
    if (incoming[g.edges[e].to] == null) incoming[g.edges[e].to] = 0;
    incoming[g.edges[e].to]++;
    out[g.edges[e].from].push(g.edges[e].to);
  }
  var q = [];
  for (var id in incoming) if (!incoming[id]) q.push(id);
  if (!q.length && g.order.length) q.push(g.order[0]);
  var guard = 0;
  while (q.length && guard++ < 1000) {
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
  var rank = nodeRanks(g), layers = [], maxRank = 0, maxLayer = 1;
  var maxLines = 1;
  for (var i = 0; i < g.order.length; i++) {
    var id = g.order[i], r = rank[id] || 0;
    if (!layers[r]) layers[r] = [];
    layers[r].push(id);
    var n = g.nodes[id];
    maxLines = Math.max(maxLines, 1 + ((n && n.lines && n.lines.length) || 0));
    if (layers[r].length > maxLayer) maxLayer = layers[r].length;
    if (r > maxRank) maxRank = r;
  }
  var lr = g.rankdir === 'LR' || g.rankdir === 'RL';
  var boxW = g.order.length > 8 ? 118 : 146, boxH = Math.max(54, 34 + maxLines * 17);
  var colGap = 42, rowGap = 28;
  var rawW = lr ? (maxRank + 1) * boxW + maxRank * colGap
                : maxLayer * boxW + Math.max(0, maxLayer - 1) * colGap;
  var rawH = lr ? maxLayer * boxH + Math.max(0, maxLayer - 1) * rowGap
                : (maxRank + 1) * boxH + maxRank * rowGap;
  var scale = Math.min((w - GRAPH_X_PAD * 2) / Math.max(1, rawW), (h - GRAPH_Y_PAD * 2) / Math.max(1, rawH));
  if (!isFinite(scale) || scale <= 0) scale = 1;
  // Fill the screen we have: no fixed upscale cap (type grows with it, see
  // drawGraph), and when height binds, widen the boxes into the spare width
  // instead of centring a narrow column.
  var cols = lr ? maxRank + 1 : maxLayer;
  var spareW = (w - GRAPH_X_PAD * 2) / scale - rawW;
  if (spareW > 0) {
    var grow = Math.min(spareW / cols, boxW * 1.4);
    boxW += grow;
    rawW += grow * cols;
  }
  var ox = Math.max(GRAPH_X_PAD, (w - rawW * scale) / 2);
  var oy = Math.max(GRAPH_Y_PAD, (h - rawH * scale) / 2);
  var pos = {};
  for (var li = 0; li <= maxRank; li++) {
    var layer = layers[li] || [];
    var layerW = lr ? boxW : layer.length * boxW + Math.max(0, layer.length - 1) * colGap;
    var layerH = lr ? layer.length * boxH + Math.max(0, layer.length - 1) * rowGap : boxH;
    var centerX = lr ? li * (boxW + colGap) : (rawW - layerW) / 2;
    var centerY = lr ? (rawH - layerH) / 2 : li * (boxH + rowGap);
    for (var ni = 0; ni < layer.length; ni++) {
      var id2 = layer[ni];
      pos[id2] = lr
        ? { x: ox + centerX * scale, y: oy + (centerY + ni * (boxH + rowGap)) * scale, w: boxW * scale, h: boxH * scale }
        : { x: ox + (centerX + ni * (boxW + colGap)) * scale, y: oy + centerY * scale, w: boxW * scale, h: boxH * scale };
    }
  }
  return { pos: pos, scale: scale, lr: lr };
}

function drawDashed(ctx, x1, y1, x2, y2) {
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len, cur = 0;
  while (cur < len) {
    var end = Math.min(len, cur + 10);
    ctx.drawLine(x1 + ux * cur, y1 + uy * cur, x1 + ux * end, y1 + uy * end);
    cur += 16;
  }
}

function arrow(ctx, x1, y1, x2, y2, dashed) {
  ctx.setLineWidth(2);
  if (dashed) drawDashed(ctx, x1, y1, x2, y2);
  else ctx.drawLine(x1, y1, x2, y2);
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len, px = -uy, py = ux, sz = 8;
  var bx = x2 - ux * sz, by = y2 - uy * sz;
  ctx.fillPolygon([x2, y2, bx + px * sz * 0.55, by + py * sz * 0.55, bx - px * sz * 0.55, by - py * sz * 0.55]);
}

function fitNodeLabel(ctx, text, w, h, baseFs) {
  var pad = 8;
  text = String(text || '').replace(/\n/g, ' ');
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
    while (out[last].length > 1 && ctx.measureText(out[last] + '...').width > w - pad * 2) out[last] = out[last].slice(0, -1);
    if (out[last] !== text) out[last] += '...';
  }
  return { fs: 9, lines: out, lh: 11 };
}

function drawNodeBox(ctx, n, x, y, w, h) {
  ctx.setColor('#FFFFFF');
  if (n.shape === 'circle') ctx.fillCircle(x + w / 2, y + h / 2, Math.min(w, h) / 2);
  else if (n.shape === 'diamond') ctx.fillPolygon([x + w / 2, y, x + w, y + h / 2, x + w / 2, y + h, x, y + h / 2]);
  else if (n.shape === 'hex') ctx.fillPolygon([x + w * 0.18, y, x + w * 0.82, y, x + w, y + h / 2, x + w * 0.82, y + h, x + w * 0.18, y + h, x, y + h / 2]);
  else ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  if (n.shape === 'circle') ctx.drawCircle(x + w / 2, y + h / 2, Math.min(w, h) / 2);
  else if (n.shape === 'diamond') drawPolyOutline(ctx, [x + w / 2, y, x + w, y + h / 2, x + w / 2, y + h, x, y + h / 2]);
  else if (n.shape === 'hex') drawPolyOutline(ctx, [x + w * 0.18, y, x + w * 0.82, y, x + w, y + h / 2, x + w * 0.82, y + h, x + w * 0.18, y + h, x, y + h / 2]);
  else {
    if (n.shape === 'record') ctx.setLineWidth(1);
    ctx.strokeRect(x, y, w, h);
    if (n.shape === 'double') ctx.strokeRect(x + 4, y + 4, w - 8, h - 8);
    if (n.shape === 'record' && n.lines && n.lines.length) {
      ctx.setLineWidth(1);
      ctx.drawLine(x, y + Math.min(h - 16, 28), x + w, y + Math.min(h - 16, 28));
    }
    if (n.shape === 'cylinder') {
      ctx.drawLine(x, y + 10, x + w, y + 10);
      ctx.drawLine(x, y + h - 10, x + w, y + h - 10);
    }
  }
}

function drawPolyOutline(ctx, pts) {
  for (var i = 0; i < pts.length; i += 2) {
    var ni = (i + 2) % pts.length;
    ctx.drawLine(pts[i], pts[i + 1], pts[ni], pts[ni + 1]);
  }
}

function drawGraph(ctx, g, x, y, w, h) {
  if (!g.order.length) return drawStructured(ctx, ['No diagram nodes found'], x, y, w, h);
  var lay = layoutGraph(g, ctx, w, h), pos = lay.pos, used = 0;
  // Type scales with the layout; fitNodeLabel still shrinks what won't fit.
  var fs = Math.max(FONT.small, Math.min(30, Math.round(FONT.small * lay.scale)));
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');
  for (var e = 0; e < g.edges.length; e++) {
    var edge = g.edges[e], a = pos[edge.from], b = pos[edge.to];
    if (!a || !b) continue;
    var x1 = x + a.x + (lay.lr ? a.w : a.w / 2);
    var y1 = y + a.y + (lay.lr ? a.h / 2 : a.h);
    var x2 = x + b.x + (lay.lr ? 0 : b.w / 2);
    var y2 = y + b.y + (lay.lr ? b.h / 2 : 0);
    arrow(ctx, x1, y1, x2, y2, edge.dashed);
    if (edge.label) {
      ctx.setFont(fs);
      var lx = (x1 + x2) / 2, ly = (y1 + y2) / 2 - fs - 2;
      var m = ctx.measureText(edge.label);
      ctx.setColor('#FFFFFF'); ctx.fillRect(lx - m.width / 2 - 6, ly - 4, m.width + 12, fs + 4);
      ctx.setColor('#000000'); ctx.fillText(edge.label, lx - m.width / 2, ly);
    }
  }
  for (var i = 0; i < g.order.length; i++) {
    var n = g.nodes[g.order[i]], p = pos[n.id];
    if (!p) continue;
    used = Math.max(used, p.y + p.h);
    drawNodeBox(ctx, n, x + p.x, y + p.y, p.w, p.h);
    if (n.shape === 'record' && n.lines && n.lines.length) {
      drawRecordLabel(ctx, n, x + p.x, y + p.y, p.w, p.h, fs);
    } else {
      var fit = fitNodeLabel(ctx, n.label, p.w, p.h, fs);
      var lines = fit.lines, lh = fit.lh, ty = y + p.y + Math.max(3, (p.h - lines.length * lh) / 2);
      for (var l = 0; l < lines.length; l++) {
        var tm = ctx.measureText(lines[l]);
        ctx.fillText(lines[l], x + p.x + (p.w - tm.width) / 2, ty + l * lh);
      }
    }
  }
  ctx.unclip();
  return Math.min(h, used + GRAPH_Y_PAD);
}

function stateLayoutModel(st) {
  var g = graphNew(st.rankdir || 'TD');
  for (var i = 0; i < st.order.length; i++) {
    var s = st.states[st.order[i]];
    var n = graphEnsure(g, s.id, s.label, s.terminal ? 'circle' : 'round');
    n.stateKind = s.terminalKind || '';
  }
  for (var t = 0; t < st.transitions.length; t++) {
    g.edges.push({ from: st.transitions[t].from, to: st.transitions[t].to, label: st.transitions[t].label });
  }
  return g;
}

function drawStateDiagram(ctx, st, x, y, w, h) {
  if (!st.order.length) return drawStructured(ctx, ['No states found'], x, y, w, h);
  var lay = layoutGraph(stateLayoutModel(st), ctx, w, h);
  var pos = lay.pos, used = 0;
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');

  for (var t = 0; t < st.transitions.length; t++) {
    var tr = st.transitions[t], a = pos[tr.from], b = pos[tr.to];
    if (!a || !b) continue;
    var x1 = x + a.x + (lay.lr ? a.w : a.w / 2);
    var y1 = y + a.y + (lay.lr ? a.h / 2 : a.h);
    var x2 = x + b.x + (lay.lr ? 0 : b.w / 2);
    var y2 = y + b.y + (lay.lr ? b.h / 2 : 0);
    ctx.setLineWidth(1);
    arrow(ctx, x1, y1, x2, y2, false);
    if (tr.label) drawStateEdgeLabel(ctx, tr.label, x1, y1, x2, y2, FONT.small);
  }

  var fs = FONT.small;
  var occupied = [];
  for (var i = 0; i < st.order.length; i++) {
    var state = st.states[st.order[i]], p = pos[state.id];
    if (!p) continue;
    used = Math.max(used, p.y + p.h);
    drawStateNode(ctx, state, x + p.x, y + p.y, p.w, p.h, fs);
    occupied.push({ x: x + p.x, y: y + p.y, w: p.w, h: p.h });
  }

  for (var n = 0; n < st.notes.length; n++) {
    var note = st.notes[n], np = pos[note.state];
    if (!np) continue;
    drawStateNote(ctx, note.text, x + np.x, y + np.y, np.w, np.h, x, y, w, h, occupied, fs);
  }
  ctx.unclip();
  return Math.min(h, used + GRAPH_Y_PAD);
}

function drawStateEdgeLabel(ctx, label, x1, y1, x2, y2, fs) {
  fs = Math.min(12, fs);
  ctx.setFont(fs);
  var lx = x1 + (x2 - x1) * 0.72, ly = y1 + (y2 - y1) * 0.55 - fs - 2;
  var text = cleanLabel(label);
  while (text.length > 1 && ctx.measureText(text + '...').width > 150) text = text.slice(0, -1);
  if (text !== cleanLabel(label)) text += '...';
  var m = ctx.measureText(text);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(lx - m.width / 2 - 4, ly - 3, m.width + 8, fs + 5);
  ctx.setColor('#000000');
  ctx.fillText(text, lx - m.width / 2, ly);
}

function drawStateNode(ctx, state, x, y, w, h, fs) {
  if (state.terminal) {
    var cx = x + w / 2, cy = y + h / 2, r = Math.min(13, Math.max(7, Math.min(w, h) / 2 - 3));
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, r + 1);
    ctx.setColor('#000000');
    if (state.terminalKind === 'end') {
      ctx.drawCircle(cx, cy, r);
      ctx.fillCircle(cx, cy, Math.max(3, r - 5));
    } else {
      ctx.fillCircle(cx, cy, r);
    }
    return;
  }
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(x, y, w, h);
  var fit = fitNodeLabel(ctx, state.label, w, h, fs);
  var ty = y + Math.max(3, (h - fit.lines.length * fit.lh) / 2);
  ctx.setFont(fit.fs);
  for (var i = 0; i < fit.lines.length; i++) {
    var m = ctx.measureText(fit.lines[i]);
    ctx.fillText(fit.lines[i], x + (w - m.width) / 2, ty + i * fit.lh);
  }
}

function rectsOverlap(a, b, pad) {
  pad = pad || 0;
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

function drawStateNote(ctx, text, sx, sy, sw, sh, fullX, fullY, fullW, fullH, occupied, fs) {
  var noteW = Math.min(150, Math.max(80, fullW * 0.28));
  var lines = wrapText(ctx, text, noteW - 10).slice(0, 3);
  var noteH = Math.max(24, lines.length * (fs + 1) + 8);
  var sideY = Math.max(fullY + GRAPH_Y_PAD, Math.min(fullY + fullH - GRAPH_Y_PAD - noteH, sy + Math.max(0, (sh - noteH) / 2)));
  var candidates = [
    { x: fullX + fullW - PAD - noteW, y: sideY },
    { x: fullX + PAD, y: sideY },
    { x: sx + sw + 8, y: sideY },
    { x: sx - noteW - 8, y: sideY },
    { x: sx + Math.max(0, (sw - noteW) / 2), y: sy + sh + 18 },
    { x: sx + Math.max(0, (sw - noteW) / 2), y: sy - noteH - 18 }
  ];
  var chosen = null, bestScore = -1;
  for (var c = 0; c < candidates.length; c++) {
    var cand = {
      x: Math.max(fullX + PAD, Math.min(fullX + fullW - PAD - noteW, candidates[c].x)),
      y: Math.max(fullY + GRAPH_Y_PAD, Math.min(fullY + fullH - GRAPH_Y_PAD - noteH, candidates[c].y)),
      w: noteW,
      h: noteH
    };
    var overlaps = false, score = Math.abs((cand.x + cand.w / 2) - (sx + sw / 2));
    for (var o = 0; o < occupied.length; o++) {
      if (rectsOverlap(cand, occupied[o], 8)) { overlaps = true; score -= 10000; break; }
    }
    var graphCenter = { x: fullX + fullW * 0.25, y: fullY + fullH * 0.33, w: fullW * 0.5, h: fullH * 0.44 };
    if (rectsOverlap(cand, graphCenter, 0)) score -= 300;
    if (!chosen || score > bestScore) { chosen = cand; bestScore = score; }
    if (!overlaps && score > 0) break;
  }
  var nx = chosen.x, ny = chosen.y;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(nx, ny, noteW, noteH);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(nx, ny, noteW, noteH);
  ctx.setFont(fs);
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], nx + 5, ny + 4 + i * (fs + 1));
}

function classLayoutModel(cls) {
  var g = graphNew(cls.rankdir || 'TD');
  for (var i = 0; i < cls.order.length; i++) {
    var c = cls.classes[cls.order[i]];
    var n = graphEnsure(g, c.id, c.name, 'record');
    n.lines = (c.attrs || []).concat(c.methods || []);
  }
  for (var r = 0; r < cls.rels.length; r++) {
    g.edges.push({ from: cls.rels[r].from, to: cls.rels[r].to, label: cls.rels[r].label, dashed: cls.rels[r].op.indexOf('..') >= 0 });
  }
  return g;
}

function drawClassDiagram(ctx, cls, x, y, w, h) {
  if (!cls.order.length) return drawStructured(ctx, ['No classes found'], x, y, w, h);
  var lay = layoutGraph(classLayoutModel(cls), ctx, w, h);
  var pos = lay.pos;
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');

  for (var r = 0; r < cls.rels.length; r++) {
    var rel = cls.rels[r], a = pos[rel.from], b = pos[rel.to];
    if (!a || !b) continue;
    var x1 = x + a.x + (lay.lr ? a.w : a.w / 2);
    var y1 = y + a.y + (lay.lr ? a.h / 2 : a.h);
    var x2 = x + b.x + (lay.lr ? 0 : b.w / 2);
    var y2 = y + b.y + (lay.lr ? b.h / 2 : 0);
    drawClassRelation(ctx, x1, y1, x2, y2, rel);
    if (rel.label) drawEdgeLabel(ctx, rel.label, x1, y1, x2, y2, FONT.small);
  }

  var fs = FONT.small;
  var used = 0;
  for (var i = 0; i < cls.order.length; i++) {
    var c = cls.classes[cls.order[i]], p = pos[c.id];
    if (!p) continue;
    used = Math.max(used, p.y + p.h);
    drawClassBox(ctx, c, x + p.x, y + p.y, p.w, p.h, fs);
  }
  ctx.unclip();
  return Math.min(h, used + GRAPH_Y_PAD);
}

function drawClassRelation(ctx, x1, y1, x2, y2, rel) {
  var dashed = rel.op.indexOf('..') >= 0;
  ctx.setLineWidth(1);
  if (dashed) drawDashed(ctx, x1, y1, x2, y2);
  else ctx.drawLine(x1, y1, x2, y2);
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len, px = -uy, py = ux, sz = 9;
  if (rel.op.indexOf('|>') >= 0 || rel.op.indexOf('<|') >= 0) {
    ctx.setColor('#FFFFFF');
    ctx.fillPolygon([x2, y2, x2 - ux * sz + px * sz * 0.55, y2 - uy * sz + py * sz * 0.55, x2 - ux * sz - px * sz * 0.55, y2 - uy * sz - py * sz * 0.55]);
    ctx.setColor('#000000');
    drawPolyOutline(ctx, [x2, y2, x2 - ux * sz + px * sz * 0.55, y2 - uy * sz + py * sz * 0.55, x2 - ux * sz - px * sz * 0.55, y2 - uy * sz - py * sz * 0.55]);
  } else if (rel.op.indexOf('*') >= 0 || rel.op.indexOf('o') >= 0) {
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(x2, y2, 5);
    ctx.setColor('#000000');
    ctx.drawCircle(x2, y2, 5);
  } else {
    ctx.fillPolygon([x2, y2, x2 - ux * sz + px * sz * 0.45, y2 - uy * sz + py * sz * 0.45, x2 - ux * sz - px * sz * 0.45, y2 - uy * sz - py * sz * 0.45]);
  }
}

function drawEdgeLabel(ctx, label, x1, y1, x2, y2, fs) {
  ctx.setFont(fs);
  var lx = (x1 + x2) / 2, ly = (y1 + y2) / 2 - 16;
  var m = ctx.measureText(label);
  ctx.setColor('#FFFFFF'); ctx.fillRect(lx - m.width / 2 - 6, ly - 4, m.width + 12, fs + 4);
  ctx.setColor('#000000'); ctx.fillText(label, lx - m.width / 2, ly);
}

function drawClassBox(ctx, c, x, y, w, h, fs) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(x, y, w, h);
  var titleH = Math.min(h - 18, Math.max(22, fs + 10));
  var attrH = c.attrs.length ? Math.min(Math.max(16, c.attrs.length * (fs + 1) + 8), Math.max(16, (h - titleH) * 0.48)) : 0;
  ctx.drawLine(x, y + titleH, x + w, y + titleH);
  if (c.methods.length) ctx.drawLine(x, y + titleH + attrH, x + w, y + titleH + attrH);

  ctx.setFont(fs);
  var title = cleanLabel(c.name);
  while (title.length > 1 && ctx.measureText(title + '...').width > w - 10) title = title.slice(0, -1);
  if (title !== cleanLabel(c.name)) title += '...';
  var tm = ctx.measureText(title);
  ctx.fillText(title, x + (w - tm.width) / 2, y + Math.max(4, (titleH - fs) / 2));
  drawClassMembers(ctx, c.attrs, x + 5, y + titleH + 4, w - 10, attrH - 6, Math.max(8, fs - 2));
  drawClassMembers(ctx, c.methods, x + 5, y + titleH + attrH + 4, w - 10, h - titleH - attrH - 6, Math.max(8, fs - 2));
}

function drawClassMembers(ctx, lines, x, y, w, h, fs) {
  if (!lines || !lines.length || h <= 0) return;
  ctx.setFont(fs);
  var yy = y, maxY = y + h - fs;
  for (var i = 0; i < lines.length && yy <= maxY; i++) {
    var line = cleanLabel(lines[i]);
    while (line.length > 1 && ctx.measureText(line + '...').width > w) line = line.slice(0, -1);
    if (line !== cleanLabel(lines[i])) line += '...';
    ctx.fillText(line, x, yy);
    yy += fs + 2;
  }
}

function erLayoutModel(er) {
  var g = graphNew(er.rankdir || 'TD');
  for (var i = 0; i < er.order.length; i++) {
    var ent = er.entities[er.order[i]];
    var n = graphEnsure(g, ent.id, ent.name, 'record');
    n.lines = ent.attrs || [];
  }
  for (var r = 0; r < er.rels.length; r++) {
    g.edges.push({ from: er.rels[r].from, to: er.rels[r].to, label: er.rels[r].label });
  }
  return g;
}

function drawERDiagram(ctx, er, x, y, w, h) {
  if (!er.order.length) return drawStructured(ctx, ['No entities found'], x, y, w, h);
  var lay = layoutGraph(erLayoutModel(er), ctx, w, h);
  var pos = lay.pos, used = 0;
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');
  for (var r = 0; r < er.rels.length; r++) {
    var rel = er.rels[r], a = pos[rel.from], b = pos[rel.to];
    if (!a || !b) continue;
    var x1 = x + a.x + (lay.lr ? a.w : a.w / 2);
    var y1 = y + a.y + (lay.lr ? a.h / 2 : a.h);
    var x2 = x + b.x + (lay.lr ? 0 : b.w / 2);
    var y2 = y + b.y + (lay.lr ? b.h / 2 : 0);
    ctx.setLineWidth(1);
    ctx.drawLine(x1, y1, x2, y2);
    drawERMarkers(ctx, rel.op, x1, y1, x2, y2, FONT.small);
    if (rel.label) drawERLabel(ctx, rel.label, x1, y1, x2, y2, FONT.small);
  }
  var fs = FONT.small;
  for (var i = 0; i < er.order.length; i++) {
    var ent = er.entities[er.order[i]], p = pos[ent.id];
    if (!p) continue;
    used = Math.max(used, p.y + p.h);
    drawEntityBox(ctx, ent, x + p.x, y + p.y, p.w, p.h, fs);
  }
  ctx.unclip();
  return Math.min(h, used + GRAPH_Y_PAD);
}

function drawERMarkers(ctx, op, x1, y1, x2, y2, fs) {
  var left = op.slice(0, 2), right = op.slice(-2);
  var dx = x2 - x1, dy = y2 - y1, len = Math.sqrt(dx * dx + dy * dy) || 1;
  var ux = dx / len, uy = dy / len;
  ctx.setFont(fs);
  ctx.setColor('#FFFFFF');
  var lm = ctx.measureText(left), rm = ctx.measureText(right);
  var lx = x1 + ux * 14, ly = y1 + uy * 14 - fs / 2;
  var rx = x2 - ux * 14, ry = y2 - uy * 14 - fs / 2;
  ctx.fillRect(lx - lm.width / 2 - 2, ly - 2, lm.width + 4, fs + 4);
  ctx.fillRect(rx - rm.width / 2 - 2, ry - 2, rm.width + 4, fs + 4);
  ctx.setColor('#000000');
  ctx.fillText(left, lx - lm.width / 2, ly);
  ctx.fillText(right, rx - rm.width / 2, ry);
}

function drawERLabel(ctx, label, x1, y1, x2, y2, fs) {
  ctx.setFont(fs);
  var vertical = Math.abs(y2 - y1) >= Math.abs(x2 - x1);
  var ly = (y1 + y2) / 2 + (vertical ? -fs / 2 : -18);
  var m = ctx.measureText(label);
  var tx = vertical ? (Math.max(x1, x2) + 18) : ((x1 + x2) / 2 - m.width / 2);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(tx - 4, ly - 3, m.width + 8, fs + 5);
  ctx.setColor('#000000');
  ctx.fillText(label, tx, ly);
}

function drawEntityBox(ctx, ent, x, y, w, h, fs) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(x, y, w, h);
  var titleH = Math.min(h - 16, Math.max(24, fs + 10));
  if (ent.attrs && ent.attrs.length) ctx.drawLine(x, y + titleH, x + w, y + titleH);
  ctx.setFont(fs);
  var title = cleanLabel(ent.name);
  while (title.length > 1 && ctx.measureText(title + '...').width > w - 10) title = title.slice(0, -1);
  if (title !== cleanLabel(ent.name)) title += '...';
  var tm = ctx.measureText(title);
  ctx.fillText(title, x + (w - tm.width) / 2, y + Math.max(4, (titleH - fs) / 2));
  drawClassMembers(ctx, ent.attrs, x + 5, y + titleH + 5, w - 10, h - titleH - 8, Math.max(8, fs - 2));
}

function drawRecordLabel(ctx, n, x, y, w, h, fs) {
  var titleFs = Math.max(9, fs);
  var bodyFs = Math.max(8, fs - 2);
  var headerH = Math.min(h - 16, 28);
  ctx.setFont(titleFs);
  ctx.setColor('#000000');
  var label = cleanLabel(n.label || n.id);
  var mt = ctx.measureText(label);
  if (mt.width > w - 8) {
    while (label.length > 1 && ctx.measureText(label + '...').width > w - 8) label = label.slice(0, -1);
    label += '...';
    mt = ctx.measureText(label);
  }
  ctx.fillText(label, x + (w - mt.width) / 2, y + Math.max(3, (headerH - titleFs) / 2));

  ctx.setFont(bodyFs);
  var yy = y + headerH + 4;
  var maxY = y + h - bodyFs - 3;
  for (var i = 0; i < n.lines.length && yy <= maxY; i++) {
    var line = cleanLabel(n.lines[i]);
    while (line.length > 1 && ctx.measureText(line + '...').width > w - 10) line = line.slice(0, -1);
    if (line !== cleanLabel(n.lines[i])) line += '...';
    ctx.fillText(line, x + 5, yy);
    yy += bodyFs + 2;
  }
}

function drawSeqArrow(ctx, x1, y, x2, dashed) {
  ctx.setLineWidth(2);
  if (dashed) drawDashed(ctx, x1, y, x2, y);
  else ctx.drawLine(x1, y, x2, y);
  var dir = x2 >= x1 ? 1 : -1, sz = 8;
  ctx.fillPolygon([x2, y, x2 - dir * sz, y - sz * 0.55, x2 - dir * sz, y + sz * 0.55]);
}

function drawParticipant(ctx, label, cx, y, w, h, fs) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(cx - w / 2, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(cx - w / 2, y, w, h);
  var fit = fitNodeLabel(ctx, label, w, h, fs);
  var ty = y + Math.max(3, (h - fit.lines.length * fit.lh) / 2);
  for (var i = 0; i < fit.lines.length; i++) {
    var m = ctx.measureText(fit.lines[i]);
    ctx.fillText(fit.lines[i], cx - m.width / 2, ty + i * fit.lh);
  }
}

function sequenceRowUnits(messages) {
  var out = [], total = 0;
  for (var i = 0; i < messages.length; i++) {
    var msg = messages[i] || {}, u = 1.0;
    if (msg.kind === 'note') u = 1.22;
    else if (msg.kind === 'blockStart' || msg.kind === 'blockMid' || msg.kind === 'blockEnd') u = 1.12;
    else if (msg.kind === 'activate' || msg.kind === 'deactivate' || msg.kind === 'destroy') u = 0.82;
    var text = msg.text || '';
    if (text.length > 28) u += 0.18;
    if (text.length > 46) u += 0.16;
    out.push(u);
    total += u;
  }
  return { units: out, total: total || 1 };
}

function drawSequence(ctx, seq, x, y, w, h) {
  ctx.clip(x, y, w, h);
  ctx.setColor('#000000');
  var n = Math.max(1, seq.parts.length);
  if (!seq.parts.length) seq.parts.push({ id: 'A', label: 'Participant' });
  var headerH = 44, msgTop = 42, rowH = 66;
  var rows = sequenceRowUnits(seq.messages);
  var boxW = Math.min(118, Math.max(76, (w - GRAPH_X_PAD * 2) / n - 10));
  var rawH = headerH + msgTop + Math.max(1, rows.total) * rowH + 8;
  var scale = Math.min((w - GRAPH_X_PAD * 2) / Math.max(1, n * boxW + (n - 1) * 24), (h - GRAPH_Y_PAD * 2) / Math.max(1, rawH));
  if (!isFinite(scale) || scale <= 0) scale = 1;
  scale = Math.min(1.35, scale);
  var fs = rowH * scale < FONT.small + 8 ? Math.max(9, Math.floor(rowH * scale - 6)) : FONT.small;
  var top = y + Math.max(GRAPH_Y_PAD, (h - rawH * scale) / 2);
  var gap = n > 1 ? (w - GRAPH_X_PAD * 2 - boxW * scale) / (n - 1) : 0;
  var xs = {};
  for (var i = 0; i < n; i++) {
    var px = n > 1 ? x + GRAPH_X_PAD + boxW * scale / 2 + gap * i : x + w / 2;
    xs[seq.parts[i].id] = px;
    drawParticipant(ctx, seq.parts[i].label, px, top, boxW * scale, headerH * scale, fs);
    ctx.setLineWidth(1); ctx.drawLine(px, top + headerH * scale, px, top + rawH * scale);
  }
  ctx.setFont(fs);
  var rowOffset = 0;
  for (var m = 0; m < seq.messages.length; m++) {
    var msg = seq.messages[m];
    var rowUnit = rows.units[m] || 1;
    var yy = top + (headerH + msgTop + rowOffset * rowH) * scale;
    var bandH = rowH * rowUnit * scale;
    rowOffset += rowUnit;
    if (msg.kind === 'note') {
      drawSequenceNote(ctx, msg, xs, x, yy - bandH * 0.38, w, bandH * 0.76, fs);
      continue;
    }
    if (msg.kind === 'blockStart' || msg.kind === 'blockMid' || msg.kind === 'blockEnd') {
      drawSequenceBlock(ctx, msg, x + PAD, yy - bandH * 0.36, w - PAD * 2, bandH * 0.72, fs);
      continue;
    }
    if (msg.kind === 'activate' || msg.kind === 'deactivate' || msg.kind === 'destroy') {
      drawActivationEvent(ctx, msg, xs, yy, fs);
      continue;
    }
    var x1 = xs[msg.from], x2 = xs[msg.to];
    if (x1 == null || x2 == null) continue;
    drawSeqArrow(ctx, x1, yy, x2, msg.dashed);
    var lines = wrapText(ctx, msg.text, w - PAD * 2);
    if (lines.length > 2) lines = lines.slice(0, 2);
    var labelH = lines.length * (fs + 2), tx = (x1 + x2) / 2, ty = yy - labelH - MSG_LABEL_GAP - MSG_LABEL_PAD_Y;
    var bgW = 0;
    for (var bw = 0; bw < lines.length; bw++) bgW = Math.max(bgW, ctx.measureText(lines[bw]).width);
    tx = Math.max(x + PAD + bgW / 2, Math.min(x + w - PAD - bgW / 2, tx));
    ctx.setColor('#FFFFFF'); ctx.fillRect(tx - bgW / 2 - MSG_LABEL_PAD_X, ty - MSG_LABEL_PAD_Y, bgW + MSG_LABEL_PAD_X * 2, labelH + MSG_LABEL_PAD_Y * 2);
    ctx.setColor('#000000');
    for (var l = 0; l < lines.length; l++) {
      var tw = ctx.measureText(lines[l]).width;
      ctx.fillText(lines[l], tx - tw / 2, ty + l * (fs + 2));
    }
  }
  ctx.unclip();
  return Math.min(h, top - y + rawH * scale);
}

function drawSequenceNote(ctx, msg, xs, x, y, w, h, fs) {
  var boxW = Math.min(w - PAD * 2, 260);
  var tx = x + w / 2;
  if (msg.targets && msg.targets.length) {
    var sum = 0, count = 0;
    for (var i = 0; i < msg.targets.length; i++) {
      if (xs[msg.targets[i]] != null) { sum += xs[msg.targets[i]]; count++; }
    }
    if (count) tx = sum / count;
  }
  var bx = Math.max(x + PAD, Math.min(x + w - PAD - boxW, tx - boxW / 2));
  ctx.setColor('#FFFFFF'); ctx.fillRect(bx, y, boxW, h);
  ctx.setColor('#000000'); ctx.setLineWidth(1); ctx.strokeRect(bx, y, boxW, h);
  drawInlineText(ctx, msg.text, bx + 6, y + 5, boxW - 12, fs, 2);
}

function drawSequenceBlock(ctx, msg, x, y, w, h, fs) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(1); ctx.strokeRect(x, y, w, h);
  var label = msg.kind === 'blockEnd' ? 'end' : (msg.block + (msg.text && msg.text !== msg.block ? ': ' + msg.text : ''));
  drawInlineText(ctx, label, x + 6, y + 5, w - 12, fs, 1);
}

function drawActivationEvent(ctx, msg, xs, y, fs) {
  var px = xs[msg.who];
  if (px == null) return;
  ctx.setColor(msg.kind === 'deactivate' ? '#FFFFFF' : '#000000');
  ctx.fillRect(px - 5, y - 12, 10, 24);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(px - 5, y - 12, 10, 24);
  drawInlineText(ctx, msg.kind, px + 10, y - fs / 2, 110, Math.max(9, fs - 2), 1);
}

function drawInlineText(ctx, text, x, y, w, fs, maxLines) {
  ctx.setFont(fs);
  ctx.setColor('#000000');
  var lines = wrapText(ctx, text || '', w);
  if (maxLines && lines.length > maxLines) lines = lines.slice(0, maxLines);
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, y + i * (fs + 3));
  return lines.length * (fs + 3);
}

function drawStructured(ctx, items, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var fs = FONT.small, lh = fs + 6, yy = y + GRAPH_Y_PAD;
  ctx.setFont(fs); ctx.setColor('#000000');
  for (var i = 0; i < items.length && yy < y + h - lh; i++) {
    var text = typeof items[i] === 'string' ? items[i] : ((items[i].section ? items[i].section + ': ' : '') + items[i].text);
    var lines = wrapText(ctx, text, w - PAD * 2);
    for (var l = 0; l < lines.length && yy < y + h - lh; l++) {
      ctx.fillText((l ? '  ' : '- ') + lines[l], x + PAD, yy);
      yy += lh;
    }
  }
  ctx.unclip();
  return Math.min(h, yy - y);
}

function drawBars(ctx, items, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var fs = FONT.small, lh = fs + 8;
  var rowStep = lh + 8, totalH = Math.max(0, items.length * rowStep - 8);
  var yy = y + GRAPH_Y_PAD + 8;
  ctx.setFont(fs);
  for (var i = 0; i < items.length && yy < y + h - lh; i++) {
    var text = (items[i].section ? items[i].section + ': ' : '') + items[i].text;
    var barW = Math.max(32, Math.min(w - PAD * 2, (w - PAD * 2) * (0.35 + (i % 5) * 0.12)));
    ctx.setColor('#000000'); ctx.strokeRect(x + PAD, yy + fs + 1, w - PAD * 2, 8);
    ctx.fillRect(x + PAD, yy + fs + 1, barW, 8);
    drawInlineText(ctx, text, x + PAD, yy, w - PAD * 2, fs, 1);
    yy += rowStep;
  }
  ctx.unclip();
  return Math.min(h, yy - y);
}

function drawGantt(ctx, gantt, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var tasks = gantt.tasks || [];
  var fs = FONT.small, axisFs = Math.max(9, fs - 2);
  var rowH = Math.max(24, fs + 12), sectionH = Math.max(22, fs + 9);
  var hp = Math.max(4, Math.floor(PAD / 2));
  var labelW = Math.min(210, Math.max(132, Math.floor(w * 0.38)));
  var gx = x + hp + labelW + GAP;
  var gw = Math.max(1, w - hp * 2 - labelW - GAP);
  var yy = y + GRAPH_Y_PAD + 8;
  if (gantt.title) yy += drawInlineText(ctx, gantt.title, x + hp, yy, w - hp * 2, fs, 1) + 4;
  ctx.setFont(fs);
  var max = Math.max(1, gantt.max || 1);
  var sections = 0, lastSection = null;
  for (var si = 0; si < tasks.length; si++) {
    if ((tasks[si].section || '') !== lastSection) {
      sections++;
      lastSection = tasks[si].section || '';
    }
  }
  var chartTop = yy;
  var chartBottom = Math.min(y + h - GRAPH_Y_PAD - axisFs - 12, chartTop + sections * sectionH + tasks.length * rowH);
  if (chartBottom <= chartTop + 8) {
    ctx.unclip();
    return Math.min(h, yy - y);
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var gi = 0; gi <= 4; gi++) {
    var tx = gx + Math.floor(gw * gi / 4);
    ctx.drawLine(tx, chartTop, tx, chartBottom);
  }
  ctx.setLineWidth(2);
  ctx.drawLine(gx, chartTop, gx + gw, chartTop);
  ctx.drawLine(gx, chartBottom, gx + gw, chartBottom);
  ctx.setLineWidth(1);
  lastSection = null;
  var pos = {};
  for (var i = 0; i < tasks.length && yy < chartBottom - 4; i++) {
    var t = tasks[i];
    var section = t.section || '';
    if (section !== lastSection) {
      if (section) {
        ctx.setColor('#000000');
        ctx.fillRect(x + hp, yy, labelW - 2, sectionH - 3);
        ctx.setColor('#FFFFFF');
        ctx.setFont(fs);
        var st = truncateText(ctx, section, labelW - 12);
        ctx.fillText(st, x + hp + 6, yy + Math.floor((sectionH - fs) / 2));
        ctx.setColor('#000000');
      }
      ctx.setLineWidth(2);
      ctx.drawLine(gx, yy + Math.floor(sectionH / 2), gx + gw, yy + Math.floor(sectionH / 2));
      ctx.setLineWidth(1);
      yy += sectionH;
      lastSection = section;
      if (yy >= chartBottom - 4) break;
    }
    ctx.setColor('#000000');
    ctx.fillRect(x + hp + 3, yy + Math.floor(rowH / 2) - 2, 4, 4);
    ctx.setFont(fs);
    var taskLabel = truncateText(ctx, t.label, labelW - 18);
    ctx.fillText(taskLabel, x + hp + 12, yy + Math.floor((rowH - fs) / 2));
    ctx.setLineWidth(1);
    ctx.drawLine(x + hp, yy + rowH - 1, gx + gw, yy + rowH - 1);
    var bx = gx + Math.floor(gw * t.start / max);
    var bw = Math.max(3, Math.floor(gw * t.dur / max));
    var by = yy + Math.floor((rowH - 14) / 2);
    var barW = Math.min(bw, gx + gw - bx);
    if (barW <= 5) {
      var cy = by + 7;
      ctx.fillPolygon([bx + 3, cy - 5, bx + 8, cy, bx + 3, cy + 5, bx - 2, cy]);
      pos[t.id] = { x: bx - 2, y: cy - 5, w: 10, h: 10 };
    } else {
      ctx.fillRect(bx, by, barW, 14);
      if (barW > 12) {
        ctx.setColor('#FFFFFF');
        ctx.drawLine(bx + 4, by + 7, bx + barW - 4, by + 7);
        ctx.setColor('#000000');
      }
      pos[t.id] = { x: bx, y: by, w: barW, h: 14 };
    }
    yy += rowH;
  }
  ctx.setColor('#000000');
  for (var ai = 0; ai < tasks.length; ai++) {
    var task = tasks[ai], here = pos[task.id], deps = task.deps || [];
    if (!here || !deps.length) continue;
    for (var di = 0; di < deps.length; di++) {
      var from = pos[deps[di]];
      if (!from) continue;
      var sx = from.x + from.w + 3, sy = from.y + Math.floor(from.h / 2);
      var ex = here.x - 4, ey = here.y + Math.floor(here.h / 2);
      var midX = Math.min(ex - 6, Math.max(sx + 6, sx + Math.floor((ex - sx) / 2)));
      if (ex <= sx + 12) {
        midX = Math.min(gx + gw - 4, sx + 12);
        ctx.drawLine(sx, sy, midX, sy);
        ctx.drawLine(midX, sy, midX, ey);
        arrow(ctx, midX, ey, ex, ey, false);
      } else {
        ctx.drawLine(sx, sy, midX, sy);
        ctx.drawLine(midX, sy, midX, ey);
        arrow(ctx, midX, ey, ex, ey, false);
      }
      ctx.setLineWidth(1);
    }
  }
  ctx.setColor('#000000');
  yy = chartBottom + 4;
  ctx.setFont(axisFs);
  drawInlineText(ctx, '0 ms', gx, yy, 70, axisFs, 1);
  var mid = Math.round(max / 2) + ' ms';
  var midM = ctx.measureText(mid);
  ctx.fillText(mid, gx + Math.floor((gw - midM.width) / 2), yy);
  var end = Math.round(max) + ' ms';
  var m = ctx.measureText(end);
  ctx.fillText(end, gx + gw - m.width, yy);
  ctx.unclip();
  return Math.min(h, yy - y + axisFs + 4);
}

function drawPie(ctx, pie, x, y, w, h) {
  var items = pie.items || [], total = 0;
  for (var i = 0; i < items.length; i++) total += items[i].value;
  ctx.clip(x, y, w, h);
  var fs = FONT.small, r = Math.min(88, h * 0.25, w * 0.22), cx = x + PAD + r, cy = y + GRAPH_Y_PAD + r + 8;
  ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r);
  ctx.setColor('#000000'); ctx.drawCircle(cx, cy, r);
  if (items.length && total > 0) {
    var acc = -Math.PI / 2;
    for (var s = 0; s < items.length; s++) {
      var ang = acc + Math.PI * 2 * items[s].value / total;
      ctx.drawLine(cx, cy, cx + Math.cos(ang) * r, cy + Math.sin(ang) * r);
      acc = ang;
    }
  }
  var yy = y + GRAPH_Y_PAD;
  if (pie.title) yy += drawInlineText(ctx, pie.title, x + PAD + r * 2 + GAP, yy, w - PAD * 2 - r * 2 - GAP, fs, 2);
  for (var j = 0; j < items.length && yy < y + h - fs; j++) {
    var pct = total ? Math.round(items[j].value * 100 / total) : 0;
    yy += drawInlineText(ctx, items[j].label + ' ' + pct + '%', x + PAD + r * 2 + GAP, yy + 4, w - PAD * 2 - r * 2 - GAP, fs, 1);
  }
  ctx.unclip();
  return Math.min(h, Math.max(cy + r - y, yy - y));
}

function drawGit(ctx, items, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var fs = FONT.small, railH = Math.max(0, (items.length - 1) * 44 + 12);
  var yy = y + Math.max(20, (h - railH) / 2), cx = x + PAD + 24;
  ctx.setFont(fs); ctx.setColor('#000000');
  for (var i = 0; i < items.length && yy < y + h - 20; i++) {
    if (i > 0) ctx.drawLine(cx, yy - 28, cx, yy);
    ctx.fillCircle(cx, yy, 6);
    drawInlineText(ctx, items[i], cx + 18, yy - fs / 2, w - cx - PAD, fs, 1);
    yy += 44;
  }
  ctx.unclip();
  return Math.min(h, yy - y);
}

function drawQuadrant(ctx, quad, x, y, w, h) {
  var items = quad.items || quad || [];
  ctx.clip(x, y, w, h);
  var fs = 12, titleH = quad.title ? 18 : 0;
  if (quad.title) drawInlineText(ctx, quad.title, x + PAD, y + GRAPH_Y_PAD, w - PAD * 2, fs, 1);
  var gx = x + PAD + 18, gy = y + GRAPH_Y_PAD + titleH + 22, gw = w - PAD * 2 - 28, gh = h - titleH - 76;
  ctx.setColor('#000000'); ctx.strokeRect(gx, gy, gw, gh);
  ctx.drawLine(gx + gw / 2, gy, gx + gw / 2, gy + gh);
  ctx.drawLine(gx, gy + gh / 2, gx + gw, gy + gh / 2);
  ctx.setFont(fs);
  if (quad.x0) drawInlineText(ctx, quad.x0, gx, gy + gh + 10, gw / 2 - 4, 10, 1);
  if (quad.x1) drawInlineText(ctx, quad.x1, gx + gw / 2 + 4, gy + gh + 10, gw / 2 - 4, 10, 1);
  if (quad.y0) drawInlineText(ctx, quad.y0, gx - 18, gy + gh - 12, 70, 10, 1);
  if (quad.y1) drawInlineText(ctx, quad.y1, gx - 18, gy - 14, 70, 10, 1);
  for (var i = 0; i < items.length; i++) {
    var px = gx + clamp01(items[i].x) * gw;
    var py = gy + (1 - clamp01(items[i].y)) * gh;
    ctx.fillCircle(px, py, 4);
    drawInlineText(ctx, items[i].label || items[i].text || items[i], px + 6, py - 6, 110, fs, 1);
  }
  ctx.unclip();
  return h;
}

function drawRequirement(ctx, req, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var fs = FONT.small, cardW = Math.min(330, w - PAD * 2), cardH = 86;
  var cols = 1;
  var gapX = 28, gapY = 46;
  var totalW = cols * cardW + (cols - 1) * gapX;
  var rows = Math.ceil(req.nodes.length / cols);
  var totalH = rows * cardH + Math.max(0, rows - 1) * gapY;
  var ox = x + Math.max(PAD, (w - totalW) / 2), oy = y + Math.max(GRAPH_Y_PAD + 10, (h - totalH) / 2);
  var boxes = {};
  for (var i = 0; i < req.nodes.length; i++) {
    var col = i % cols, row = Math.floor(i / cols);
    var cx = ox + col * (cardW + gapX), cy = oy + row * (cardH + gapY);
    boxes[req.nodes[i].id] = { x: cx, y: cy, w: cardW, h: cardH };
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var r = 0; r < req.rels.length; r++) {
    var a = boxes[req.rels[r].from], b = boxes[req.rels[r].to];
    if (a && b) {
      var x1 = a.x + a.w / 2, y1 = a.y + a.h;
      var x2 = b.x + b.w / 2, y2 = b.y;
      ctx.drawLine(x1, y1, x2, y2);
      drawEdgeLabel(ctx, req.rels[r].kind, x1, y1, x2, y2, 11);
    }
  }
  for (var n = 0; n < req.nodes.length; n++) {
    var node = req.nodes[n], col2 = n % cols, row2 = Math.floor(n / cols);
    var bx = ox + col2 * (cardW + gapX), by = oy + row2 * (cardH + gapY);
    ctx.setColor('#FFFFFF'); ctx.fillRect(bx, by, cardW, cardH);
    ctx.setColor('#000000'); ctx.setLineWidth(1); ctx.strokeRect(bx, by, cardW, cardH); ctx.drawLine(bx, by + 22, bx + cardW, by + 22);
    ctx.setFont(12); ctx.fillText(node.kind, bx + 6, by + 4);
    ctx.setFont(fs);
    drawInlineText(ctx, node.id, bx + 6, by + 28, cardW - 12, fs, 1);
    drawInlineText(ctx, node.props.text || node.props.type || '', bx + 6, by + 48, cardW - 12, 12, 2);
  }
  ctx.unclip();
  return Math.min(h, oy - y + totalH);
}

function drawSankey(ctx, rows, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var max = 1;
  for (var i = 0; i < rows.length; i++) if (rows[i].value > max) max = rows[i].value;
  var fs = FONT.small, rowH = Math.max(44, Math.min(70, (h - 12) / Math.max(1, rows.length)));
  var leftX = x + PAD, rightX = x + w - PAD - 130, barX = x + PAD + 138, barWMax = Math.max(40, rightX - barX - 14);
  var startY = y + Math.max(GRAPH_Y_PAD, (h - rows.length * rowH) / 2);
  ctx.setFont(fs);
  for (var r = 0; r < rows.length; r++) {
    var yy = startY + r * rowH + 8;
    var bw = Math.max(8, barWMax * rows[r].value / max);
    ctx.setColor('#000000');
    drawInlineText(ctx, rows[r].from, leftX, yy, 128, fs, 1);
    ctx.fillRect(barX, yy + fs + 1, bw, 8);
    ctx.drawLine(barX + bw, yy + fs + 5, rightX - 8, yy + fs + 5);
    drawInlineText(ctx, rows[r].to + ' ' + rows[r].value, rightX, yy, 130, fs, 1);
  }
  ctx.unclip();
  return Math.min(h, startY - y + rows.length * rowH);
}

function drawXYChart(ctx, chart, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var gx = x + PAD + 10, gy = y + GRAPH_Y_PAD + 34, gw = w - PAD * 2 - 20, gh = h - 76;
  if (chart.title) drawInlineText(ctx, chart.title, x + PAD, y + GRAPH_Y_PAD, w - PAD * 2, FONT.small, 1);
  ctx.setColor('#000000'); ctx.setLineWidth(1);
  ctx.drawLine(gx, gy, gx, gy + gh); ctx.drawLine(gx, gy + gh, gx + gw, gy + gh);
  var n = Math.max(chart.labels.length, chart.bars.length, chart.line.length, 1);
  var step = gw / n, range = (chart.y1 - chart.y0) || 1;
  ctx.setFont(11);
  for (var i = 0; i < n; i++) {
    var cx = gx + step * i + step / 2;
    if (chart.bars[i] != null) {
      var bh = gh * (chart.bars[i] - chart.y0) / range;
      ctx.fillRect(cx - step * 0.23, gy + gh - bh, step * 0.46, bh);
    }
    if (chart.labels[i]) drawInlineText(ctx, chart.labels[i], cx - step / 2, gy + gh + 8, step, 10, 1);
  }
  for (var j = 0; j < chart.line.length - 1; j++) {
    var x1 = gx + step * j + step / 2, x2 = gx + step * (j + 1) + step / 2;
    var y1 = gy + gh - gh * (chart.line[j] - chart.y0) / range;
    var y2 = gy + gh - gh * (chart.line[j + 1] - chart.y0) / range;
    ctx.drawLine(x1, y1, x2, y2);
    ctx.fillCircle(x1, y1, 3);
    if (j === chart.line.length - 2) ctx.fillCircle(x2, y2, 3);
  }
  ctx.unclip();
  return h;
}

function drawPacket(ctx, pkt, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var top = y + GRAPH_Y_PAD + 18;
  if (pkt.title) top += drawInlineText(ctx, pkt.title, x + PAD, y + GRAPH_Y_PAD, w - PAD * 2, FONT.small, 1) + 8;
  var total = 1;
  for (var i = 0; i < pkt.fields.length; i++) total = Math.max(total, pkt.fields[i].b + 1);
  var boxX = x + PAD, boxW = w - PAD * 2, rowH = Math.min(62, Math.max(34, (h - (top - y) - 10) / Math.max(1, pkt.fields.length)));
  top += Math.max(0, (h - (top - y) - pkt.fields.length * rowH) / 2);
  ctx.setFont(FONT.small);
  for (var f = 0; f < pkt.fields.length; f++) {
    var fld = pkt.fields[f], yy = top + f * rowH;
    ctx.setColor('#FFFFFF'); ctx.fillRect(boxX, yy, boxW, rowH - 4);
    ctx.setColor('#000000'); ctx.setLineWidth(1); ctx.strokeRect(boxX, yy, boxW, rowH - 4);
    drawInlineText(ctx, fld.a + '-' + fld.b, boxX + 6, yy + 5, 72, 12, 1);
    drawInlineText(ctx, fld.label, boxX + 84, yy + 7, boxW - 92, FONT.small, 1);
  }
  ctx.unclip();
  return Math.min(h, top - y + pkt.fields.length * rowH);
}

function drawBlockDiagram(ctx, blk, x, y, w, h) {
  if (!blk.nodes.length) return drawStructured(ctx, ['No blocks found'], x, y, w, h);
  ctx.clip(x, y, w, h);
  var cols = Math.max(1, Math.min(blk.columns || 1, blk.nodes.length));
  var rows = Math.ceil(blk.nodes.length / cols);
  var gapX = 18, gapY = 34;
  var boxW = Math.max(62, (w - PAD * 2 - gapX * (cols - 1)) / cols);
  var boxH = Math.max(42, Math.min(64, (h - GRAPH_Y_PAD * 2 - gapY * Math.max(0, rows - 1)) / Math.max(1, rows)));
  var totalW = cols * boxW + (cols - 1) * gapX;
  var totalH = rows * boxH + (rows - 1) * gapY;
  var ox = x + Math.max(PAD, (w - totalW) / 2);
  var oy = y + Math.max(GRAPH_Y_PAD, (h - totalH) / 2);
  var pos = {};
  for (var i = 0; i < blk.nodes.length; i++) {
    var col = i % cols, row = Math.floor(i / cols);
    pos[blk.nodes[i].id] = { x: ox + col * (boxW + gapX), y: oy + row * (boxH + gapY), w: boxW, h: boxH };
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var e = 0; e < blk.edges.length; e++) {
    var a = pos[blk.edges[e].from], b = pos[blk.edges[e].to];
    if (!a || !b) continue;
    var x1 = a.x + a.w, y1 = a.y + a.h / 2;
    var x2 = b.x, y2 = b.y + b.h / 2;
    if (Math.abs(y2 - y1) > Math.max(8, boxH * 0.35) && b.x < a.x) {
      x1 = a.x + a.w / 2; y1 = a.y + a.h;
      x2 = b.x + b.w / 2; y2 = b.y;
    } else if (Math.abs(y2 - y1) > Math.max(8, boxH * 0.35)) {
      x1 = a.x + a.w / 2; y1 = a.y + a.h;
      x2 = b.x + b.w / 2; y2 = b.y;
    }
    arrow(ctx, x1, y1, x2, y2, false);
  }
  var fs = Math.max(9, Math.min(FONT.small, Math.floor(boxH * 0.35)));
  for (var n = 0; n < blk.nodes.length; n++) {
    var node = blk.nodes[n], p = pos[node.id];
    ctx.setColor('#FFFFFF');
    ctx.fillRect(p.x, p.y, p.w, p.h);
    ctx.setColor('#000000');
    ctx.setLineWidth(1);
    ctx.strokeRect(p.x, p.y, p.w, p.h);
    var fit = fitNodeLabel(ctx, node.label, p.w, p.h, fs);
    ctx.setFont(fit.fs);
    var ty = p.y + Math.max(3, (p.h - fit.lines.length * fit.lh) / 2);
    for (var l = 0; l < fit.lines.length; l++) {
      var m = ctx.measureText(fit.lines[l]);
      ctx.fillText(fit.lines[l], p.x + (p.w - m.width) / 2, ty + l * fit.lh);
    }
  }
  ctx.unclip();
  return Math.min(h, oy - y + totalH + GRAPH_Y_PAD);
}

function drawArchitecture(ctx, arch, x, y, w, h) {
  if (!arch.services.length) return drawStructured(ctx, ['No architecture services found'], x, y, w, h);
  ctx.clip(x, y, w, h);
  var groups = arch.groups.length ? arch.groups : [{ id: '', label: 'Services', kind: '', services: arch.services.map(function(s) { return s.id; }) }];
  var groupGap = 18;
  var groupH = Math.max(112, Math.min(180, (h - GRAPH_Y_PAD * 2 - groupGap * Math.max(0, groups.length - 1)) / groups.length));
  var groupW = w - PAD * 2;
  var oy = y + Math.max(GRAPH_Y_PAD, (h - (groups.length * groupH + (groups.length - 1) * groupGap)) / 2);
  var pos = {};
  ctx.setColor('#FFFFFF');
  for (var g = 0; g < groups.length; g++) {
    var group = groups[g], gx = x + PAD, gy = oy + g * (groupH + groupGap);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(gx, gy, groupW, groupH);
    ctx.setColor('#000000');
    ctx.setLineWidth(1);
    ctx.strokeRect(gx, gy, groupW, groupH);
    ctx.setFont(FONT.small);
    var title = group.kind ? group.label + ' (' + group.kind + ')' : group.label;
    drawInlineText(ctx, title, gx + 8, gy + 6, groupW - 16, FONT.small, 1);
    var ids = group.services.length ? group.services : [];
    var cols = Math.max(1, ids.length);
    var serviceGap = 14;
    var svcW = Math.max(86, Math.min(150, (groupW - 24 - serviceGap * Math.max(0, cols - 1)) / cols));
    var svcH = Math.min(72, groupH - 42);
    var totalW = cols * svcW + (cols - 1) * serviceGap;
    var sx = gx + Math.max(12, (groupW - totalW) / 2), sy = gy + groupH - svcH - 12;
    for (var i = 0; i < ids.length; i++) {
      pos[ids[i]] = { x: sx + i * (svcW + serviceGap), y: sy, w: svcW, h: svcH };
    }
  }
  for (var u = 0; u < arch.services.length; u++) {
    var svc = arch.services[u];
    if (pos[svc.id]) continue;
    pos[svc.id] = { x: x + PAD + u * 96, y: oy, w: 88, h: 56 };
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var l = 0; l < arch.links.length; l++) {
    var link = arch.links[l], a = pos[link.from], b = pos[link.to];
    if (!a || !b) continue;
    var pa = architecturePort(a, link.fromSide, true);
    var pb = architecturePort(b, link.toSide, false);
    arrow(ctx, pa.x, pa.y, pb.x, pb.y, false);
  }
  for (var n = 0; n < arch.services.length; n++) {
    var item = arch.services[n], p = pos[item.id];
    if (!p) continue;
    drawArchitectureService(ctx, item, p.x, p.y, p.w, p.h);
  }
  ctx.unclip();
  return Math.min(h, oy - y + groups.length * groupH + (groups.length - 1) * groupGap + GRAPH_Y_PAD);
}

function architecturePort(p, side, outgoing) {
  side = String(side || '').toUpperCase();
  if (side === 'L') return { x: p.x, y: p.y + p.h / 2 };
  if (side === 'R') return { x: p.x + p.w, y: p.y + p.h / 2 };
  if (side === 'T') return { x: p.x + p.w / 2, y: p.y };
  if (side === 'B') return { x: p.x + p.w / 2, y: p.y + p.h };
  return outgoing ? { x: p.x + p.w, y: p.y + p.h / 2 } : { x: p.x, y: p.y + p.h / 2 };
}

function drawArchitectureService(ctx, svc, x, y, w, h) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(x, y, w, h);
  if (svc.kind) {
    ctx.setFont(10);
    drawInlineText(ctx, svc.kind, x + 6, y + 5, w - 12, 10, 1);
    ctx.drawLine(x, y + 22, x + w, y + 22);
  }
  var fs = FONT.small;
  var top = y + (svc.kind ? 27 : 7);
  var fit = fitNodeLabel(ctx, svc.label, w, h - (top - y), fs);
  ctx.setFont(fit.fs);
  var ty = top + Math.max(0, (h - (top - y) - fit.lines.length * fit.lh) / 2);
  for (var i = 0; i < fit.lines.length; i++) {
    var m = ctx.measureText(fit.lines[i]);
    ctx.fillText(fit.lines[i], x + (w - m.width) / 2, ty + i * fit.lh);
  }
}

function c4LayoutModel(c4) {
  var g = graphNew('LR');
  for (var i = 0; i < c4.nodes.length; i++) {
    var n = c4.nodes[i];
    graphEnsure(g, n.id, n.label, n.kind === 'Person' ? 'round' : 'rect');
  }
  for (var r = 0; r < c4.rels.length; r++) {
    g.edges.push({ from: c4.rels[r].from, to: c4.rels[r].to, label: c4.rels[r].label });
  }
  return g;
}

function drawC4(ctx, c4, x, y, w, h) {
  if (!c4.nodes.length) return drawStructured(ctx, ['No C4 elements found'], x, y, w, h);
  ctx.clip(x, y, w, h);
  var titleH = 0;
  if (c4.title) {
    titleH = drawInlineText(ctx, c4.title, x + PAD, y + GRAPH_Y_PAD, w - PAD * 2, FONT.small, 1) + 8;
  }
  var graphY = y + GRAPH_Y_PAD + titleH;
  var graphH = h - titleH - GRAPH_Y_PAD * 2;
  var lay = layoutGraph(c4LayoutModel(c4), ctx, w, graphH);
  var pos = lay.pos;
  ctx.setColor('#000000');
  for (var r = 0; r < c4.rels.length; r++) {
    var rel = c4.rels[r], a = pos[rel.from], b = pos[rel.to];
    if (!a || !b) continue;
    var x1 = x + a.x + (lay.lr ? a.w : a.w / 2);
    var y1 = graphY + a.y + (lay.lr ? a.h / 2 : a.h);
    var x2 = x + b.x + (lay.lr ? 0 : b.w / 2);
    var y2 = graphY + b.y + (lay.lr ? b.h / 2 : 0);
    arrow(ctx, x1, y1, x2, y2, false);
    if (rel.label) drawC4RelLabel(ctx, rel.label, x1, y1, x2, y2, FONT.small);
  }
  var fs = FONT.small;
  var used = titleH;
  for (var i = 0; i < c4.nodes.length; i++) {
    var node = c4.nodes[i], p = pos[node.id];
    if (!p) continue;
    used = Math.max(used, titleH + p.y + p.h);
    drawC4Node(ctx, node, x + p.x, graphY + p.y, p.w, p.h, fs);
  }
  ctx.unclip();
  return Math.min(h, used + GRAPH_Y_PAD);
}

function drawC4RelLabel(ctx, label, x1, y1, x2, y2, fs) {
  ctx.setFont(fs);
  var text = cleanLabel(label);
  while (text.length > 1 && ctx.measureText(text + '...').width > 120) text = text.slice(0, -1);
  if (text !== cleanLabel(label)) text += '...';
  var lx = (x1 + x2) / 2, ly = (y1 + y2) / 2 - fs - 3;
  var m = ctx.measureText(text);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(lx - m.width / 2 - 4, ly - 3, m.width + 8, fs + 5);
  ctx.setColor('#000000');
  ctx.fillText(text, lx - m.width / 2, ly);
}

function drawC4Node(ctx, node, x, y, w, h, fs) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(x, y, w, h);
  var kindH = Math.min(20, Math.max(16, fs + 6));
  ctx.setFont(Math.max(8, fs - 2));
  drawInlineText(ctx, node.kind, x + 5, y + 4, w - 10, Math.max(8, fs - 2), 1);
  ctx.drawLine(x, y + kindH, x + w, y + kindH);
  var fit = fitNodeLabel(ctx, node.label, w, h - kindH, fs);
  ctx.setFont(fit.fs);
  var ty = y + kindH + Math.max(3, (h - kindH - fit.lines.length * fit.lh) / 2);
  for (var i = 0; i < fit.lines.length; i++) {
    var m = ctx.measureText(fit.lines[i]);
    ctx.fillText(fit.lines[i], x + (w - m.width) / 2, ty + i * fit.lh);
  }
}

function drawTimeline(ctx, items, x, y, w, h) {
  ctx.clip(x, y, w, h);
  var fs = FONT.small, cx = x + PAD + 22;
  var rowH = Math.max(52, Math.min(76, (h - 18) / Math.max(1, items.length)));
  var totalH = Math.max(14, (items.length - 1) * rowH + 14);
  var yy = y + Math.max(GRAPH_Y_PAD + 18, (h - totalH) / 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  if (items.length > 1) ctx.drawLine(cx, yy, cx, yy + rowH * (items.length - 1));
  for (var i = 0; i < items.length; i++) {
    var cy = yy + i * rowH;
    ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, 7);
    ctx.setColor('#000000'); ctx.drawCircle(cx, cy, 7);
    var text = (items[i].section ? items[i].section + ': ' : '') + items[i].text;
    drawInlineText(ctx, text, cx + 18, cy - fs / 2, w - (cx - x) - PAD - 18, fs, 2);
  }
  ctx.unclip();
  return Math.min(h, yy - y + rowH * items.length);
}

function mindmapLeafCount(mm, id) {
  var node = mm.byId[id];
  if (!node || !node.children.length) return 1;
  var total = 0;
  for (var i = 0; i < node.children.length; i++) total += mindmapLeafCount(mm, node.children[i]);
  return Math.max(1, total);
}

function mindmapAssignRows(mm, id, rows, next) {
  var node = mm.byId[id];
  if (!node) return next;
  if (!node.children.length) {
    rows[id] = next.value++;
    return next;
  }
  var first = next.value;
  for (var i = 0; i < node.children.length; i++) mindmapAssignRows(mm, node.children[i], rows, next);
  rows[id] = (first + next.value - 1) / 2;
  return next;
}

function drawMindmap(ctx, mm, x, y, w, h) {
  if (!mm.nodes.length || !mm.root) return drawStructured(ctx, ['No mindmap nodes found'], x, y, w, h);
  ctx.clip(x, y, w, h);
  var leaves = mindmapLeafCount(mm, mm.root);
  var rows = {};
  mindmapAssignRows(mm, mm.root, rows, { value: 0 });
  var boxW = Math.max(74, Math.min(124, (w - PAD * 2) / Math.max(1, mm.maxDepth + 1) - 14));
  var boxH = 42, top = y + GRAPH_Y_PAD + boxH / 2 + 8, usableH = h - GRAPH_Y_PAD * 2 - boxH - 16;
  var rowStep = leaves > 1 ? usableH / (leaves - 1) : 0;
  var colStep = mm.maxDepth > 0 ? (w - PAD * 2 - boxW) / mm.maxDepth : 0;
  var pos = {};
  for (var i = 0; i < mm.nodes.length; i++) {
    var n = mm.nodes[i], cy = top + rows[n.id] * rowStep;
    pos[n.id] = {
      x: x + PAD + n.depth * colStep,
      y: cy - boxH / 2,
      w: boxW,
      h: boxH
    };
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  for (var e = 0; e < mm.nodes.length; e++) {
    var child = mm.nodes[e];
    if (!child.parent) continue;
    var a = pos[child.parent], b = pos[child.id];
    if (!a || !b) continue;
    var ax = a.x + a.w, ay = a.y + a.h / 2, bx = b.x, by = b.y + b.h / 2;
    ctx.drawLine(ax, ay, ax + Math.max(8, (bx - ax) / 2), ay);
    ctx.drawLine(ax + Math.max(8, (bx - ax) / 2), ay, bx - 6, by);
    ctx.drawLine(bx - 6, by, bx, by);
  }
  var fs = Math.max(9, Math.min(FONT.small, Math.floor(boxH * 0.42)));
  for (var j = 0; j < mm.nodes.length; j++) {
    drawMindmapNode(ctx, mm.nodes[j], pos[mm.nodes[j].id], fs);
  }
  ctx.unclip();
  return h;
}

function drawMindmapNode(ctx, node, p, fs) {
  if (!p) return;
  ctx.setColor('#FFFFFF');
  ctx.fillRect(p.x, p.y, p.w, p.h);
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(p.x, p.y, p.w, p.h);
  var fit = fitNodeLabel(ctx, node.label, p.w, p.h, fs);
  ctx.setFont(fit.fs);
  var ty = p.y + Math.max(3, (p.h - fit.lines.length * fit.lh) / 2);
  for (var i = 0; i < fit.lines.length; i++) {
    var m = ctx.measureText(fit.lines[i]);
    ctx.fillText(fit.lines[i], p.x + (p.w - m.width) / 2, ty + i * fit.lh);
  }
}

function drawExplanation(ctx, text, x, y, w, h) {
  ctx.clip(x, y, w, h);
  drawInlineText(ctx, text || '', x, y, w, FONT.body, Math.max(1, Math.floor(h / (FONT.body + 4))));
  ctx.unclip();
}

function bodyFor(page) { return page.mermaid || page.body || page.text || ''; }

function renderDiagram(ctx, body, x, y, w, h) {
  var type = diagramType(body);
  if (type === 'sequence') return drawSequence(ctx, parseSequence(body), x, y, w, h);
  if (type === 'class') return drawClassDiagram(ctx, parseClassDiagram(body), x, y, w, h);
  if (type === 'state') return drawStateDiagram(ctx, parseStateDiagram(body), x, y, w, h);
  if (type === 'er') return drawERDiagram(ctx, parseERDiagram(body), x, y, w, h);
  if (type === 'mindmap') return drawMindmap(ctx, parseMindmap(body), x, y, w, h);
  if (type === 'gantt') return drawGantt(ctx, parseGantt(body), x, y, w, h);
  if (type === 'journey') return drawBars(ctx, parseListDiagram(body, /^journey\b/i), x, y, w, h);
  if (type === 'timeline') return drawTimeline(ctx, parseListDiagram(body, /^timeline\b/i), x, y, w, h);
  if (type === 'pie') return drawPie(ctx, parsePie(body), x, y, w, h);
  if (type === 'git') return drawGit(ctx, parseGit(body), x, y, w, h);
  if (type === 'quadrant') return drawQuadrant(ctx, parseQuadrant(body), x, y, w, h);
  if (type === 'requirement') return drawRequirement(ctx, parseRequirement(body), x, y, w, h);
  if (type === 'sankey') return drawSankey(ctx, parseSankey(body), x, y, w, h);
  if (type === 'xychart') return drawXYChart(ctx, parseXYChart(body), x, y, w, h);
  if (type === 'packet') return drawPacket(ctx, parsePacket(body), x, y, w, h);
  if (type === 'block') return drawBlockDiagram(ctx, parseBlock(body), x, y, w, h);
  if (type === 'architecture') return drawArchitecture(ctx, parseArchitecture(body), x, y, w, h);
  if (type === 'c4') return drawC4(ctx, parseC4(body), x, y, w, h);
  return drawGraph(ctx, parseGraph(body), x, y, w, h);
}

function renderPage(ctx, page, x, y, w, h) {
  page = page || {};
  var desc = page.description || page.caption || (page.mermaid || page.body ? page.text : '');
  var minTextH = desc ? Math.min(70, Math.round(h * 0.12)) : 0;
  var graphY = y + GRAPH_Y_PAD;
  var graphH = h - (graphY - y) - minTextH - (desc ? GAP * 3 : GRAPH_Y_PAD);
  if (graphH < 1) graphH = Math.max(1, h - GRAPH_Y_PAD * 2);
  var usedH = renderDiagram(ctx, bodyFor(page), x, graphY, w, graphH);
  usedH = Math.max(1, Math.min(graphH, Math.ceil(usedH || graphH)));
  if (desc) {
    ctx.setLineWidth(RULE);
    var lineY = graphY + usedH + GAP;
    var textY = lineY + GAP;
    ctx.drawLine(x + PAD, lineY, x + w - PAD, lineY);
    drawExplanation(ctx, desc, x + PAD, textY, w - PAD * 2, Math.max(0, y + h - textY));
  }
}

module.exports = {
  diagramType: diagramType,
  isSequence: function(src) { return diagramType(src) === 'sequence'; },
  renderPage: renderPage
};
