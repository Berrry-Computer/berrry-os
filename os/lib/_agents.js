// Agent provider descriptors: where Claude Code and Codex keep their sessions,
// per platform. The app used to hardcode Android paths, so on the Kindle -- where
// both CLIs run inside the Alpine chroot -- every session list came back empty.
//
// Kindle paths are as seen from OUTSIDE the chroot: the runner is a native
// Kindle process, so it reads through the chroot's mountpoint.

var ALPINE_MNT = '/var/tmp/berrry-alpine-root';
var ALPINE_HOME = ALPINE_MNT + '/root';

var PROVIDERS = {
  ios: { claude: { sessionsDir: null, cwd: null }, codex: { sessionsDir: null, cwd: null }, fx: { sessionsDir: null, cwd: null }, grok: { sessionsDir: null, cwd: null } },
  android: {
    claude: {
      sessionsDir: '/sdcard/berry-os/.claude/projects/-storage-emulated-0-berry-os',
      cwd: '/storage/emulated/0/berry-os'
    },
    codex: {
      sessionsDir: '/data/data/com.vibe.os/files/home/.codex/sessions',
      cwd: '/storage/emulated/0/berry-os'
    },
    // Antigravity CLI (`agy`), native android_arm64 build,
    // installed by scripts/install-agy.sh (official install.sh --dir $PREFIX/bin). 64-bit only and closed
    // source (no armv7/i386/iOS build, no modifying it): Android only, on
    // purpose; no other platform gets an antigravity entry.
    antigravity: {
      sessionsDir: '/sdcard/berry-os/.gemini/antigravity-cli/conversations',
      cwd: '/storage/emulated/0/berry-os',
      bin: '/data/data/com.vibe.os/files/usr/bin/agy'
    },
    grok: {
      sessionsDir: '/data/data/com.vibe.os/files/home/.grok/sessions',
      cwd: '/storage/emulated/0/berry-os',
      bin: '/data/data/com.vibe.os/files/usr/bin/grok'
    },
    // Vercel Fx, cross-built and installed by scripts/install-fx.sh; its
    // wrapper sets HOME to the ext4 home, so sessions live there.
    fx: {
      sessionsDir: '/data/data/com.vibe.os/files/home/.fx/sessions',
      cwd: '/storage/emulated/0/berry-os',
      bin: '/data/data/com.vibe.os/files/usr/bin/fx'
    }
  },
  // Bare metal (hosts/baremetal): only Claude, run by the terminal's line
  // shell with cwd = HOME = /vibe/data/claude-home (claude_term.zig).
  baremetal: {
    claude: {
      sessionsDir: '/vibe/data/claude-home/.claude/projects/-vibe-data-claude-home',
      cwd: null
    }
  },
  // All three run inside the Alpine chroot, which the KUAL launcher
  // (hosts/kindle/berrry-os-kual.sh) mounts before the runner starts, so the
  // binaries and session dirs are readable from the first frame.
  kindle: {
    claude: {
      sessionsDir: ALPINE_HOME + '/.claude/projects/-workspace',
      cwd: '/workspace',
      bin: ALPINE_MNT + '/usr/local/bin/claude'
    },
    codex: {
      sessionsDir: ALPINE_HOME + '/.codex/sessions',
      cwd: '/workspace',
      bin: ALPINE_MNT + '/usr/local/bin/codex'
    },
    // docs/kindle-fx.md: /usr/local/bin/fx, profile in /root/.fx.
    fx: {
      sessionsDir: ALPINE_HOME + '/.fx/sessions',
      cwd: '/workspace',
      bin: ALPINE_MNT + '/usr/local/bin/fx'
    }
  },
  // The Mac (docs/mac-berrry-os.md section 6): the user's own claude/codex,
  // their real ~/.claude and CODEX_HOME, the window's project as cwd. Paths
  // come from the host (macDescriptor), not from this table.
  mac: { claude: {}, codex: {}, grok: {} }
};

function platformOf(env) {
  var p = env && env.system && env.system.platform;
  return p === 'ios' || p === 'kindle' || p === 'baremetal' || p === 'mac' ? p : 'android';
}

// ---- the Mac host (hosts/mac/MacAgents.m) ----------------------------------
// env.agentHost.info() -> {home, shell, probed, probing, bins: {claude, codex},
// env: {CODEX_HOME, CLAUDE_CONFIG_DIR}, login: {claude: 'in'|'out'|'checking'|
// 'unknown'}, project, projectName}. Read at most once a second.
var _mac = null, _macAt = 0;
function macInfo(env) {
  if (!env || !env.agentHost || !env.agentHost.info) return null;
  var now = Date.now();
  if (!_mac || now - _macAt > 1000) { _mac = env.agentHost.info() || null; _macAt = now; }
  return _mac;
}
function macRefresh() { _mac = null; }

