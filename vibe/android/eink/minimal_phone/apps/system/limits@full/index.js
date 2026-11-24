// app.limits@full - "What Berrry can't do" (release UX 3c). Reached from
// Settings > About and from the last welcome page; not a launcher tile.
//
// Static and paged, but host-aware: every line is chosen from what this host
// reports (env.capabilities; absent = the Android reference runtime), so a
// Kindle never reads about the dialer and a phone never reads "no calls".
// Each Android claim was checked against the shipped apps:
//   - voicemail@full is a design plan, not an inbox;
//   - email@full needs a self-hosted HTTP mail proxy (no IMAP/Gmail sign-in);
//   - phone@full dials through a tel: intent, the system dialer places calls;
//   - the refresh mode lives in the vendor quick settings (refreshlab@full,
//     docs/eink-refresh-service.md), Berrry cannot set it;
//   - no app plays video.

function cap(env, key) { return hostSupports(env, key); }
function onAndroid(env) { return !env.capabilities; }
// callHandoff/messageHandoff are host additions (iOS), not in the engine's
// default table: a host that never mentions them does not have them.
function handoff(env, key) { return !!(env.capabilities && env.capabilities[key] === true); }

// [title, detail] for each limit that is true on this host, in reading order.
function limitsFor(env) {
  var out = [];
  var caps = env.capabilities || {};

  if (onAndroid(env)) {
    out.push(['No app store', 'Install apps the usual Android way, then open them from Apps.']);
  } else if (cap(env, 'appLaunch') && caps.appList === false) {
    out.push(["Can't see your apps", 'Apps opens a short list of apps Berrry knows how to launch.']);
  } else if (!cap(env, 'appLaunch')) {
    out.push(['Only Berrry apps', "This device can't open Android or iPhone apps."]);
  }

  if (cap(env, 'telephony')) {
    out.push(["Berrry isn't the dialer", 'Calls hand off to the system Phone app.']);
    out.push(['No voicemail app yet', 'Call your voicemail from the Phone app.']);
  } else if (handoff(env, 'callHandoff') && handoff(env, 'messageHandoff')) {
    out.push(['Calls and texts hand off', "They open the Phone and Messages apps. Berrry can't read your call history or texts."]);
  } else if (handoff(env, 'messageHandoff')) {
    out.push(['No calls', "Texts open the Messages app. Berrry can't read them."]);
  } else if (handoff(env, 'callHandoff')) {
    out.push(['Calls hand off', "They open the Phone app. Berrry can't read your call history. No texts."]);
  } else {
    out.push(['No calls or texts', 'This device has no phone.']);
  }

  // email@full stays hidden behind Developer tools until it can sign in itself.
  if (onAndroid(env)) {
    out.push(['No mail app yet', 'Use your mail app from Apps, or webmail in the Browser.']);
  } else if (cap(env, 'browser')) {
    out.push(['No mail app yet', 'Read webmail in the Browser.']);
  } else {
    out.push(['No mail', 'Berrry has no mail app yet.']);
  }

  if (onAndroid(env) && isEinkSlow(env)) {
    out.push(["Can't change refresh mode", 'Set the e-ink refresh mode from the phone’s quick settings.']);
  }

  out.push(['No video', isEinkSlow(env)
    ? "E-ink is for reading: pages turn, they don't scroll."
    : 'Berrry has no video player.']);

  if (!cap(env, 'camera')) out.push(['No camera', 'No photos and no QR scanning.']);
  if (!cap(env, 'audio')) out.push(['No sound', 'No music, radio or recording.']);
  else if (!cap(env, 'audioCapture')) out.push(['No recording', 'The microphone is not available.']);
  if (!cap(env, 'browser')) out.push(['No web browser', "Berrry can't open web pages here."]);
  if (!cap(env, 'network')) out.push(['No internet', 'Weather, maps and the agent need a connection.']);
  if (!cap(env, 'gps')) out.push(['No location', "Apps can't tell where you are."]);
  if (!cap(env, 'contactsProvider') || !cap(env, 'calendarProvider')) {
    out.push(['No phone contacts or calendar', "Berrry can't read an account's contacts or calendar here."]);
  }

  if (cap(env, 'terminal')) {
    out.push(['The agent needs an account', 'Sign in to Claude in Terminal. It needs the internet.']);
  }
  if (env.capabilities) {
    out.push(['Some apps are hidden', 'Home only shows the apps this device can run.']);
  }
  return out;
}

