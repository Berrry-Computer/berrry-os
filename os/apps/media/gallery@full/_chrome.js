// Gallery chrome as retained env.ui nodes: the navbar (Back, title, actions)
// and plain buttons, each one keyed canvas node whose texture is repainted
// only when its .deps change. The engine keeps them as cards above the page,
// so a zooming photo card slides UNDER the header with no snapshot of it.
//
// This is the declarative tier of the gallery. It never touches env.layers
// itself: _reconcileLayerTree owns every key built here. The imperative tier
// (the photo band, the zoom cards 'gz:*') lives in _viewer.js under keys of
// its own, so the two never drive the same layer.
//
// layout() has no ctx, so every rect here is computed from stdlib tokens
// (FONT, PAD, GAP, uiHeaderTopInset, the system Back zone). Text that needs a
// measured position (the centered title) measures inside its own draw.

function U(env) { return env.ui || ui; }

// Chrome is there the moment the screen is: it enters at rest (the default
// enter is a fade from 0, which on VSYNC let a zooming photo show through a
// half-faded header for the first 180ms). Leaving still fades.
var SETTLED = { opacity: 1, scale: 1 };

// The tree is reconciled into layers only on a full-screen host that has
// them; everywhere else render() paints the same nodes (paintTree below).
function useTree(env) {
  return !!(env.layers && typeof env.layers.card === 'function' &&
            typeof env.layers.paint === 'function' && !isEmbedded(env));
}

