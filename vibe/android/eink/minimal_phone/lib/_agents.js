// Agent provider descriptors: where Claude Code and Codex keep their sessions,
// per platform. The app used to hardcode Android paths, so on the Kindle -- where
// both CLIs run inside the Alpine chroot -- every session list came back empty.
//
// Kindle paths are as seen from OUTSIDE the chroot: the runner is a native
// Kindle process, so it reads through the chroot's mountpoint.

var ALPINE_MNT = '/var/tmp/berrry-alpine-root';
var ALPINE_HOME = ALPINE_MNT + '/root';

var PROVIDERS = {
  ios: { codex: { sessionsDir: null, cwd: null }, fx: { sessionsDir: null, cwd: null } },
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
    // installed with `install.sh --dir $PREFIX/bin`.
    antigravity: {
      sessionsDir: '/sdcard/berry-os/.gemini/antigravity-cli/conversations',
      cwd: '/storage/emulated/0/berry-os',
      bin: '/data/data/com.vibe.os/files/usr/bin/agy'
    }
  },
  kindle: {
    claude: {
      sessionsDir: ALPINE_HOME + '/.claude/projects/-workspace',
      cwd: '/workspace'
    },
    codex: {
      sessionsDir: ALPINE_HOME + '/.codex/sessions',
      cwd: '/workspace'
    }
  }
};

function platformOf(env) {
  var p = env && env.system && env.system.platform;
  return p === 'ios' ? 'ios' : (p === 'kindle' ? 'kindle' : 'android');
}

// descriptor(env, 'claude') -> { sessionsDir, cwd }
// On iOS both live under the HOME commands get (env.system.homeDirectory):
// Codex's CODEX_HOME defaults to $HOME/.codex (app/ios/CommandCodex.m).
var IOS_SESSIONS = { codex: '/.codex/sessions', fx: '/.fx/sessions' };

function descriptor(env, provider) {
  if (platformOf(env) === 'ios' && IOS_SESSIONS[provider]) {
    var home = env && env.system && env.system.homeDirectory;
    return { sessionsDir: typeof home === 'string' && home[0] === '/' ? home.replace(/\/+$/, '') + IOS_SESSIONS[provider] : null, cwd: null };
  }
  return PROVIDERS[platformOf(env)][provider] || null;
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

// Providers a New session can start with on this host. Optional CLIs
// (installed by hand) show only when their launcher exists.
function launchable(env) {
  var all = PROVIDERS[platformOf(env)] || {}, out = [];
  for (var k in all) {
    var b = all[k].bin;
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

module.exports = {
  handoff: handoff,
  takeHandoff: takeHandoff,
  clearHandoff: clearHandoff,
  platformOf: platformOf,
  defaultProvider: function(env) { return platformOf(env) === 'ios' ? 'codex' : 'claude'; },
  launchable: launchable,
  label: function(p) { return LABELS[p] || p; },
  descriptor: descriptor,
  sessionsDir: sessionsDir,
  agentCwd: agentCwd
};