// One item: bold title, plain detail, both wrapped. Returns its height and,
// when draw is set, draws it.
function itemBlock(ctx, item, x, y, w, draw) {
  var lineGap = Math.round(GAP / 2);
  var h = 0;
  ctx.setFont(FONT.body, 'bold');
  var tl = wrapText(ctx, item[0], w), th = textHeight(ctx) + lineGap;
  for (var i = 0; i < tl.length; i++) { if (draw) ctx.fillText(tl[i], x, y + h); h += th; }
  ctx.setFont(FONT.body);
  var dl = wrapText(ctx, item[1], w), dh = textHeight(ctx) + lineGap;
  for (var j = 0; j < dl.length; j++) { if (draw) ctx.fillText(dl[j], x, y + h); h += dh; }
  return h;
}

module.exports = {
  name: 'app.limits',
  params: {},

  init(env) {
    initState(env, { page: 0 });
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  // Retained tree (uiTreeMode): header and a ui.pager over the packed
  // pages (one kept canvas each); pageListInput(env, {stateKey: 'page'})
  // drives it. Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? limitsTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, limitsTree(env));
  },

  destroy(env) {}
};

function limitsTree(env) {
  var W = env.w, H = env.h, s = env.state;
  var top = uiHeaderHeight(env);

  var colW = Math.min(W - PAD * 2, uiSize(640, env, { min: 280 }));
  var x = Math.floor((W - colW) / 2);
  var items = limitsFor(env);
  var spacing = PAD;

  // Pack items into pages by measured height; the pager is reserved only
  // when they do not all fit.
  var mc = env._ctx;
  mc.save();
  var heights = items.map(function (it) { return itemBlock(mc, it, x, 0, colW, false); });
  mc.restore();
  function pack(room) {
    var pages = [[]], used = 0;
    for (var i = 0; i < items.length; i++) {
      var need = heights[i] + (pages[pages.length - 1].length ? spacing : 0);
      if (used + need > room && pages[pages.length - 1].length) { pages.push([]); used = 0; need = heights[i]; }
      pages[pages.length - 1].push(i);
      used += need;
    }
    return pages;
  }
  var pagerH = uiPagerHeight(env);
  var room = H - top - PAD * 2;
  var pages = pack(room);
  if (pages.length > 1) pages = pack(room - pagerH);
  var bandH = H - top - (pages.length > 1 ? pagerH : 0);

  return ui.zstack({ key: 'limits' }, [
    ui.header(env, "What Berrry can't do"),
    ui.pager(env, { key: 'page', stateKey: 'page', count: pages.length, wrap: false, keys: 'all',
                    x: 0, y: top, w: W, h: bandH,
                    indicator: { x: PAD, y: H - pagerH, w: W - PAD * 2, h: pagerH } }, function (p) {
      var list = pages[p] || [];
      return ui.canvas({
        key: 'page', x: 0, y: top, w: W, h: bandH, origin: 'widget',
        deps: [p, list.map(function (i) { return items[i]; }), W, H, top, bandH, colW],
        draw: function (ctx) {
          ctx.setColor('#FFFFFF');
          ctx.fillRect(0, top, W, bandH);
          var y = top + PAD;
          for (var k = 0; k < list.length; k++) {
            if (k > 0) y += spacing;
            ctx.setColor('#000000');
            y += itemBlock(ctx, items[list[k]], x, y, colW, true);
          }
        }
      });
    })
  ]);
}
