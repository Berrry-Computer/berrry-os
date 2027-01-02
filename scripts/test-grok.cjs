// Run with node scripts/test-grok.cjs. No CLI or account required.
const assert = require('node:assert/strict');
const agents = require('../os/lib/_agents.js');
const cache = {};
const env = {
  system: { platform: 'android' },
  cacheShared(key, value) {
    if (arguments.length === 2) cache[key] = value;
    return cache[key];
  },
  fileExists: () => false
};
assert(!agents.launchable(env).includes('grok'));
env.fileExists = path => path.endsWith('/bin/grok');
assert(agents.launchable(env).includes('grok'));
global.readSharedSettings = () => ({agent: 'grok'});
assert.equal(agents.defaultProvider(env), 'grok');
const h = agents.handoff(env, {provider: 'grok', action: 'new', prompt: "-it's a test"});
assert.match(h.sessionId, /^[a-f0-9-]{36}$/);
assert.deepEqual(agents.grokArgs(agents.takeHandoff(env)), ['--session-id', h.sessionId, '--', h.prompt]);
agents.bindTab(env, 1, 'grok', h.sessionId);
agents.bindTab(env, 2, 'claude', h.sessionId);
assert.equal(cache.sessionTabs['grok:' + h.sessionId], 1);
global.__berrryHome = '/data/data/com.vibe.os/files/project';
assert.equal(agents.agentCwd(env, 'grok'), '/data/user/0/com.vibe.os/files/project');
env.system.platform = 'ios';
assert(!agents.launchable(env).includes('grok'));
env.system.platform = 'mac';
env.agentHost = { info: () => ({ project: '/my project', bins: {grok: '/bin/grok'}, env: {GROK_HOME: '/custom'} }) };
const root = '/custom/sessions';
const group = encodeURIComponent('/my project');
const entry = name => ({name, isDir: true});
env.fs = {
  readDirStat(path) {
    if (path === root) return [entry(group), entry('other')];
    assert.equal(path, root + '/' + group);
    return [entry(h.sessionId), entry('00000000-0000-4000-8000-000000000000')];
  },
  readHead(path) {
    if (path.endsWith('.cwd')) return null;
    if (!path.includes(h.sessionId)) return '{';
    return JSON.stringify({generated_title: 'Test', updated_at: '2026-01-01T00:00:00Z'});
  }
};
// No `agent` setting on the Mac keeps the host default, grok installed or not.
global.readSharedSettings = () => ({});
assert.equal(agents.defaultProvider(env), 'claude');
global.readSharedSettings = () => ({agent: 'grok'});
assert.deepEqual(agents.grokSessions(env), [{provider:'grok', id:h.sessionId, title:'Test', mtime:Date.UTC(2026,0,1)}]);
assert.deepEqual(agents.agentArgv(env, {...h, action:'resume'}), ['/bin/grok', '--resume', h.sessionId, '--', h.prompt]);

env.system.platform = 'android';
const approval = {lines: ['Approve in your browser to finish', ' signing in.',
  '   3ABC-2XYZ ', 'Click to copy sign-in URL', 'Show full URL']};
assert.equal(agents.grokLoginUrl(env, 1, approval), 'https://accounts.x.ai/oauth2/device?user_code=3ABC-2XYZ');
assert.equal(agents.grokLoginUrl(env, 2, approval), null);
assert.equal(agents.grokLoginUrl(env, 1, {...approval, scrolled:true}), null);
assert.equal(agents.grokLoginUrl(env, 1, {lines:['3ABC-2XYZ']}), null);
// The same tab must be reachable before its first turn and after a save.
env.system.platform = 'mac';
env.termAlive = tab => tab === 1;
assert.equal(agents.grokSessions(env).length, 1);
env.fs.readHead = () => JSON.stringify({num_messages:0, session_summary:''});
const live = agents.grokSessions(env);
assert.equal(live.length, 1);
assert.equal(live[0].id, h.sessionId);
assert.equal(live[0].title, 'Grok · Terminal 2');
env.fs.readDirStat = () => [];
assert.equal(agents.grokSessions(env)[0].id, h.sessionId);
env.termAlive = () => false;
assert.deepEqual(agents.grokSessions(env), []);
// Only the Grok TUI header marks a tab as Grok, not prose about it.
assert.equal(agents.screenProvider(' Grok Build  1.0.116\n/help for commands'), 'grok');
assert.equal(agents.screenProvider('$ cat README.md\nGrok Build (experimental on Android arm64) uses'), null);
console.log('Grok provider checks passed');
