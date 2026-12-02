// Design-choice picker for the widget-in-Claude loop. Renders several option
// widgets one per page; the user swipes (or taps the pager arrows) between them
// and taps "Pick" to choose. The chosen label is emitted as a generic embed
// result; a terminal host adapts it into PTY input when needed.
//
// Opened as a modal, it drives the terminal's modal HEADER: it publishes a
// title + a "Pick" right-action via cacheShared('_modalHdr'); the terminal
// draws them next to Back and reports a tap via cacheShared('_modalActionFired').
// So the picker itself is pure content — full-height preview, no chrome.
//
//   +- berrry modal -+
//   | @ app.pick@full |
//   | ? q=Which layout? |
//   | ? o1=dev.preview_a@full |
//   | ? l1=Compact |
//   | ? o2=dev.preview_b@full |
//   | ? l2=Spacious |
//   +----------------+
//
// Params: q (header title), o1..o8 (option specs), l1..l8 (labels; the reply).
//
// Or f=<file> under vibe/data/ (an agent writes pick/<name>.json):
//   {"q": "What next?", "options": [{"spec": "app.x@full", "label": "X"}, ...]}
// so the box is three rows (@ spec, ? f=...) instead of one per param. An
// agent puts a blank line between box rows, so a long box overflows the screen.

function reply(env, text) {
  if (!emitEmbedResult(env, { type: 'submit', value: text })) {
    env.log('pick: no _embedId' + (verboseLogs(env) ? ' (' + text + ')' : ''));
  }
}

// Option list from params. Shared by render and onInput so the two cannot drift
// on how o1..o8 / l1..l8 are interpreted.
var _file = null;   // {f, mtime, data}: the parsed f= file

// The f= file's {q, options}, re-read when it changes; null without f.
function fileParams(env, p) {
  if (!p.f || !env.fs) return null;
  var st = env.fs.stat(p.f);
  var mtime = st ? st.mtime : 0;
  if (!_file || _file.f !== p.f || _file.mtime !== mtime) {
    var data = null;
    try { data = JSON.parse(env.fs.read(p.f) || 'null'); } catch (e) { env.log('pick: bad ' + p.f); }
    _file = { f: p.f, mtime: mtime, data: data };
  }
  return _file.data;
}

// The params with an f= file folded in: its q and options as q, o<i>, l<i>.
function effective(env) {
  var p = env.params || {};
  var d = fileParams(env, p);
  if (!d) return p;
  var out = {};
  for (var k in p) out[k] = p[k];
  if (d.q && !out.q) out.q = d.q;
  var list = Array.isArray(d.options) ? d.options : [];
  for (var i = 0; i < list.length && i < 8; i++) {
    out['o' + (i + 1)] = list[i].spec;
    out['l' + (i + 1)] = list[i].label;
  }
  return out;
}

function options(p) {
  var out = [];
  for (var i = 1; i <= 8; i++) {
    if (p['o' + i]) out.push({ spec: p['o' + i], label: p['l' + i] || ('Option ' + i) });
  }
  return out;
}

module.exports = {
  name: 'app.pick',
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,

  // Input is handled here; render() is draw-only. The option list is rebuilt
  // from params exactly as render does, so no handoff is needed.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var p = effective(env);
      var opts = options(p);
      var n = opts.length;
      if (!n) return false;
      var page = env.state.page || 0;
      if (page >= n) page = n - 1;
      var before = page;
      var input = env.input || {};

      if (input.hit === 'pick') { reply(env, opts[page].label); return true; }

      // A fling is a swipe; a slower stroke (over the kernel's flingMs, the
      // usual e-ink finger) only reports a drag end, so page on that too, with
      // pageListInput's distance rule. One finger, one page.
      var step = 0, dr = input.drag;
      if (input.swipe && input.swipe.active) {
        if (input.swipe.dir === 'left') step = 1;
        else if (input.swipe.dir === 'right') step = -1;
      } else if (dr && dr.ended) {
        var dx = (dr.x || 0) - (dr.startX || 0), dy = (dr.y || 0) - (dr.startY || 0);
        if (Math.abs(dx) >= Math.max(72, Math.round((env.w || 600) * 0.16)) &&
            Math.abs(dx) > Math.abs(dy) * 1.15) step = dx < 0 ? 1 : -1;
      }
      if (step && !gestureSpent(env)) {
        spendGesture(env);
        page = Math.max(0, Math.min(n - 1, page + step));
      }
      if (input.hit === '_page_next' && page < n - 1) page++;
      if (input.hit === '_page_prev' && page > 0) page--;
      env.state.page = page;
      return page !== before;
    });
  },

  // Retained tree (uiTreeMode): the caption card, the rule + pager, and the
  // option preview as a ui.widget child. Embedded (the modal, the usual case)
  // and hosts without a layer engine paint the same tree from render().
  layout: function (env) { return uiTreeMode(env) ? pickTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, pickTree(env));
  }
};

