// Onboarded flag: data/settings.json key `onboarded` (true), read/written with readSharedSettings/writeSharedSettings.
//
// app.welcome@full - first-run onboarding (release UX 3b, screens 1, 2 and 5).
// The launcher opens it while that flag is missing; Settings > "Show welcome
// again" deletes the flag and opens it. Skip, Done, Open Terminal and Back on
// the first page all set the flag, so a first run never nags twice.
//
// Paged, never scrolled. Back and Skip sit in the header on every page. The
// "How to move" copy is built from what the host really has: hardware-key
// hints only with env.system.hardwareKeyboard, Android Back only on Android.

var PAGE_COUNT = 3;

function onAndroid(env) { return !env.capabilities; }
function hasKeyboard(env) { return !!(env.system && env.system.hardwareKeyboard); }
function hasTerminal(env) { return hostSupports(env, 'terminal'); }

function markOnboarded(env) {
  var shared = readSharedSettings(env);
  if (shared.onboarded === true) return;
  shared.onboarded = true;
  writeSharedSettings(env, shared);
}

// Leave for good: flag set, next visit starts on page 1.
function finish(env) {
  markOnboarded(env);
  env.state.page = 0;
  env.back();
}

// Host copy from env.capabilities (absent = the Android reference phone),
// never env.system.platform. The vibe-testbed runner IS the Kindle host, so
// its renders show the Kindle line on every geometry; a phone shows its own.
function welcomeText(env) {
  var caps = env.capabilities;
  if (caps && caps.kindle === true) return 'A calm home for your Kindle. Big text, no feeds, an agent when you need one.';
  if (isEinkSlow(env)) return 'A calm phone for e-ink. Big text, no feeds, an agent when you need one.';
  if (caps && caps.ios === true) return 'A calm, paper-like home. Big text, no feeds, an agent when you need one.';
  return 'A calm, paper-like phone. Big text, no feeds, an agent when you need one.';
}

// [what you do, what it does]. Every line must be true on this host.
function moveSections(env) {
  var touch = [
    ['Swipe left or right', 'Turn pages.'],
    ['Tap Back, top left', 'Go back one screen.']
  ];
  if (onAndroid(env)) {
    touch.push(uiIsMinimalPhone(env)
      ? ['Back key under the screen', 'Also goes back.']
      : ['Android Back', 'Also goes back.']);
  }
  if (!hasKeyboard(env)) touch.push(['Tap a text box', 'The keyboard opens.']);
  var out = [{ label: 'Touch', rows: touch }];
  if (hasKeyboard(env)) {
    var keys = onAndroid(env) && uiIsMinimalPhone(env)
      ? [['Alt + W E R  S D F  Z X C', 'Type 1 to 9. 0 has its own key.'],
         ['Right Shift', 'Works as Ctrl in Terminal.']]
      : [['Arrow keys', 'Turn pages.'],
         ['Esc', 'Go back.']];
    out.push({ label: 'Keyboard', rows: keys });
  }
  return out;
}

// Wrapped paragraph from x; returns the y below it.
function para(ctx, text, x, y, w, gap) {
  var lines = wrapText(ctx, text, w);
  var lh = textHeight(ctx) + gap;
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, y + i * lh);
  return y + lines.length * lh;
}

function drawWelcome(ctx, env, x, y, w) {
  ctx.setFont(FONT.hero, 'bold');
  ctx.fillText('Berrry OS', x, y);
  y += textHeight(ctx) + PAD;
  ctx.setFont(FONT.body);
  return para(ctx, welcomeText(env), x, y, w, GAP);
}

