// _termbell.js -- "an agent is waiting for you" marks for terminal tabs.
//
// A terminal bell (BEL, OSC 9, OSC 777; engine/terminal.c) or an agent tab
// idling on an approval prompt (lib/_agents.js promptLine) rings a tab.
// service.term_bell does the ringing; this lib is the shared state and the
// pieces the terminal, the home jobs strip and the agent session list draw.
//
//   cacheShared('termBell')  { "<tab>": {at, msg, source, toned} }
//       a mark lives until the terminal renders with that tab in front
//       (viewed(env, tab)), or the tab's PTY is gone
//   data/terminal-alerts.json  {sound: bool}   the user's sound setting
//
// Feedback: vibrate (Android, env.jni) at once for a real bell, as before;
// a tone (lib/_tone.js) once the mark has stood CONFIRM_MS without the tab
// being viewed, i.e. the terminal is not in front or another tab is. Hosts
// without either (Kindle: no audio, no jni) just get the marks.

var Tone = require('./_tone.js');
var jobs = require('./_jobs.js');

var KEY = 'termBell';
var SETTINGS = 'terminal-alerts.json';
var CONFIRM_MS = 700;
var SR = 22050;

function marks(env) {
  var m = env.cacheShared ? env.cacheShared(KEY) : null;
  return m && typeof m === 'object' ? m : {};
}

function save(env, m) {
  if (!env.cacheShared) return;
  var any = false;
  for (var k in m) { any = true; break; }
  env.cacheShared(KEY, any ? m : null);
}

function mark(env, tab) { return marks(env)[String(tab)] || null; }

// ---- sound setting --------------------------------------------------------

function soundSupported(env) { return _stream().available(env); }

function soundOn(env) {
  var raw = env.fs && env.fs.read ? env.fs.read(SETTINGS) : null;
  if (!raw) return true;
  try { return JSON.parse(raw).sound !== false; } catch (e) { return true; }
}

function setSound(env, on) {
  if (env.fs && env.fs.write) env.fs.write(SETTINGS, JSON.stringify({ sound: !!on }));
}

// ---- feedback -------------------------------------------------------------

var _out = null;
function _stream() {
  if (!_out) _out = Tone.stream({ sampleRate: SR, minBufferBytes: 8192, tag: 'termbell', mix: true });
  return _out;
}

var _pcm = null;
// Two short notes (A5, E6) with a fast attack and an exponential decay.
function chime() {
  if (_pcm) return _pcm;
  var notes = [[880, 0.12], [1318.5, 0.18]];
  var total = 0, i;
  for (i = 0; i < notes.length; i++) total += Math.floor(notes[i][1] * SR);
  var u8 = new Uint8Array(total * 2), n = 0;
  for (i = 0; i < notes.length; i++) {
    var f = notes[i][0], len = Math.floor(notes[i][1] * SR);
    for (var j = 0; j < len; j++, n++) {
      var t = j / SR;
      var env = Math.min(1, j / (0.004 * SR)) * Math.exp(-t * 18);
      var v = Math.round(Math.sin(2 * Math.PI * f * t) * env * 0.45 * 32767);
      u8[n * 2] = v & 0xff;
      u8[n * 2 + 1] = (v >> 8) & 0xff;
    }
  }
  _pcm = u8;
  return u8;
}

function tone(env) {
  if (!soundOn(env) || !soundSupported(env)) return false;
  try { _stream().playOnce(env, chime(), null, function(e) { env.log('termbell tone: ' + e); }); }
  catch (e) { env.log('termbell tone: ' + e); return false; }
  return true;
}

function vibrate(env) {
  if (typeof hasJni === 'function' && !hasJni(env)) return;
  if (!env.jni) return;
  try {
    var v = require('vibrate');
    if (v && v.pulse) v.pulse(env, { ms: 200 }).catch(function(e) { env.log('termbell vibrate: ' + e); });
  } catch (e) { env.log('termbell vibrate: ' + e); }
}

// ---- marks ----------------------------------------------------------------

// ring(env, tab, {msg, source, vibrate}) -> the mark. source: 'bell' | 'osc' |
// 'prompt'. A later ring on a marked tab refreshes its message only.
function ring(env, tab, o) {
  o = o || {};
  var m = marks(env), k = String(tab);
  var old = m[k];
  m[k] = {
    at: old ? old.at : Date.now(),
    last: Date.now(),
    msg: o.msg || (old && old.msg) || '',
    source: o.source || 'bell',
    toned: old ? old.toned : false
  };
  save(env, m);
  if (o.vibrate) vibrate(env);
  syncJobs(env);
  return m[k];
}

// The terminal drew `tab` in front: its mark is read.
function viewed(env, tab) {
  var m = marks(env), k = String(tab);
  if (!m[k]) return false;
  delete m[k];
  save(env, m);
  syncJobs(env);
  return true;
}

function clear(env, tab) { return viewed(env, tab); }

// Marks that stood CONFIRM_MS unviewed get their tone (once). Returns how
// many were confirmed now.
function confirm(env, now) {
  var m = marks(env), n = 0;
  for (var k in m) {
    if (m[k].toned || now - m[k].at < CONFIRM_MS) continue;
    m[k].toned = true;
    n++;
  }
  if (n) { save(env, m); tone(env); }
  return n;
}

// ---- how the marks show ---------------------------------------------------

var MARK = '!';
var DETAIL = '! needs input';

// Agent job detail for a tab: the mark wins over the screen state.
function jobDetail(env, tab, detail) {
  return mark(env, tab) ? DETAIL : detail;
}

// Re-label the agent jobs (home strip) after marks changed. The terminal's
// own publishAgentJobs does the same through jobDetail when it renders.
function syncJobs(env) {
  if (!env.cacheShared) return;
  var list = jobs.byKind(env, 'agent');
  for (var i = 0; i < list.length; i++) {
    var j = list[i], tab = j.meta && j.meta.tab;
    if (tab == null) continue;
    var marked = !!mark(env, tab);
    var isMarked = j.detail === DETAIL;
    if (marked === isMarked) continue;
    var meta = j.meta || {};
    jobs.set(env, j.id, { detail: marked ? DETAIL : (meta.agentState || 'waiting') });
  }
}

// Tab -> mark, for a session list keyed provider:id (cacheShared sessionTabs).
function sessionMark(env, key) {
  var st = env.cacheShared ? env.cacheShared('sessionTabs') : null;
  var tab = st && st[key];
  return typeof tab === 'number' ? mark(env, tab) : null;
}

module.exports = {
  MARK: MARK,
  marks: marks,
  mark: mark,
  ring: ring,
  viewed: viewed,
  clear: clear,
  confirm: confirm,
  soundSupported: soundSupported,
  soundOn: soundOn,
  setSound: setSound,
  jobDetail: jobDetail,
  syncJobs: syncJobs,
  sessionMark: sessionMark,
  chime: chime
};
