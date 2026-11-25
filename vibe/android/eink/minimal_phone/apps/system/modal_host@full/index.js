// Generic host for a "berrry modal" widget, pushed onto the REAL nav stack
// (env.navigate) instead of being drawn as an overlay inside the terminal. The
// engine renders only the top-of-stack widget, so the terminal doesn't run
// while a modal is up — no input double-landing, no manual gating, and Back is
// handled by the nav stack like any other screen.
//
// The terminal stashes {spec, params, tab} in cacheShared under a key and
// navigates here with that key (navigate's own params are size-limited, so the
// payload rides in cacheShared). We draw the chrome (Back + title + optional
// child action), render the child embedded below it, and pop ourselves when the
// child emits an embed result or Back is pressed.
//
// A child drives the header by publishing cacheShared('_modalHdr', {title,
// action}); a tap on the action is reported back via '_modalActionFired'.
// {chromeless: true} drops the header: the child gets the whole screen and
// draws its own Back (id 'back_btn', so the default Back still pops us).
//
// Back is the runtime's job now. This host used to detect it and call
// env.back() itself, which pops TWICE under the opt-out default (verified:
// back_empty=1 printed twice, the only widget in the tree that did). It now
// only cleans up its cacheShared keys and lets the unclaimed Back pop.
//
// The old '_modalSubview' / '_modalBackToChild' handshake is gone with it: no
// child ever published '_modalSubview', so it never fired, and a child that
// wants to keep the modal open now claims the event instead -- return
// claimed() from its own onInput, which is the general mechanism this
// cacheShared protocol was a one-off substitute for.

function shortSpec(spec) { return (spec || '').replace(/^app\./, '').replace(/@.*$/, ''); }

function titleFor(hdr, data) {
  return (hdr && hdr.title) || (data && data.params && data.params.q)
    || (data && shortSpec(data.spec)) || 'Modal';
}

function optsFor(hdr) {
  var opts = null;
  if (hdr && hdr.action) {
    opts = opts || {};
    opts.actions = [{ label: hdr.action, id: 'modal_action', filled: true }];
  }
  if (hdr && hdr.subtitle) { opts = opts || {}; opts.subtitle = hdr.subtitle; }
  return opts;
}

function chromelessFor(env, hdr, data) {
  var spec = data && data.spec;
  if (!spec) return false;
  var map = env.state.chromeless || (env.state.chromeless = {});
  if (hdr && hdr.chromeless != null) map[spec] = !!hdr.chromeless;
  else if (hdr && (hdr.title || hdr.action)) map[spec] = false;
  return !!map[spec];
}

// The payload the terminal stashed for us: cacheShared under params.k, or the
// inline copy on the navigate params when that read comes back empty.
function modalData(env) {
  var k = env.params && env.params.k;
  var data = (k && env.cacheShared) ? env.cacheShared(k) : null;
  if ((!data || !data.spec) && env.params && env.params.spec) {
    data = { spec: env.params.spec, params: env.params.params || {}, tab: env.params.tab };
  }
  return data;
}

// Tree mode: the header as a card (nothing when chromeless) and the empty
// state; the child itself is still rendered from render(), retained, so it
// publishes its header in the same frame and render() can tell whether the
// card needs another frame. hdrSig is what this tree's header shows.
function hostTree(env) {
  var data = modalData(env);
  var hdr = env.cacheShared && env.cacheShared('_modalHdr');
  var bare = chromelessFor(env, hdr, data);
  var title = titleFor(hdr, data), opts = optsFor(hdr);
  env.scratch('hdrSig', headerSig(hdr, data, bare));
  var nodes = [];
  if (!bare) nodes.push(ui.header(env, title, opts || undefined));
  if (!data || !data.spec) {
    var y = bare ? 0 : uiHeaderSlots(env, title, opts || undefined).top, W = env.w;
    nodes.push(ui.canvas({
      key: 'empty', x: 0, y: y, w: W, h: FONT.body * 3 + 40, origin: 'widget', deps: [W, y],
      transition: _UI_CUT,
      draw: function (c) {
        c.setColor('#000000');
        c.setFont(FONT.body);
        centerText(c, 'No modal data', y + 40, W);
      }
    }).enter({ opacity: 1, scale: 1 }));
  }
  return ui.zstack({ key: 'modal' }, nodes);
}

function headerSig(hdr, data, bare) {
  return JSON.stringify([bare, titleFor(hdr, data), optsFor(hdr)]);
}

function cleanupKeys(env, k) {
  if (k) env.cacheShared(k, null);
  env.cacheShared('_modalHdr', null);
  env.cacheShared('_modalActionFired', null);
}