// Claude Code's project dir name: the cwd, every non-alphanumeric as '-'.
function projectSlug(path) { return String(path).replace(/[^A-Za-z0-9]/g, '-'); }

function codexHome(env) {
  var i = macInfo(env);
  if (!i) return null;
  return (i.env && i.env.CODEX_HOME) || (i.home + '/.codex');
}

function macDescriptor(env, provider) {
  var i = macInfo(env);
  if (!i || !PROVIDERS.mac[provider]) return null;
  var bin = (i.bins && i.bins[provider]) || null, project = i.project || null;
  if (provider === 'claude') {
    var base = (i.env && i.env.CLAUDE_CONFIG_DIR) || (i.home + '/.claude');
    return { sessionsDir: project ? base + '/projects/' + projectSlug(project) : null, cwd: project, bin: bin };
  }
  if (provider === 'grok') return { sessionsDir: ((i.env && i.env.GROK_HOME) || i.home + '/.grok') + '/sessions', cwd: project, bin: bin };
  return { sessionsDir: codexHome(env) + '/sessions', codexHome: codexHome(env), cwd: project, bin: bin };
}

// descriptor(env, 'claude') -> { sessionsDir, cwd }
// On iOS both live under the HOME commands get (env.system.homeDirectory):
// Codex's CODEX_HOME defaults to $HOME/.codex (hosts/ios/CommandCodex.m).
var IOS_SESSIONS = { codex: '/.codex/sessions', fx: '/.fx/sessions' };

// The real HOME (`<container>/Library/Application Support/home`), or null.
function iosHome(env) {
  var home = env && env.system && env.system.homeDirectory;
  return typeof home === 'string' && home[0] === '/' ? home.replace(/\/+$/, '') : null;
}

// Claude Code on iOS keeps a project's sessions in
// ~/.claude/projects/<cwd, every non-alphanumeric as '-'>, and cwds are the
// virtual names (hosts/ios/CommandClaude.m). The terminal, and so a Claude it
// starts, opens in /Documents/berry-os once that is a git checkout, else in
// HOME (/home/berrry): list the project of that directory.
var IOS_SUFFIX = '/Library/Application Support/home';
function iosContainer(home) {
  return home && home.slice(-IOS_SUFFIX.length) === IOS_SUFFIX ? home.slice(0, -IOS_SUFFIX.length) : null;
}

function iosClaudeDir(env) {
  var home = iosHome(env);
  if (!home) return null;
  var box = iosContainer(home);
  var repo = box && env.fs && env.fs.stat && env.fs.stat(box + '/Documents/berry-os/.git');
  return home + '/.claude/projects/' + (repo ? '-Documents-berry-os' : '-home-berrry');
}

// Where the iOS Claude bundle is installed (CommandClaude.m: Documents/claude/cli.js).
function iosClaudeBin(env) {
  var box = iosContainer(iosHome(env));
  return box ? box + '/Documents/claude/cli.js' : null;
}

// Grok Build on iOS runs in the GPL flavor's Linux guest (CommandLinux.m:
// `grok` = /usr/local/bin/grok, HOME=/root, cwd /root). The guest root is plain
// files under Documents/linux/alpine/data, so its sessions are readable here.
function iosGrok(env) {
  var box = iosContainer(iosHome(env));
  if (!box || !(env.capabilities && env.capabilities.linuxGuest)) return null;
  var guest = box + '/Documents/linux/alpine/data';
  return { sessionsDir: guest + '/root/.grok/sessions', cwd: '/root', bin: 'grok',
           probe: guest + '/usr/local/bin/grok' };
}

function descriptor(env, provider) {
  if (platformOf(env) === 'mac') return macDescriptor(env, provider);
  if (platformOf(env) === 'ios' && provider === 'grok') return iosGrok(env);
  if (platformOf(env) === 'ios' && provider === 'claude') return { sessionsDir: iosClaudeDir(env), cwd: null };
  if (platformOf(env) === 'ios' && IOS_SESSIONS[provider]) {
    var home = iosHome(env);
    return { sessionsDir: home ? home + IOS_SESSIONS[provider] : null, cwd: null };
  }
  var normal = platformOf(env) === 'android' && normalHome();
  if (normal) return normalDescriptor(normal, provider);
  return PROVIDERS[platformOf(env)][provider] || null;
}