function drawMove(ctx, env, x, y, w) {
  ctx.setFont(FONT.heading, 'bold');
  ctx.fillText('How to move', x, y);
  y += textHeight(ctx) + PAD;
  var secs = moveSections(env);
  for (var si = 0; si < secs.length; si++) {
    if (si > 0) y += PAD;
    y = sectionLabel(ctx, env, secs[si].label, y, { x: x, w: w });
    var rows = secs[si].rows;
    for (var ri = 0; ri < rows.length; ri++) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body, 'bold');
      y = para(ctx, rows[ri][0], x, y, w, Math.round(GAP / 2));
      ctx.setFont(FONT.body);
      y = para(ctx, rows[ri][1], x, y, w, Math.round(GAP / 2));
      y += GAP;
    }
  }
  return y;
}

function drawAgent(ctx, env, x, y, w) {
  ctx.setFont(FONT.heading, 'bold');
  ctx.fillText('Meet the agent', x, y);
  y += textHeight(ctx) + PAD;
  ctx.setFont(FONT.body);
  if (!hasTerminal(env)) {
    y = para(ctx, 'Ask it to plan your day, find a place to eat, or build you a widget.', x, y, w, GAP);
    y += GAP;
    return para(ctx, "It runs in Terminal, which this device doesn't have.", x, y, w, GAP);
  }
  y = para(ctx, 'Ask it to plan your day, find a place to eat, or build you a widget. It runs in Terminal.', x, y, w, GAP);
  y += PAD;
  y = para(ctx, 'To sign in, open Terminal and type:', x, y, w, GAP);
  y += GAP;
  // The command in the terminal face, boxed so it reads as "type this".
  ctx.setFont(FONT.body, 'mono');
  var cmd = 'claude auth login';
  var boxH = textHeight(ctx) + GAP * 3;
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(x, y, w, boxH);
  ctx.setLineWidth(1);
  ctx.fillText(truncateText(ctx, cmd, w - PAD * 2), x + PAD, midTextY(ctx, y, boxH));
  return y + boxH;
}

module.exports = {
  name: 'app.welcome',
  params: {},

  init(env) {
    initState(env, { page: 0 });
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state;
      var page = s.page || 0;
      var input = env.input || {};
      if (handleBack(env)) {
        // Back steps through the pages; on the first one it leaves (and
        // counts as Skip, so the launcher does not reopen us).
        if (page > 0) { s.page = page - 1; return claimed(); }
        markOnboarded(env);
        return true;
      }
      var hit = input.hit;
      if (hit === 'skip' || hit === 'done') { finish(env); return true; }
      if (hit === 'next' || (input.key === 'Enter' && page < PAGE_COUNT - 1)) {
        s.page = Math.min(page + 1, PAGE_COUNT - 1);
        return true;
      }
      if (input.key === 'Enter') { finish(env); return true; }
      if (hit === 'open_terminal') {
        markOnboarded(env);
        s.page = 0;
        env.back();
        env.navigate('app.terminal@full()');
        return true;
      }
      if (hit === 'open_limits') { env.navigate('app.limits@full()'); return true; }
      return pageListInput(env, { stateKey: 'page', totalPages: PAGE_COUNT });
    });
  },

  // Retained tree (uiTreeMode): header card, the page (body, buttons, link)
  // as one card, and the pager. Without a layer engine render() paints the
  // same tree.
  layout(env) { return uiTreeMode(env) ? welcomeTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, welcomeTree(env));
  },

  destroy(env) {}
};