module.exports = {
  name: 'app.modal_host',

  // The host's own input (Back, the header action) is handled here; render() no
  // longer reads env.input for it. Everything else still has to reach render:
  // the embedded child is dispatched from inside env.render(), so this ALWAYS
  // asks for a repaint -- declining would end the frame before the child ever
  // saw the event.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      var k = env.params && env.params.k;
      // Unclaimed Back: drop our cacheShared keys and let the runtime pop.
      // Claiming (or calling env.back()) here would pop twice.
      if (backPressed(env)) { cleanupKeys(env, k); return true; }
      if (env.input.hit === 'modal_action') env.cacheShared('_modalActionFired', 1);
      return true;
    });
  },

  layout: function (env) {
    return uiTreeMode(env) ? hostTree(env) : null;
  },

  render: function (ctx, env) {
    var k = env.params && env.params.k;
    var data = modalData(env);
    var tree = uiTreeMode(env);

    function cleanup() { cleanupKeys(env, k); }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header: title + optional child-published right-action.
    var hdr = env.cacheShared && env.cacheShared('_modalHdr');
    var title = titleFor(hdr, data);
    var opts = optsFor(hdr);
    // Chromeless is remembered per child spec: the child only publishes it
    // during its render, and Back clears _modalHdr before the pop, so the
    // live flag alone would flash our header in on open and on Back.
    var bare = chromelessFor(env, hdr, data);
    var y = bare ? 0 : tree ? uiHeaderSlots(env, title, opts || undefined).top : drawHeader(ctx, env, title, opts);

    // No payload? Show a state (NOT env.back — that could loop with the chip
    // re-firing) and let Back get out.
    if (!data || !data.spec) {
      if (tree) return;
      ctx.setFont(FONT.body);
      centerText(ctx, 'No modal data', y + 40, env.w);
      return;
    }

    // Don't let the tap that opened us (still held across the navigate) click
    // through onto the child's buttons (drawButton hit-tests by geometry).
    if (!env.scratch('ready')) {
      if (env.input.touch && env.input.touch.active) return;  // header only until release; lint-render-input: allow
      env.scratch('ready', 1);
    }

    var cp = {};
    for (var pk in (data.params || {})) cp[pk] = data.params[pk];
    var embedId = 'modal:' + (k || 'data') + ':' + data.spec;
    cp._embedId = embedId;
    var spec = data.spec.indexOf('(') >= 0 ? data.spec : data.spec + '()';
    // focus:true -- one child, and it owns the keyboard from the moment the
    // modal opens, without the user having to tap it first. It only SEEDS: the
    // runtime keeps focus after that, so a tap elsewhere still moves it.
    // retained:true -- a layout() child reconciles its own tree into layers
    // over our frame (we draw nothing under its rect), as it does full screen.
    env.render(spec, { x: 0, y: y, w: env.w, h: env.h - y, embedded: true, retained: true,
                       focus: true, params: cp });
    var result = takeEmbedResult(env, embedId);
    if (result) {
      var value = result && result.value != null ? result.value : result;
      if (data.tab != null && env.termWrite) env.termWrite(String(value) + '\r', data.tab);
      else {
        var token = cp._resultToken || cp.resultToken || data.resultToken;
        if (token) env.cacheShared('_result:' + token, { v: value });
      }
      cleanup();
      env.back();
      return;
    }

    // The child publishes its real title into _modalHdr during that render. If
    // it (or its subtitle) changed because of a swipe/page turn, repaint just the header band in
    // this same frame so the title and page content stay in sync.
    var hdr2 = env.cacheShared && env.cacheShared('_modalHdr');
    var title2 = titleFor(hdr2, data);
    var sub1 = (hdr && hdr.subtitle) || '', sub2 = (hdr2 && hdr2.subtitle) || '';
    // The child just asked for the whole screen (it publishes during render):
    // repaint once so it gets it, rather than one frame under our header.
    if (chromelessFor(env, hdr2, data) !== bare) { env.timeout(1); return; }
    // Tree mode: the header card was built before the child published; one
    // more frame rebuilds it when what it shows has changed.
    if (tree) {
      if (hdr2 && headerSig(hdr2, data, bare) !== env.scratch('hdrSig')) env.timeout(1);
      return;
    }
    if (y === 0) return;
    if (hdr2 && (title2 !== title || sub2 !== sub1)) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, 0, env.w, y);
      ctx.setColor('#000000');
      var y2 = drawHeader(ctx, env, title2, optsFor(hdr2));
      if (y2 !== y) env.timeout(1);
    }
  }
};
