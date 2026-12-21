// The "Show welcome again" row clears `onboarded` in data/settings.json (the
// shared store below); app.welcome sets it, the launcher reads it.

// Mirror the widget's settings into data/settings.json without dropping keys
// that other widgets own there (app.welcome's `onboarded`).
function saveShared(env) {
  var shared = readSharedSettings(env);
  var mine = env.state.settings || {};
  for (var k in mine) shared[k] = mine[k];
  writeSharedSettings(env, shared);
}

// Settings no longer fits one 600x800 screen at the device's 210dpi, so the
// rows are packed into pages (never scrolled). Each block is {h, draw(y)};
// a section label rides with the block below it.
function linkRow(ctx, env, label, y, h, id) {
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.body);
  ctx.fillText(label, PAD, midTextY(ctx, y, h - RULE));
  var chs = uiPx(env, 24);
  drawIcon(ctx, 'chevron_right', env.w - PAD - chs, y + Math.floor((h - RULE - chs) / 2), chs, chs);
  env.hitZone(0, y, env.w, h, id);
  drawRule(ctx, env, y + h - RULE);
}

// Software update (Android only): the headless service.updater polls the
// release manifest; its persisted state says whether a newer APK exists.
// Installing is manual for now: the row opens the APK URL in the browser.
var intents = require('./_intents.js');
var AGENTS = require('_agents');
var gallerySettings = require('_gallery_settings');
var _updateCheckAt = 0;   // a tap on the row asked the service to check