function welcomeTree(env) {
  var W = env.w, H = env.h, s = env.state;
  var page = Math.max(0, Math.min(s.page || 0, PAGE_COUNT - 1));
  s.page = page;
  var hopts = { action: { label: 'Skip', id: 'skip' } };
  var top = uiHeaderHeight(env, hopts);
  var pagerH = uiPagerHeight(env);
  var pagerY = H - pagerH;
  var pr = env.input.pressed || null;  // lint-render-input: allow
  if (pr === '_page_prev' || pr === '_page_next' || pr === 'back_btn' || pr === 'skip') pr = null;

  // The page card spans from the top (the header covers it there) so its
  // chevron draws untransformed, as it did straight into the frame.
  var kids = [ui.header(env, 'Welcome', hopts), ui.canvas({
    key: 'page', x: 0, y: 0, w: W, h: pagerY, origin: 'widget', zones: true,
    deps: [W, H, top, page, pr, hasTerminal(env), hasKeyboard(env)], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, pagerY - top);   // opaque card
      ctx.setColor('#000000');
      drawWelcomePage(ctx, env, page, top, pagerY);
    }
  }).enter({ opacity: 1, scale: 1 })];

  // In a layer tree the pager is ui.pagerIndicator (drawPageIndicator makes
  // engine cards of its own on VSYNC); painted, drawPageIndicator as before,
  // in a card spanning the screen so the chevrons draw untransformed.
  if (uiTreeMode(env)) {
    kids.push(ui.pagerIndicator(env, { key: 'ind', page: page, count: PAGE_COUNT,
                                       x: PAD, y: pagerY, w: W - PAD * 2, h: pagerH }));
  } else {
    var ipr = env.input.pressed || null;  // lint-render-input: allow
    kids.push(ui.canvas({
      key: 'ind', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, page, ipr], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#000000');
        drawPageIndicator(ctx, env, page, PAGE_COUNT, PAD, pagerY, W - PAD * 2, pagerH);
      }
    }).enter({ opacity: 1, scale: 1 }));
  }
  return ui.zstack({ key: 'welcome' }, kids);
}

function drawWelcomePage(ctx, env, page, top, pagerY) {
  var W = env.w;

  // One centred column; wide panels get a readable measure, not edge-to-edge.
  var colW = Math.min(W - PAD * 2, uiSize(560, env, { min: 280 }));
  var x = Math.floor((W - colW) / 2);

  // Footer, bottom up: pager, then the page's buttons.
  var btnH = uiTouchSize(env, 56, { min: 56, max: 104 });
  var by = pagerY - GAP * 2 - btnH;
  ctx.setFont(FONT.body, 'bold');
  if (page < PAGE_COUNT - 1) {
    drawButton(ctx, env, page === 0 ? 'Get started' : 'Next', x, by, colW, btnH, 'next', { filled: true });
  } else if (hasTerminal(env)) {
    var half = Math.floor((colW - GAP) / 2);
    drawButton(ctx, env, 'Open Terminal', x, by, half, btnH, 'open_terminal', { filled: true });
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Maybe later', x + half + GAP, by, colW - half - GAP, btnH, 'done');
  } else {
    drawButton(ctx, env, 'Done', x, by, colW, btnH, 'done', { filled: true });
  }

  // Last page: the way to the limits page, as a plain link row.
  var bodyBottom = by - GAP * 2;
  if (page === PAGE_COUNT - 1) {
    var linkH = uiTouchSize(env, 56);
    var ly = by - GAP - linkH;
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    ctx.fillText("What Berrry can't do", x, midTextY(ctx, ly, linkH));
    var chs = uiPx(env, 24);
    drawIcon(ctx, 'chevron_right', x + colW - chs, ly + Math.floor((linkH - chs) / 2), chs, chs);
    env.hitZone(x, ly, colW, linkH, 'open_limits');
    bodyBottom = ly - GAP;
  }

  ctx.clip(0, top, W, Math.max(0, bodyBottom - top));
  ctx.setColor('#000000');
  var y = top + PAD;
  if (page === 0) {
    // The greeting sits a third of the way down instead of hugging the rule.
    ctx.setFont(FONT.hero, 'bold');
    var blockH = textHeight(ctx) + PAD;
    ctx.setFont(FONT.body);
    blockH += wrapText(ctx, welcomeText(env), colW).length * (textHeight(ctx) + GAP);
    y = Math.max(y, top + Math.floor((bodyBottom - top - blockH) / 3));
    drawWelcome(ctx, env, x, y, colW);
  }
  else if (page === 1) drawMove(ctx, env, x, y, colW);
  else drawAgent(ctx, env, x, y, colW);
  ctx.unclip();
}
