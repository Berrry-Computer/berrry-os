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

module.exports = {
  platformOf: platformOf,
  defaultProvider: function(env) { return platformOf(env) === 'ios' ? 'codex' : 'claude'; },
  descriptor: descriptor,
  sessionsDir: sessionsDir,
  agentCwd: agentCwd
};