function updaterState(env) {
  var raw = env.fs.readAbs(VIBE_ROOT + '/state/service.updater.json');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function updateLabel(env) {
  var u = updaterState(env);
  if (u && u.pending && u.pending.versionCode) return 'Update: build ' + u.pending.versionCode + ' - download';
  if (Date.now() - _updateCheckAt < 5000) return 'Checking for updates...';
  if (u && u.lastError) return "Software update: couldn't check";
  return 'Check for updates';
}

module.exports = {
  name: 'app.settings',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.settings) {
      s.settings = {
        clockFormat: '12h',
        refreshRate: 'normal',
        fontSize: 'medium',
      };
    }
    // Added later than the block above; older saved states lack it. Default off.
    if (s.settings.devTools == null) s.settings.devTools = 'off';
    if (s.settings.openLinks == null) s.settings.openLinks = readSharedSettings(env).openLinks || 'berrry';
    // The agent a New session starts with (lib/_agents.js defaultProvider).
    if (s.settings.agent == null) s.settings.agent = AGENTS.defaultProvider(env);
    initState(env, { selected: -1, page: 0 });
  },

  // Input is handled here; render() is draw-only.
  onInput(events, env) {
    return eachInputEvent(env, events, function() {
      var hit = env.input.hit;
      if (env.scratch('galleryDitherOpen')) {
        if (backPressed(env)) {
          env.scratch('galleryDitherOpen', false);
          return claimed();
        }
        var saved = gallerySettings.select(env, hit);
        if (saved != null) {
          env.scratch('galleryDitherSaveError', !saved);
          return claimed();
        }
        return false;
      }
      if (handleBack(env)) return true;
      if (hit === 'open_gallery_dither') {
        env.scratch('galleryDitherOpen', true);
        env.scratch('galleryDitherSaveError', false);
        return claimed();
      }
      if (hit === 'default_home' && hostSupports(env, 'androidJni')) {
        require('_android').openSettings(env, 'android.settings.HOME_SETTINGS');
        return true;
      }
      if (hit === 'open_jobs') { env.navigate('app.jobs@full()'); return true; }
      if (hit === 'agent_setup') { if (env.agents && env.agents.configure) env.agents.configure(); return true; }
      // The built-in rescue screen (docs/security-modes.md): mode switch,
      // roll back, reset, logs. The host replaces this context with it.
      if (hit === 'open_rescue' && env.system && env.system.rescue) { env.system.rescue('settings'); return true; }
      if (hit === 'open_einktune') { env.navigate('app.einktune@full()'); return true; }
      if (hit === 'open_limits') { env.navigate('app.limits@full()'); return true; }
      // Shortcuts to the apps behind the settings (gated in settingsTree).
      if (hit && hit.indexOf('open_app:') === 0) {
        var link = APP_LINKS[parseInt(hit.slice(9), 10)];
        if (link && appLinkAvailable(env, link)) { env.navigate(link.spec); return true; }
        return false;
      }
      if (hit === 'grok_login') {
        AGENTS.handoff(env, { provider: 'shell', action: 'new', command: 'grok login --device-auth' });
        env.navigate('app.terminal@full()');
        return true;
      }
      if (hit === 'gh_login') {
        // The terminal runs it in a fresh tab (provider 'shell' handoff).
        require('_agents').handoff(env, { provider: 'shell', action: 'new', command: GH_LOGIN });
        env.navigate('app.terminal@full()');
        return true;
      }
      if (hit === 'software_update') {
        var u = updaterState(env);
        if (u && u.pending && u.pending.url) {
          intents.openUrl(env, u.pending.url);
        } else if (typeof __bus !== 'undefined') {
          _updateCheckAt = Date.now();
          __bus.emit('updater_check', {});
          // The service saves its state ~2s after the reply; repaint then.
          env.timeout(5000);
        }
        return true;
      }
      if (hit === 'show_welcome') {
        var shared = readSharedSettings(env);
        delete shared.onboarded;
        writeSharedSettings(env, shared);
        env.navigate('app.welcome@full()');
        return true;
      }
      if (hit && hit.indexOf('set:') === 0) {
        var parts = hit.split(':');
        env.state.settings[parts[1]] = parts[2];
        // Mirror to data/settings.json so other widgets (launcher's dev-tile
        // gate) can read it; env.state is private to this widget.
        saveShared(env);
        return true;
      }
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  // Retained tree (uiTreeMode): header and a ui.pager over the packed pages
  // (one kept canvas each); pageListInput(env, {stateKey: 'page'}) drives
  // it. Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? settingsTree(env) : null; },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, settingsTree(env));
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function settingsTree(env) {
  if (env.scratch('galleryDitherOpen')) return galleryDitherTree(env);
  var W = env.w;
  var H = env.h;
  var s = env.state;

  var y = uiHeaderHeight(env) - GAP;

  // Settings items
  var items = [
    { key: 'clockFormat', label: 'Clock format', options: ['12h', '24h'] },
    // refreshRate / fontSize stay in the saved state but have no rows: nothing
    // reads them yet (E-ink tune below is the working refresh control).
    { key: 'devTools', label: 'Developer tools', options: ['off', 'on'] },
  ];
  // Where tapped links/addresses go: Berrry's Browser + Map, or Android's
  // default apps (lib/_intents.js openLink/openPlace). Android only.
  if (hostSupports(env, 'androidJni')) items.push({ key: 'openLinks', label: 'Open links', options: ['berrry', 'android'] });
  // Which agent CLI New starts (app.claude), among the ones installed here.
  var provs = AGENTS.launchable(env);
  if (provs.length > 1) items.push({ key: 'agent', label: 'Agent', options: provs, value: AGENTS.defaultProvider(env),
                                     labels: provs.map(function (p) { return AGENTS.shortLabel(p); }) });

  // Round 4 rows: label on the left, the options as joined keys on the
  // right (drawSegmented), the current one on. Keys keep a natural height.
  function cap1(t) { return t.charAt(0).toUpperCase() + t.slice(1); }
  var keyH = Math.max(48, uiPx(env, 52));
  var rowH = keyH + GAP * 3;
  var linkH = uiTouchSize(env, 56);

  // Each block is {h, sig, draw(ctx, y)}; sig is what it shows (page deps).
  function settingBlock(item) {
    var val = item.value != null ? item.value : s.settings[item.key];
    return { h: rowH, sig: [item.key, val], draw: function (ctx, ry) {
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      ctx.fillText(item.label, PAD, midTextY(ctx, ry, rowH - RULE));

      var labels = [], ids = [], sel = -1, segW = 0;
      for (var j = 0; j < item.options.length; j++) {
        labels.push(item.labels ? item.labels[j] : cap1(item.options[j]));
        ids.push('set:' + item.key + ':' + item.options[j]);
        if (item.options[j] === val) sel = j;
        ctx.setFont(FONT.body, 'bold');
        segW = Math.max(segW, ctx.measureText(labels[j]).width + GAP * 4);
      }
      var totalW = segW * labels.length;
      drawSegmented(ctx, env, labels, W - PAD - totalW, ry + Math.floor((rowH - RULE - keyH) / 2),
                    totalW, keyH, sel, ids);

      ctx.setColor(THEME.ink);
      ctx.fillRect(PAD, ry + rowH - RULE, W - PAD * 2, RULE);
    } };
  }
  function linkBlock(label, id) {
    return { h: linkH, sig: [id, label], draw: function (ctx, ry) { linkRow(ctx, env, label, ry, linkH, id); } };
  }

  var blocks = items.map(settingBlock);
  blocks.push(linkBlock('Gallery dithering', 'open_gallery_dither'));
  if (hostSupports(env, 'androidJni')) blocks.push(linkBlock('Default Home', 'default_home'));
  // Fx key + model live in the iOS keychain; the host's own sheet edits them.
  if (env.agents && env.agents.configure && provs.indexOf('fx') >= 0) blocks.push(linkBlock('Fx setup', 'agent_setup'));
  if (AGENTS.platformOf(env) === 'android' && provs.indexOf('grok') >= 0)
    blocks.push(linkBlock('Sign in to Grok', 'grok_login'));
  // Jobs row: what is running in the background (opens app.jobs).
  blocks.push(linkBlock('Jobs', 'open_jobs'));
  // E-ink Tune flips Android system settings over JNI; nowhere else.
  if (hostSupports(env, 'androidJni')) blocks.push(linkBlock('E-ink tune', 'open_einktune'));
  // gh ships in the Android bootstrap only (not iOS or the Kindle yet).
  if (hostSupports(env, 'androidJni') && hostSupports(env, 'terminal')) blocks.push(linkBlock('GitHub sign-in', 'gh_login'));
  // Wi-Fi, Sound, System, Help: the same apps the launcher tiles open, gated
  // the same way (a host without the capability gets no row).
  for (var li = 0; li < APP_LINKS.length; li++) {
    if (appLinkAvailable(env, APP_LINKS[li])) blocks.push(linkBlock(APP_LINKS[li].label, 'open_app:' + li));
  }

  // About section: one caps label, no rules around it, then the facts.
  var batLvl = batteryLevel(env);  // null until JNI read lands -> shows N/A
  // Report the real panel, not a hardcoded Minimal Phone one — the Kindle is
  // 1236x1648 @300dpi and used to be described as 600x800.
  var scr = env.screen || {};
  var dpi = scr.dpi ? ' @' + scr.dpi + 'dpi' : '';
  var infoRaw = [
    versionLine(env),
    // Panel type, not an assumption: Vibe also runs on fast colour phones,
    // where "e-ink" here was simply a lie.
    'Display: ' + W + ' x ' + H + dpi + (isEinkSlow(env) ? ' e-ink' : ' LCD'),
    'Battery: ' + (batLvl != null ? batLvl + '%' : 'N/A'),
  ];
  // The GPL flavor (iOS BERRRY_LINUXKIT=1) says what it is and where the source is.
  if (env.system && env.system.license) infoRaw.push('License: ' + env.system.license);
  // Wrap each fact to the width: a long dev versionName ran off the screen.
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body);
  var infoLineH = textHeight(mc) + GAP;
  var infoLines = [];
  for (var ii = 0; ii < infoRaw.length; ii++) {
    var wl = wrapText(mc, infoRaw[ii], W - PAD * 2);
    for (var wj = 0; wj < wl.length; wj++) infoLines.push(wl[wj]);
  }
  mc.restore();
  var aboutTop = GAP * 3;
  blocks.push({ h: aboutTop + FONT.label + GAP + infoLines.length * infoLineH + GAP, sig: infoLines, draw: function (ctx, ry) {
    var iy = sectionLabel(ctx, env, 'About', ry + aboutTop);
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body);
    for (var i = 0; i < infoLines.length; i++) ctx.fillText(infoLines[i], PAD, iy + i * infoLineH, W - PAD * 2);
  } });
  // Android only: the release manifest + APK are Android builds.
  if (!env.capabilities) blocks.push(linkBlock(updateLabel(env), 'software_update'));
  blocks.push(linkBlock("What Berrry can't do", 'open_limits'));
  // Hosts with modes + rescue (Android): which one runs, and the way to switch.
  if (env.system && env.system.rescue) {
    blocks.push(linkBlock('Mode: ' + (env.system.devMode === false ? 'Normal' : 'Dev') + ' · Rescue', 'open_rescue'));
  }
  blocks.push(linkBlock('Show welcome again', 'show_welcome'));

  // Pack blocks into pages; reserve the pager only when it is needed.
  function pack(room) {
    var pages = [[]], used = 0;
    for (var b = 0; b < blocks.length; b++) {
      if (used + blocks[b].h > room && pages[pages.length - 1].length) { pages.push([]); used = 0; }
      pages[pages.length - 1].push(blocks[b]);
      used += blocks[b].h;
    }
    return pages;
  }
  var pagerH = uiPagerHeight(env);
  var pages = pack(H - y);
  if (pages.length > 1) pages = pack(H - y - pagerH - GAP);
  var bandH = H - y - (pages.length > 1 ? pagerH : 0);

  return ui.zstack({ key: 'settings' }, [
    ui.header(env, 'Settings'),
    ui.pager(env, { key: 'page', stateKey: 'page', count: pages.length, wrap: false, keys: 'all',
                    x: 0, y: y, w: W, h: bandH,
                    indicator: { x: PAD, y: H - pagerH, w: W - PAD * 2, h: pagerH } }, function (p) {
      var list = pages[p] || [];
      return ui.canvas({
        key: 'page', x: 0, y: y, w: W, h: bandH, origin: 'widget', zones: true,
        deps: [p, list.map(function (bl) { return bl.sig; }), W, H, y, bandH, rowH, linkH, infoLineH],
        draw: function (ctx) {
          ctx.setColor(THEME.bg);
          ctx.fillRect(0, y, W, bandH);
          var by = y;
          for (var i = 0; i < list.length; i++) {
            list[i].draw(ctx, by);
            by += list[i].h;
          }
        }
      });
    })
  ]);
}

function galleryDitherTree(env) {
  var prefs = gallerySettings.read(env);
  var showLevels = prefs.mode.id === 'hatch-floyd';
  var saveError = !!env.scratch('galleryDitherSaveError');
  var top = uiHeaderHeight(env);
  var buttonH = uiTouchSize(env, 56);
  var buttonW = Math.floor((env.w - PAD * 2 - GAP * 2) / 3);
  return ui.zstack({ key: 'galleryDither' }, [
    ui.header(env, 'Gallery dithering'),
    ui.canvas({
      key: 'choices', x: 0, y: top, w: env.w, h: env.h - top, zones: true,
      deps: [prefs.mode.id, prefs.levels, saveError, buttonH, buttonW],
      draw: function(ctx, e) {
        ctx.clear(THEME.bg);
        ctx.setColor(THEME.ink);
        gallerySettings.modes.forEach(function(mode, i) {
          drawButton(ctx, e, mode.label, PAD + (i % 3) * (buttonW + GAP),
                     GAP + Math.floor(i / 3) * (buttonH + GAP), buttonW, buttonH,
                     'dither:' + mode.id, { filled: mode.id === prefs.mode.id, size: FONT.small });
        });
        var y = GAP + Math.ceil(gallerySettings.modes.length / 3) * (buttonH + GAP);
        if (showLevels) {
          y = sectionLabel(ctx, e, 'Gray levels', y + GAP, {});
          gallerySettings.grayLevels.forEach(function(count, i) {
            drawButton(ctx, e, String(count), PAD + i * (buttonW + GAP), y,
                       buttonW, buttonH, 'dither:levels:' + count, { filled: count === prefs.levels });
          });
          y += buttonH + GAP;
        }
        if (saveError) {
          ctx.setFont(FONT.small);
          ctx.setColor(THEME.ink);
          ctx.fillText("Couldn't save Gallery settings", PAD, y);
        }
      }
    })
  ]);
}

// The build the user is running, from the host (env.system.version: APK
// versionName/versionCode, the iOS bundle version, the Kindle runner's git
// describe). Release builds carry the commit count as `code`; dev builds
// (code 1 or none) show only their name.
// GitHub sign-in: gh's device flow (a code to enter at github.com/login/device),
// git over HTTPS through gh, then the GitHub name and email (the noreply
// address when the email is private) replace the default Berrry OS identity.
var GH_LOGIN = "gh auth login -h github.com -p https -w && gh auth setup-git" +
  " && git config --global user.name \"$(gh api user --jq '.name // .login')\"" +
  " && git config --global user.email \"$(gh api user --jq '.email // \"\\(.id)+\\(.login)@users.noreply.github.com\"')\"" +
  " && echo \"Signed in: $(git config --global user.name) <$(git config --global user.email)>\"";

// Rows that open another app. `requires` matches the launcher tile's (a
// capability must be advertised; absent capabilities = Android has it);
// `devTree` = the app lives under dev/, which only resolves in Dev mode.
var APP_LINKS = [
  { spec: 'app.wifi@full()', label: 'Wi-Fi & connectivity', requires: ['networkStatus'] },
  { spec: 'app.sound@full()', label: 'Sound', requires: ['volumeStatus'] },
  { spec: 'app.shareberry@full()', label: 'Share Berrry' },
  { spec: 'app.sysinfo@full()', label: 'System info' },
  { spec: 'app.manual@full()', label: 'Help', devTree: true },
];
function appLinkAvailable(env, link) {
  if (link.devTree && !devMode(env)) return false;
  var caps = env.capabilities;
  if (!caps || !link.requires) return true;
  for (var i = 0; i < link.requires.length; i++) if (!caps[link.requires[i]]) return false;
  return true;
}

var PLATFORM_NAMES = { android: 'Android', ios: 'iOS', kindle: 'Kindle' };
function versionLine(env) {
  var sys = env.system || {};
  var v = sys.version || {};
  var where = PLATFORM_NAMES[sys.platform] || sys.platform || '';
  var text = 'Berrry';
  if (v.name) text += ' ' + v.name;
  if (v.code > 1) text += ' · build ' + v.code;
  else if (!v.name) text += ' (dev build)';
  return where ? text + ' · ' + where : text;
}