// Android Normal mode (docs/security-modes.md): $HOME and the checkout are the
// app-private copy, published by the host as __berrryHome. Claude names its
// project dir after the cwd the shell reports: /data/data is /data/user/0.
function normalHome() {
  var h = typeof __berrryHome === 'string' ? __berrryHome : null;
  return h && h !== '/sdcard/berry-os' && h.indexOf('/storage/') !== 0 ? h : null;
}

function normalDescriptor(home, provider) {
  var cwd = home.replace(/^\/data\/data\//, '/data/user/0/');
  if (provider === 'claude') return { sessionsDir: home + '/.claude/projects/' + cwd.replace(/[^A-Za-z0-9]/g, '-'), cwd: cwd };
  if (provider === 'codex') return { sessionsDir: PROVIDERS.android.codex.sessionsDir, cwd: cwd };
  if (provider === 'grok') return { sessionsDir: PROVIDERS.android.grok.sessionsDir, cwd: cwd, bin: PROVIDERS.android.grok.bin };
  // agy keeps its conversations under $HOME, which Normal mode moves.
  if (provider === 'antigravity') return { sessionsDir: home + '/.gemini/antigravity-cli/conversations', cwd: cwd, bin: PROVIDERS.android.antigravity.bin };
  return PROVIDERS.android[provider] || null;
}

function sessionsDir(env, provider) {
  var d = descriptor(env, provider);
  return d ? d.sessionsDir : null;
}

function agentCwd(env, provider) {
  var d = descriptor(env, provider);
  return d ? d.cwd : null;
}

var LABELS = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok Build', fx: 'Fx' };
// Short names for tight rows (the Settings segmented key, the New button).
var SHORT = { antigravity: 'Agy', grok: 'Grok' };

// Providers a New session can start with on this host. Optional CLIs
// (installed by hand) show only when their launcher exists.
function launchable(env) {
  var all = PROVIDERS[platformOf(env)] || {}, out = [];
  if (platformOf(env) === 'mac') {
    var mi = macInfo(env);
    for (var mk in all) if (mi && mi.bins && mi.bins[mk]) out.push(mk);
    return out;
  }
  for (var k in all) {
    var b = all[k].bin;
    if (k === 'claude' && platformOf(env) === 'ios') b = iosClaudeBin(env) || '/nonexistent';
    if (k === 'grok' && platformOf(env) === 'ios') b = (iosGrok(env) || {}).probe || '/nonexistent';
    if (b && !(env.fileExists && env.fileExists(b))) continue;
    out.push(k);
  }
  return out;
}

// Agent hand-off to app.terminal: {provider, action, sessionId, prompt, cwd,
// command, ts}. It travels in memory (env.cacheShared), never through a file
// another app could write: the in-app producers (claude, launcher, shakeedit,
// settings, _askagent) and the control protocol's terminal.handoff
// (services/claude_bridge) both call handoff(); the terminal takes it.
var HANDOFF_KEY = '_agentHandoff';

function handoff(env, h) {
  var out = {};
  for (var k in h) if (Object.prototype.hasOwnProperty.call(h, k)) out[k] = h[k];
  // Grok accepts a client UUID. Assign it here for every producer, including BCP.
  if (out.provider === 'grok' && out.action === 'new' && !out.sessionId) {
    out.sessionId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }
  if (!out.ts) out.ts = Date.now();
  env.cacheShared(HANDOFF_KEY, out);
  return out;
}

function takeHandoff(env) {
  var h = env.cacheShared ? env.cacheShared(HANDOFF_KEY) : null;
  if (h) env.cacheShared(HANDOFF_KEY, null);
  return h && typeof h === 'object' ? h : null;
}

function clearHandoff(env) {
  if (env.cacheShared) env.cacheShared(HANDOFF_KEY, null);
}

// ---- terminal tabs <-> agent sessions --------------------------------------
// app.terminal keeps cacheShared('sessionTabs') = {"<provider>:<sessionId>":
// tab}. tabSessions(env, tab) -> the [{provider, sessionId}] bound to a tab;
// forgetTab(env, tab) drops them when the tab closes (the terminal's Close
// tab and the control protocol's terminal.close, services/claude_bridge).
function tabSessions(env, tab) {
  var st = env.cacheShared ? env.cacheShared('sessionTabs') : null;
  var out = [];
  if (!st) return out;
  for (var k in st) {
    if (st[k] !== tab) continue;
    var i = k.indexOf(':');
    out.push(i < 0 ? { provider: k, sessionId: '' } : { provider: k.slice(0, i), sessionId: k.slice(i + 1) });
  }
  return out;
}

function forgetTab(env, tab) {
  var st = env.cacheShared ? env.cacheShared('sessionTabs') : null;
  if (!st) return;
  for (var k in st) if (st[k] === tab) delete st[k];
  env.cacheShared('sessionTabs', st);
}

// A slot represents one agent session; replace both sides when binding.
function bindTab(env, tab, provider, sessionId) {
  forgetTab(env, tab);
  var st = env.cacheShared('sessionTabs') || {};
  st[provider + ':' + sessionId] = tab;
  env.cacheShared('sessionTabs', st);
}

// Grok groups sessions by URL-encoded cwd. Long paths use a .cwd sidecar.
function grokSessions(env) {
  var d = descriptor(env, 'grok'), out = [];
  if (!d || !d.cwd || launchable(env).indexOf('grok') < 0) return out;
  // The CLI can still be signing in or waiting for the first message.
  // Include those tabs even before there's a readable summary on disk.
  var tabs = env.cacheShared && env.cacheShared('sessionTabs') || {};
  var pending = Object.create(null);
  Object.keys(tabs).forEach(function(key) {
    var tab = tabs[key];
    if (/^grok:[a-f0-9-]{36}$/i.test(key) && typeof tab === 'number' &&
        env.termAlive && env.termAlive(tab)) pending[key.slice(5)] = tab;
  });
  var groups = env.fs.readDirStat(d.sessionsDir) || [];
  groups.forEach(function(g) {
    if (!g.isDir) return;
    var dir = d.sessionsDir + '/' + g.name;
    try {
      if (decodeURIComponent(g.name) !== d.cwd &&
          (env.fs.readHead(dir + '/.cwd', 4096) || '').trim() !== d.cwd) return;
    } catch (_) { return; }
    (env.fs.readDirStat(dir) || []).forEach(function(e) {
      if (!e.isDir || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(e.name)) return;
      try {
        var m = JSON.parse(env.fs.readHead(dir + '/' + e.name + '/summary.json', 65536));
        if (m.hidden || (m.hidden == null && /^subagent/.test(m.session_kind))) return;
        var title = m.generated_title || m.session_summary || m.last_turn_summary;
        if (!title && m.num_messages === 0 && !m.parent_session_id) return;
        delete pending[e.name];
        out.push({provider: 'grok', id: e.name, title: String(title || 'Grok ' + e.name.slice(0, 8)),
          mtime: Date.parse(m.updated_at) || e.mtime || 0});
      } catch (_) {} // A summary can be incomplete during a write.
    });
  });
  Object.keys(pending).forEach(function(id) {
    out.push({provider:'grok', id:id, title:'Grok · Terminal ' + (pending[id] + 1), mtime:Date.now()});
  });
  return out;
}

// The Grok TUI hides its device link behind a mouse button. Only offer
// the fixed xAI endpoint for a complete approval screen in a Grok tab.
function grokLoginUrl(env, tab, screen) {
  if (!screen || screen.scrolled || !screen.lines || (platformOf(env) !== 'android' && platformOf(env) !== 'ios')) return null;
  var lines = screen.lines;
  for (var i = 0; i < lines.length; i++) {
    if (!/^\s*[A-Z0-9]{4}-[A-Z0-9]{4}\s*$/.test(lines[i])) continue;
    var text = lines.join(' ').replace(/\s+/g, ' ');
    if (text.indexOf('Approve in your browser to finish signing in.') < 0 ||
        text.indexOf('Click to copy sign-in URL') < 0 ||
        !tabSessions(env, tab).some(function(t) { return t.provider === 'grok'; })) return null;
    return 'https://accounts.x.ai/oauth2/device?user_code=' + lines[i].trim();
  }
  return null;
}

function grokArgs(h) {
  var args = [];
  if (h.sessionId) args.push(h.action === 'new' ? '--session-id' : '--resume', h.sessionId);
  if (h.prompt) args.push('--', h.prompt);
  return args;
}

// agy stores one SQLite file per conversation. History supplies readable titles.
function antigravitySessions(env) {
  var root = sessionsDir(env, 'antigravity');
  if (!root || !env.fs || !env.fs.readDirStat) return [];
  var titles = {}, out = [];
  var history = env.fs.readTail ? env.fs.readTail(root + '/../history.jsonl', 262144) : null;
  (history || '').split('\n').forEach(function(line) {
    try {
      var h = JSON.parse(line);
      if (h.conversationId && typeof h.display === 'string' && !titles[h.conversationId])
        titles[h.conversationId] = h.display.split('\n')[0].slice(0, 80);
    } catch (_) {}
  });
  (env.fs.readDirStat(root) || []).forEach(function(e) {
    var m = /^([0-9a-f-]{36})\.db$/.exec(e.name);
    if (!e.isDir && m) out.push({provider: 'antigravity', id: m[1],
      title: titles[m[1]] || 'Antigravity ' + m[1].slice(0, 8), mtime: e.mtime || 0});
  });
  return out;
}

// ---- "waiting for you" detection (issue #3; lib/_termbell.js) --------------
//
// Preferred: the CLI rings the terminal itself. A plain BEL or an OSC 9
// (`ESC ] 9 ; text BEL`) / OSC 777 (`ESC ] 777 ; notify ; title ; body BEL`)
// desktop notification reaches service.term_bell as a bell, the OSC text
// shown on the tab marker (engine/terminal.c, env.termConsumeNotify):
//   Claude Code   `claude config set --global preferredNotifChannel terminal_bell`
//                 (BEL when it needs approval or finishes a turn)
//   Codex         `[tui] notifications = true` in $CODEX_HOME/config.toml
//                 (OSC 9 from the TUI); or `notify = [...]` there, a program
//                 run with a JSON argument that can printf an OSC 9 to the tty
//   Antigravity   TBD: no documented bell / notification setting found yet
//
// Fallback for a CLI that rings nothing: an agent tab that printed output, then
// sat still for IDLE_PROMPT_MS with one of these on its bottom lines, counts as
// one bell per prompt. Patterns are matched against the last PROMPT_LINES
// non-blank screen lines, case-insensitive.
var IDLE_PROMPT_MS = 3000;
var PROMPT_LINES = 12;
var PROMPT_COMMON = [/do you want to proceed\?/i, /\(y\/n\)/i, /\[y\/n\]/i, /\byes\/no\b/i];
var PROMPTS = {
  claude: [/do you want to (proceed|make this edit|create|allow|run)/i, /\bwould you like to\b/i],
  codex: [/would you like to (run|make|apply)/i, /allow command\?/i, /\bapprove\b/i],
  grok: [/\ballow\b.*\?/i, /\bapprove\b.*\?/i],
  antigravity: [/run this command\?/i, /\ballow\b.*\?/i, /\bapprove\b/i]
};
// A tab not opened through the Agent app (`claude` typed at the prompt) is an
// agent tab when its screen carries one of these.
var SCREEN_HINTS = {
  claude: [/\? for shortcuts/i, /Claude Code/],
  codex: [/OpenAI Codex/, />_ .*codex/i],
  // The TUI header "Grok Build  1.0.116" (version right after the name); prose
  // such as a README mentioning Grok Build does not count.
  grok: [/Grok Build {1,3}(?:- )?v?\d+\.\d+\.\d+\b/],
  antigravity: [/Antigravity/]
};

function screenProvider(text) {
  for (var p in SCREEN_HINTS) {
    var h = SCREEN_HINTS[p];
    for (var i = 0; i < h.length; i++) if (h[i].test(text)) return p;
  }
  return null;
}

// The prompt line on the bottom of `lines` (screen rows), or null.
function promptLine(provider, lines) {
  var pats = (PROMPTS[provider] || []).concat(PROMPT_COMMON);
  var seen = 0;
  for (var i = lines.length - 1; i >= 0 && seen < PROMPT_LINES; i--) {
    var line = String(lines[i] || '').replace(/^\s+|\s+$/g, '');
    if (!line) continue;
    seen++;
    for (var k = 0; k < pats.length; k++) if (pats[k].test(line)) return line;
  }
  return null;
}

function hostDefault(env) { return platformOf(env) === 'ios' ? 'codex' : 'claude'; }

// The agent a New session starts with: Settings > Agent (data/settings.json
// `agent`) while that CLI is installed here, else the host default.
function defaultProvider(env) {
  var p = typeof readSharedSettings === 'function' ? readSharedSettings(env).agent : null;
  if (p && launchable(env).indexOf(p) >= 0) return p;
  return hostDefault(env);
}

// ---- running an agent on a host with a real login shell (the Mac) ----------
// The terminal runs argv through env.termExecute: a fresh login shell with
// the person's rc applied, no typing race, a normal shell when it exits.

// What the agent is told about berrry boxes (docs/inline-widgets.md): a
// random project has no berrry widget skill, so it goes on the command line
// (Claude --append-system-prompt, Codex -c developer_instructions). Settings:
// data/settings.json "inlineWidgets": false turns it off. Writes no file.
var BOX_PROMPT = [
  'You are running inside Berrry Agent, a terminal that turns "berrry boxes" in your replies into live widgets the user can tap.',
  'To ask the user to choose or type something, print a box in your reply as plain text (not in a code fence), with a blank line between every row and every row the same width:',
  '+- berrry ------------+',
  '| @ app.ask@full      |',
  '| ? q=Deploy now?     |',
  '| ? a=Yes             |',
  '| ? b=No              |',
  '+---------------------+',
  'app.ask@full params: q (the question), a..f (up to 6 choices), multi=1 (several answers), free=0 (no free-text field), placeholder.',
  'app.pick@full shows rendered options one per page: q, o1..o8 (widget specs), l1..l8 (labels).',
  'Keep rows under 30 columns; a row with no @/? tag continues the previous value.',
  'The answer arrives as the user\'s next message. Only app.ask@full, app.pick@full and app.citypick@full exist here; use a box only when a choice really helps.'
].join('\n');

function inlineWidgetsOn(env) {
  var st = typeof readSharedSettings === 'function' ? readSharedSettings(env) : {};
  return !st || st.inlineWidgets !== false;
}

// argv for a claude/codex hand-off, or null when the host cannot run one.
function agentArgv(env, h) {
  var p = h.provider || 'claude', d = descriptor(env, p);
  if (p === 'grok' && d && d.bin) return [d.bin].concat(grokArgs(h));
  if (p !== 'claude' && p !== 'codex') return null;
  var a = [(d && d.bin) || p], id = h.sessionId || '', resume = h.action !== 'new' && id;
  var boxes = inlineWidgetsOn(env);
  if (p === 'claude') {
    a.push(resume ? '--resume' : '--session-id', id);
    if (boxes) a.push('--append-system-prompt', BOX_PROMPT);
  } else {
    // A TOML basic string: JSON's escapes are TOML's.
    if (boxes) a.push('-c', 'developer_instructions=' + JSON.stringify(BOX_PROMPT));
    if (resume) a.push('resume', id);
  }
  if (h.prompt) a.push(h.prompt);
  return a;
}

// Getting a missing CLI (the user installs it; the app never runs these).
var INSTALL = {
  grok: { name: 'Grok Build', cmd: 'curl -fsSL https://x.ai/cli/install.sh | bash',
          url: 'https://x.ai/cli', login: '' },
  claude: { name: 'Claude Code', cmd: 'curl -fsSL https://claude.ai/install.sh | bash',
            url: 'https://docs.claude.com/en/docs/claude-code/setup', login: 'auth login' },
  codex: { name: 'Codex', cmd: 'npm install -g @openai/codex',
           url: 'https://github.com/openai/codex', login: 'login' }
};

// 'in' | 'out' | 'checking' | 'unknown' | null (not installed / not the Mac).
function loginState(env, provider) {
  var i = macInfo(env);
  return i && i.login ? i.login[provider] || null : null;
}

module.exports = {
  handoff: handoff,
  takeHandoff: takeHandoff,
  clearHandoff: clearHandoff,
  IDLE_PROMPT_MS: IDLE_PROMPT_MS,
  screenProvider: screenProvider,
  promptLine: promptLine,
  platformOf: platformOf,
  defaultProvider: defaultProvider,
  hostDefault: hostDefault,
  launchable: launchable,
  label: function(p) { return LABELS[p] || p; },
  shortLabel: function(p) { return SHORT[p] || LABELS[p] || p; },
  descriptor: descriptor,
  macInfo: macInfo,
  macRefresh: macRefresh,
  codexHome: codexHome,
  projectSlug: projectSlug,
  agentArgv: agentArgv,
  loginState: loginState,
  INSTALL: INSTALL,
  BOX_PROMPT: BOX_PROMPT,
  sessionsDir: sessionsDir,
  agentCwd: agentCwd,
  bindTab: bindTab,
  grokSessions: grokSessions,
  grokArgs: grokArgs,
  grokLoginUrl: grokLoginUrl,
  antigravitySessions: antigravitySessions,
  tabSessions: tabSessions,
  forgetTab: forgetTab
};
