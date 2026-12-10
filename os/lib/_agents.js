// Agent provider descriptors: where Claude Code and Codex keep their sessions,
// per platform. The app used to hardcode Android paths, so on the Kindle -- where
// both CLIs run inside the Alpine chroot -- every session list came back empty.
//
// Kindle paths are as seen from OUTSIDE the chroot: the runner is a native
// Kindle process, so it reads through the chroot's mountpoint.

var ALPINE_MNT = '/var/tmp/berrry-alpine-root';
var ALPINE_HOME = ALPINE_MNT + '/root';

var PROVIDERS = {
  ios: { claude: { sessionsDir: null, cwd: null }, codex: { sessionsDir: null, cwd: null }, fx: { sessionsDir: null, cwd: null } },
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
  }
};

function platformOf(env) {
  var p = env && env.system && env.system.platform;
  return p === 'ios' || p === 'kindle' || p === 'baremetal' ? p : 'android';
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

function descriptor(env, provider) {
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

var LABELS = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', fx: 'Fx' };
// Short names for tight rows (the Settings segmented key, the New button).
var SHORT = { antigravity: 'Agy' };

// Providers a New session can start with on this host. Optional CLIs
// (installed by hand) show only when their launcher exists.
function launchable(env) {
  var all = PROVIDERS[platformOf(env)] || {}, out = [];
  for (var k in all) {
    var b = all[k].bin;
    if (k === 'claude' && platformOf(env) === 'ios') b = iosClaudeBin(env) || '/nonexistent';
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
  antigravity: [/run this command\?/i, /\ballow\b.*\?/i, /\bapprove\b/i]
};
// A tab not opened through the Agent app (`claude` typed at the prompt) is an
// agent tab when its screen carries one of these.
var SCREEN_HINTS = {
  claude: [/\? for shortcuts/i, /Claude Code/],
  codex: [/OpenAI Codex/, />_ .*codex/i],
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
  sessionsDir: sessionsDir,
  agentCwd: agentCwd,
  bindTab: bindTab,
  antigravitySessions: antigravitySessions,
  tabSessions: tabSessions,
  forgetTab: forgetTab
};