function pickTree(env) {
  var p = effective(env);
  var opts = options(p);

  var W = env.w, H = env.h;
  if (!opts.length) {
    return ui.zstack({ key: 'pick' }, [ui.canvas({
      key: 'none', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, W, H);
        ctx.setColor('#000000');
        ctx.setFont(FONT.body); centerText(ctx, 'No options given', GAP * 2, W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  if (env.state.page == null) env.state.page = 0;
  var n = opts.length;
  var page = Math.max(0, Math.min(env.state.page | 0, n - 1));

  // Publish the modal header: title + the Pick right-action. The terminal
  // modal draws these beside Back and fires _modalActionFired on tap.
  if (env.cacheShared) {
    env.cacheShared('_modalHdr', { title: p.q || 'Pick one', action: 'Pick' });
    if (env.cacheShared('_modalActionFired')) {
      env.cacheShared('_modalActionFired', null);
      reply(env, opts[page].label);
      return ui.zstack({ key: 'pick' }, []);  // modal is closing; nothing more to draw
    }
  }

  env.state.page = page;

  // --- option label + page count (small caption) ---
  // Round 4: the option name in bold body on the left, the count as a plain
  // caption on the right margin.
  var y = GAP;
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body, 'bold');
  var lh = textHeight(mc);
  mc.restore();
  var capTop = y, capH = lh + GAP * 2;
  y += lh + GAP * 2;

  // --- pager pinned flush to the bottom; a rule strip sits above it ---
  var pagerH = 48;
  var pagerY = H - pagerH;
  var bandTop = pagerY - GAP - RULE;
  var label = opts[page].label;
  var pr = env.input.pressed || null;  // lint-render-input: allow

  // Cards around the preview (a ui.widget draws on the base, under the
  // cards). In a layer tree the pager is ui.pagerIndicator (drawPageIndicator
  // makes engine cards of its own on VSYNC); painted, the card draws
  // drawPageIndicator as before. That card spans the screen, transparent
  // above the band, so the chevrons draw untransformed.
  var tree = uiTreeMode(env);
  var cTop = y, cH = bandTop - GAP - cTop;
  // A zone of ours under the preview. Motion goes to the owner of the zone
  // under the finger; with none there (a display-only preview), a swipe in a
  // modal went to modal_host alone and the picker never paged. Listed first
  // so a preview's own zones, registered after it, still win their taps.
  var kids = [ui.canvas({
    key: 'swipe', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, cTop, cH], transition: _UI_CUT,
    draw: function () { if (cH > 32) env.hitZone(0, cTop, W, cH, 'pick_area'); }
  }).enter({ opacity: 1, scale: 1 }), ui.canvas({
    key: 'cap', x: 0, y: 0, w: W, h: capTop + capH, origin: 'widget', zones: true,
    deps: [W, page, n, label], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, W, capTop + capH);
      ctx.setColor('#000000');
      var cap = (page + 1) + ' of ' + n;
      ctx.setFont(FONT.small);
      var capW = ctx.measureText(cap).width;
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(truncateText(ctx, label, W - PAD * 2 - capW - GAP * 2), PAD, capTop);
      ctx.setFont(FONT.small);
      ctx.fillText(cap, W - PAD - capW, capTop + lh - textHeight(ctx));
    }
  }).enter({ opacity: 1, scale: 1 }), ui.canvas({
    key: 'pager', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, page, n, tree, tree ? null : pr], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, bandTop, W, H - bandTop);
      ctx.setColor('#000000');
      ctx.fillRect(PAD, bandTop, W - PAD * 2, RULE);
      if (!tree) drawPageIndicator(ctx, env, page, n, PAD, pagerY, W - PAD * 2, pagerH);
    }
  }).enter({ opacity: 1, scale: 1 })];
  if (tree) kids.push(ui.pagerIndicator(env, { key: 'ind', page: page, count: n,
                                               x: PAD, y: pagerY, w: W - PAD * 2, h: pagerH }));

  // --- option preview: fills the space above the rule, no border/chrome ---
  if (cH > 32) {
    var spec = opts[page].spec.indexOf('(') >= 0 ? opts[page].spec : opts[page].spec + '()';
    kids.push(ui.widget(spec, { x: PAD, y: cTop, w: W - PAD * 2, h: cH }));
  }
  return ui.zstack({ key: 'pick' }, kids);
}
