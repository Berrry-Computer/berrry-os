// Agent provider descriptors: where Claude Code and Codex keep their sessions,
// per platform. The app used to hardcode Android paths, so on the Kindle -- where
// both CLIs run inside the Alpine chroot -- every session list came back empty.
//
// Kindle paths are as seen from OUTSIDE the chroot: the runner is a native
// Kindle process, so it reads through the chroot's mountpoint.

var ALPINE_MNT = '/var/tmp/berrry-alpine-root';
var ALPINE_HOME = ALPINE_MNT + '/root';

var PROVIDERS = {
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
  return p === 'kindle' ? 'kindle' : 'android';
}

// descriptor(env, 'claude') -> { sessionsDir, cwd }
function descriptor(env, provider) {
  return PROVIDERS[platformOf(env)][provider] || PROVIDERS.android[provider];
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
  descriptor: descriptor,
  sessionsDir: sessionsDir,
  agentCwd: agentCwd
};