// Short, stable data id for a path. Layer keys are capped at 64 bytes in the
// engine (KEY_LEN) and the reconciler prefixes them with the tree path, so a
// raw '/sdcard/DCIM/Camera/IMG_...jpg' key would be cut and two photos in the
// same folder would share a layer. FNV-1a, base36.
function idFor(str) {
  var h = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

// ---- navbar geometry (mirrors drawHeader, no ctx) ---------------------------

function rowGeom(env) {
  var rowY = uiHeaderTopInset(env) + PAD - 4, rowH = FONT.back + 14;
  var ruleY = rowY + rowH + GAP + uiPx(env, 2);
  return { rowY: rowY, rowH: rowH, ruleY: ruleY, top: uiHeaderHeight(env) };
}

// The y where the body starts: what drawHeader(ctx, env, title) returns.
function headerTop(env) { return uiHeaderHeight(env); }

function backIconSize(env) {
  return uiIconSize(env, FONT.back, { min: FONT.back, max: Math.round(FONT.back * 1.8), px: true });
}

// Width of a header action. Layout cannot measure text, so this is a generous
// estimate; the label itself is right-aligned where drawHeader puts it, so the
// estimate only widens the touch target to the left.
function actionWidth(label) {
  return Math.ceil(String(label).length * FONT.back * 0.62) + 24;
}

// Where drawHeader would put the title, measured (draw-time only).
function titlePlacement(c, env, title, actions) {
  var W = env.w, g = rowGeom(env);
  c.setFont(FONT.back);
  var backRight = PAD + backIconSize(env) + Math.floor(GAP / 2) + c.measureText('Back').width;
  var actionsLeft = W - PAD, ar = W - PAD;
  for (var i = 0; i < actions.length; i++) {
    var aw = Math.ceil(c.measureText(actions[i].label).width) + 24;
    actionsLeft = ar - aw;
    ar = actionsLeft - GAP;
  }
  c.setFont(FONT.title, 'bold');
  var tm = c.measureText(title);
  var y = g.rowY + Math.floor((g.rowH - tm.height) / 2);
  var x = Math.floor((W - tm.width) / 2), text = title;
  var bandL = backRight + GAP, bandR = actionsLeft - GAP, bandW = bandR - bandL;
  if (actions.length || x < bandL || x + tm.width > bandR) {
    text = truncateText(c, title, bandW);
    x = Math.max(bandL, bandL + Math.floor((bandW - c.measureText(text).width) / 2));
  }
  return { text: text, x: x, y: y };
}

// header(env, title, actions) -> [nodes]. actions: [{label, id}], laid out
// right to left like drawHeader's. Taps arrive as a hit equal to id (and
// 'back_btn' for Back, so backPressed / the runtime's default Back see it).
// z 10..12: above the viewer's zoom cards (0..1).
function header(env, title, actions) {
  if (isEmbedded(env)) return [];
  actions = actions || [];
  setAppTask(env, title);
  var ui_ = U(env), W = env.w, g = rowGeom(env), nodes = [];
  var acts = actions.map(function(a) { return { label: a.label, id: a.id }; });

  // Backdrop + rule: covers the whole band above the body, so nothing under
  // it (a zoomed photo card) shows through the air below the rule.
  nodes.push(ui_.canvas({
    key: 'hdr:bg', x: 0, y: 0, w: W, h: g.top, z: 10,
    deps: [W, g.top, g.ruleY],
    draw: function(c) {
      c.clear(THEME.bg);
      c.setColor(THEME.ink);
      c.fillRect(PAD, g.ruleY, W - PAD * 2, RULE);
    }
  }).transition(ui_.FADE).enter(SETTLED));

  // Title: the counter in the viewer. Its own texture, so a page turn or a
  // zoom step repaints one small card and nothing else.
  nodes.push(ui_.canvas({
    key: 'hdr:title', x: 0, y: g.rowY, w: W, h: g.rowH, z: 11,
    deps: [title, W, acts],
    draw: function(c, e, it) {
      var p = titlePlacement(c, env, title, acts);
      c.setColor(THEME.ink);
      c.fillText(p.text, p.x - it.x, p.y - it.y);
    }
  }).transition(ui_.FADE).enter(SETTLED));

  _updateBackZone(env);
  var bz = { x: _backZone.x, y: _backZone.y, w: _backZone.w, h: _backZone.h };
  var backDown = pressing(env, bz.x, bz.y, bz.w, bz.h);
  nodes.push(ui_.canvas({
    key: 'hdr:back', x: bz.x, y: bz.y, w: bz.w, h: bz.h, z: 12,
    deps: [backDown, bz.w, bz.h, g.rowY],
    draw: function(c) {
      var icon = backIconSize(env);
      c.setFont(FONT.back);
      var tm = c.measureText('Back');
      // Transparent at rest (the zone hangs below the rule on tall
      // screens); filled while pressed, like drawHeader.
      if (backDown) { c.setColor(THEME.ink); c.fillRect(0, 0, bz.w, bz.h); }
      c.setColor(backDown ? '#FFFFFF' : '#000000');
      drawIcon(c, 'back', PAD - bz.x, g.rowY - bz.y + Math.floor((g.rowH - icon) / 2), icon, icon);
      c.fillText('Back', PAD - bz.x + icon + Math.floor(GAP / 2),
                 g.rowY - bz.y + Math.floor((g.rowH - tm.height) / 2));
    }
  }).on({ tap: 'back_btn' }).transition(ui_.FADE).enter(SETTLED));

  var ar = W - PAD;
  for (var i = 0; i < acts.length; i++) {
    var a = acts[i], aw = actionWidth(a.label), ax = ar - aw;
    var down = pressing(env, ax, g.rowY, aw, g.rowH);
    // The card spans drawHeader's touch target (the header band, at least
    // uiMinTouchPx wide); the key itself is drawn at (ox, oy) inside it.
    var az = uiHeaderActionZone(env, { x: ax, y: g.rowY, w: aw, h: g.rowH });
    nodes.push(ui_.canvas({
      key: 'hdr:act:' + a.id, x: az.x, y: az.y, w: az.w, h: az.h, z: 12,
      deps: [a.label, aw, g.rowH, down, az.x, az.y, az.w, az.h],
      draw: (function(label, isDown, ox, oy, kw, kh) {
        return function(c, e, it) {
          if (isDown) { c.setColor(THEME.ink); c.fillRect(ox, oy, kw, kh); }
          c.setColor(isDown ? '#FFFFFF' : '#000000');
          c.setFont(FONT.back);
          var m = c.measureText(label);
          // Right edge where drawHeader puts it: 12px inside the action.
          c.fillText(label, ox + kw - 12 - Math.ceil(m.width), oy + Math.floor((kh - m.height) / 2));
        };
      })(a.label, down, ax - az.x, g.rowY - az.y, aw, g.rowH)
    }).on({ tap: a.id }).transition(ui_.FADE).enter(SETTLED));
    ar = ax - GAP;
  }
  return nodes;
}

// button(env, key, label, rect, id, opts) -> node: drawButton's look in a
// texture keyed by its label, size and press state.
function button(env, key, label, r, id, opts) {
  opts = opts || {};
  var h = Math.max(48, FONT.body + PAD, r.h);
  var down = pressing(env, r.x, r.y, r.w, h);
  return U(env).canvas({
    key: key, x: r.x, y: r.y, w: r.w, h: h, z: opts.z || 12,
    deps: [label, r.w, h, !!opts.filled, opts.font || 0, down],
    draw: function(c, e, it) {
      c.clear(THEME.bg);
      c.setColor(THEME.ink);
      c.setFont(opts.font || FONT.body);
      drawButton(c, env, label, 0, 0, it.w, it.h, null, { filled: opts.filled, pressed: down });
    }
  }).on({ tap: id });
}

// ---- fallback: the same nodes, painted ---------------------------------------

// No env.layers (or embedded): lay the tree out with the stdlib's own layout
// pass and run each canvas draw straight onto the frame, in z order, with
// the node's tap id as a plain hit zone. Same pixels, same ids.
function paintTree(ctx, env, root) {
  if (!root) return;
  var flat = { _ordinal: 0 };
  _layoutUiNode(root, { x: 0, y: 0, w: env.w, h: env.h }, 'root', flat);
  delete flat._ordinal; delete flat._widgets;
  var items = Object.keys(flat).map(function(k) { return flat[k]; });
  items.sort(function(a, b) { return (a.opts.z || 0) - (b.opts.z || 0); });
  for (var i = 0; i < items.length; i++) {
    var it = items[i], o = it.opts;
    if (it.type === 'canvas' && typeof o.draw === 'function') {
      ctx.save();
      ctx.translate(it.x, it.y);
      ctx.clip(0, 0, it.w, it.h);
      o.draw(ctx, env, it);
      ctx.unclip();
      ctx.restore();
    }
    var hit = o.on && typeof o.on.tap === 'string' ? o.on.tap : o.hit;
    if (hit) env.hitZone(it.x, it.y, it.w, it.h, hit);
  }
}

module.exports = {
  useTree: useTree, idFor: idFor, headerTop: headerTop,
  header: header, button: button, paintTree: paintTree
};
