// _wine_midi.js -- berrry-wine's MIDI: midiOut*, midiStream* and the MCI
// sequencer, played by env.midi (a SoundFont synth in C) into the mix of
// lib/_wine_audio.js.
//
// The rules are wine-assembly's lib/host-audio.js ("MCI sequencer / MIDI
// bridge": _midiOpen, _midiService, midi_header, _mciCommand,
// _mciStringCommand): one device per midiOut / midiStream handle and per MCI
// sequencer, each with its own synth, MOM_OPEN / MOM_DONE / MOM_CLOSE by the
// callback registered at open (window, function, event). What differs is the
// timing: the web sends each message to Web Audio when the guest's service
// call finds it due. Here every message gets an output frame and the synth
// is rendered in pieces between them, so it is sample accurate on the
// output clock (the one waveOut positions use: the mix runs ahead of what is
// heard). A message sent now plays at the current mix position: what is
// heard now plus the mixer's lead. Stream and sequencer events are placed
// from their own clock the same way, and MOM_DONE / MM_MCINOTIFY come when
// the last event of a buffer / the end of the song is heard.
//
// Windows behaviour the web does not have, written to match what MSDN
// documents and Wine's winmm does (no Wine code is used): MEVT_F_CALLBACK (MOM_POSITIONCB with MIDIHDR.dwOffset),
// MEVT_LONGMSG / MEVT_COMMENT events, midiOutLongMsg (SysEx), MCI seek,
// from / to, and MCI_NOTIFY on the sequencer (SUCCESSFUL at the end,
// SUPERSEDED / ABORTED when a play is replaced or stopped).
//
// The synth (`synth` = env.midi) is loaded the first time a device opens.
// Without the SoundFont file (not fetched yet) every device runs silent with
// the same timing and callbacks, and picks the synth up when it appears:
// each device keeps its channels' programs and controllers and replays them
// to the new synth, so a song already playing comes in with its instruments.
//
//   var M = WineMidi.create({ synth, soundfont, mem, exports, native, log,
//                             clock: { now, played, start }, onWant });
//   M.imports       midi_* host imports (merged by _wine_audio.js)
//   M.mix(acc, P0, n)  render every device into acc (output frames P0..P0+n)
//   M.pump()        retire buffers / songs that have been heard, post callbacks
//   M.fireCallbacks()  CALLBACK_FUNCTION, only between inline run slices
//   M.seqOpen(bytes, name) / seqString / seqCommand / seqClose  (lib/_wine.js MCI)
//   M.counts, M.busy(), M.close()
//
// With the native mixer (`sink` = env.wine.audio, engine/wine/wine_audio.c)
// the synths render on its thread, not in mix(): every message is handed to
// it with its output frame as soon as it is placed (pump() feeds streams and
// the sequencer HORIZON ahead of the mix), so the music keeps time through a
// busy JS thread. A reset or stop also drops what was handed over but not
// played yet (sink.midiFlush).

var RATE = 44100;
var MOM_OPEN = 0x3C7, MOM_CLOSE = 0x3C8, MOM_DONE = 0x3C9, MOM_POSITIONCB = 0x3CA, MM_MCINOTIFY = 0x3B9;
var MCI_NOTIFY_SUCCESSFUL = 1, MCI_NOTIFY_SUPERSEDED = 2, MCI_NOTIFY_ABORTED = 4;
// env.midi's gain 1 is already a GM module's level (the web's TinySynth
// at 0.35 with a master gain of 1); midiOutSetVolume scales it.
var MIDI_GAIN = 1;
// Retry a missing SoundFont at most this often (an open or play asks).
var RETRY_MS = 2000;
// Native mixer: how far past the mix position stream / sequencer events are
// handed over (the longest JS-thread stall the music rides through).
var HORIZON = 0.4 * RATE;

function create(o) {
  var log = o.log || function () {};
  var S = o.synth || null, N = o.native || null, clock = o.clock, sink = o.sink || null;
  var feeding = false, horizon = 0;
  var ports = {}, nextHandle = 0x0C0001, live = [];
  var headers = {}, cbq = [], pool = [];
  // o.onBusy(busy): headers went empty <-> non-empty. While empty,
  // midi_stream_service has nothing to retire, so lib/_wine.js leaves it
  // answered in C (no round trip from a guest thread's message loop).
  var queued = false;
  function syncBusy() {
    var b = false;
    for (var k in headers) { b = true; break; }
    if (b !== queued) { queued = b; if (o.onBusy) o.onBusy(b); }
  }
  var sf = { tried: 0, ok: false, err: '', wanted: false };
  var counts = { opens: 0, shortMsgs: 0, longMsgs: 0, streamOuts: 0, streamEvents: 0, momDone: 0,
    positionCb: 0, seqPlays: 0, seqDone: 0, mciNotify: 0, cbFired: 0, cbDropped: 0, rendered: 0, loaded: 0, energy: 0, audible: 0 };
  var warned = {};
  function once(k, m) { if (!warned[k]) { warned[k] = 1; log(m); } }
  function mem() { return o.mem(); }
  function u32(a) { var u = mem(); a >>>= 0; return (u[a] | u[a + 1] << 8 | u[a + 2] << 16 | u[a + 3] << 24) >>> 0; }
  function w32(a, v) { var u = mem(); a >>>= 0; u[a] = v & 255; u[a + 1] = v >>> 8 & 255; u[a + 2] = v >>> 16 & 255; u[a + 3] = v >>> 24 & 255; }
  function msFrames(ms) { return ms * RATE / 1000; }

  // ---- the synth -------------------------------------------------------------
  // One synth per device (the web's rule: a TinySynth is never shared by live
  // handles); closed devices' synths are reset and reused.
  function loadSynth() {
    if (!S) return 0;
    if (pool.length) return pool.pop();
    var path = o.soundfont ? o.soundfont() : null;
    if (!path) { sf.wanted = true; if (o.onWant) o.onWant(); return 0; }
    var id = 0;
    try { id = S.load(path) | 0; } catch (e) { id = 0; sf.err = String(e); }
    if (id > 0) {
      if (!sf.ok) log('[midi] synth: ' + path);
      sf.ok = true; counts.loaded++;
      return id;
    }
    sf.err = sf.err || (S.error && S.error()) || 'load failed';
    once('load:' + sf.err, '[midi] no synth (' + path + '): ' + sf.err + '; playing silent');
    sf.wanted = true;
    if (o.onWant) o.onWant();
    return 0;
  }
  // A device without a synth: try again (the SoundFont may have arrived).
  function attach(p) {
    if (p.synth || !S) return;
    var t = Date.now();
    if (p.tried && t - p.tried < RETRY_MS) return;
    p.tried = t;
    p.synth = loadSynth();
    if (!p.synth) return;
    applyGain(p);
    // Replay what the channels were set to before the synth came.
    for (var ch = 0; ch < 16; ch++) {
      var c = p.chan[ch];
      for (var k in c.cc) S.send(p.synth, 0xB0 | ch, +k, c.cc[k]);
      if (c.prog >= 0) S.send(p.synth, 0xC0 | ch, c.prog, 0);
      if (c.bend >= 0) S.send(p.synth, 0xE0 | ch, c.bend & 127, c.bend >> 7);
    }
  }
  function release(p) {
    if (!p.synth) return;
    if (sink) sink.midiFlush(p.synth, 0, false);
    try { S.reset(p.synth); } catch (e) {}
    pool.push(p.synth);
    p.synth = 0;
  }
  function applyGain(p) {
    if (!p.synth) return;
    var l = p.volume & 0xFFFF, r = p.volume >>> 16;
    try { S.gain(p.synth, MIDI_GAIN * (l + r) / 2 / 0xFFFF); } catch (e) {}
  }

  // ---- devices ----------------------------------------------------------------
  // A device ("port"): its synth, its events in output-frame order, the
  // channel state kept for a late synth, and what it is (midiOut, a stream,
  // an MCI sequencer).
  function newPort(kind) {
    var p = { handle: nextHandle++, kind: kind, synth: 0, tried: 0, evs: [], voices: 0, volume: 0xFFFFFFFF,
      chan: [], notes: {}, reg: { type: 0 }, stream: null, seq: null };
    for (var ch = 0; ch < 16; ch++) p.chan.push({ cc: {}, prog: -1, bend: -1 });
    if (clock.start) clock.start();
    attach(p);
    ports[p.handle] = p;
    live.push(p);
    return p;
  }
  function dropPort(p) {
    delete ports[p.handle];
    var i = live.indexOf(p);
    if (i >= 0) live.splice(i, 1);
    release(p);
  }
  // Queue a message (status | d1 << 8 | d2 << 16) or SysEx bytes at frame f.
  function at(p, f, msg, sysex, done) {
    var e = { f: f, msg: msg >>> 0, sysex: sysex || null, done: done || null }, a = p.evs, n = a.length;
    if (!n || a[n - 1].f <= f) a.push(e);
    else {
      var lo = 0, hi = n;
      while (lo < hi) { var m = (lo + hi) >> 1; if (a[m].f <= f) lo = m + 1; else hi = m; }
      a.splice(lo, 0, e);
    }
    // Native mixer: a message sent now goes to it now.
    if (sink && !feeding && f < horizon) feedPort(p, horizon);
  }
  // Native mixer: hand port p's events before frame `end` to it (placing
  // the stream's / sequencer's events up to there first).
  function feedPort(p, end) {
    feeding = true;
    try {
      if (!p.synth && S && p.evs.length) attach(p);
      if (p.stream) streamEmit(p, end);
      if (p.seq) seqEmit(p, end);
      while (p.evs.length && p.evs[0].f < end) apply(p, p.evs.shift());
    } finally { feeding = false; }
  }
  function feed() {
    horizon = clock.now() + HORIZON;
    for (var i = 0; i < live.length; i++) feedPort(live[i], horizon);
  }
  // A message as it reaches the synth: the shadow state, then the synth.
  function apply(p, e) {
    if (e.done) { e.done(); return; }
    if (e.sysex) {
      if (p.synth) try { if (sink) sink.midiSysex(p.synth, e.f, e.sysex); else S.sysex(p.synth, e.sysex); } catch (x) {}
      p.voices = 1;
      return;
    }
    var st = e.msg & 255, d1 = e.msg >>> 8 & 127, d2 = e.msg >>> 16 & 127, op = st & 0xF0, ch = st & 15;
    if (st < 0x80 || st >= 0xF0) return;
    var c = p.chan[ch], key = ch << 7 | d1;
    if (op === 0x90 && d2) p.notes[key] = (p.notes[key] || 0) + 1;
    else if (op === 0x80 || op === 0x90) { if (p.notes[key] > 1) p.notes[key]--; else delete p.notes[key]; }
    else if (op === 0xB0) {
      if (d1 === 121) c.cc = {};                 // reset all controllers
      else if (d1 < 120) c.cc[d1] = d2;
    } else if (op === 0xC0) c.prog = d1;
    else if (op === 0xE0) c.bend = d1 | d2 << 7;
    if (p.synth) try { if (sink) sink.midi(p.synth, e.f, e.msg); else S.send(p.synth, st, d1, d2); } catch (x) {}
    p.voices = 1;
  }
  // Note-offs for what is held, at frame f (the web's _midiStopNotes: stop
  // keeps controllers and sustain), then All Notes Off on every channel for
  // the notes queued ahead of f but not yet mixed.
  function notesOff(p, f) {
    for (var k in p.notes) {
      var n = p.notes[k], ch = k >> 7, note = k & 127;
      while (n-- > 0) at(p, f, (0x80 | ch) | note << 8);
    }
    p.notes = {};
    for (var c = 0; c < 16; c++) at(p, f, (0xB0 | c) | 123 << 8);
  }
  // midiOutReset: pedal up and every note off on every channel, now.
  function resetPort(p, f) {
    p.evs = p.evs.filter(function (e) { return e.done && e.f < f; });
    if (sink && p.synth) sink.midiFlush(p.synth, 0, false);
    for (var ch = 0; ch < 16; ch++) { at(p, f, (0xB0 | ch) | 64 << 8); at(p, f, (0xB0 | ch) | 123 << 8); }
    p.notes = {};
  }

  // ---- the mix ----------------------------------------------------------------
  // Devices render into `buf`, which is then added to the mix: counts.energy
  // / counts.audible is what MIDI alone put in (the tests tell music from the
  // program's wave sounds by it).
  var buf = null;
  function mix(acc, P0, n) {
    var end = P0 + n, any = false;
    if (!buf || buf.length < n) buf = new Float32Array(n);
    buf.fill(0, 0, n);
    for (var i = 0; i < live.length; i++) {
      var p = live[i];
      if (!p.synth && S && p.evs.length) attach(p);
      if (p.stream) streamEmit(p, end);
      if (p.seq) seqEmit(p, end);
      var off = 0;
      while (p.evs.length && p.evs[0].f < end) {
        var e = p.evs.shift(), k = Math.max(0, Math.min(n, Math.floor(e.f - P0)));
        if (k > off) { any = render(p, buf, off, k - off) || any; off = k; }
        apply(p, e);
      }
      if (off < n) any = render(p, buf, off, n - off) || any;
    }
    if (!any) return;
    var sum = 0, nz = 0;
    for (var j = 0; j < n; j++) { var x = buf[j]; acc[j] += x; sum += x * x; if (x > 1e-4 || x < -1e-4) nz++; }
    counts.energy += sum; counts.audible += nz;
  }
  function render(p, acc, off, len) {
    if (!p.synth || !p.voices) return false;
    var v = 0;
    try { v = S.render(p.synth, acc, off, len) | 0; } catch (e) { v = 0; }
    p.voices = v;
    counts.rendered += len;
    return true;
  }
  function busy() {
    for (var i = 0; i < live.length; i++) {
      var p = live[i];
      if ((p.voices && !sink) || p.evs.length || (p.stream && p.stream.running && p.stream.queue.length) || (p.seq && p.seq.state === 'playing')) return true;
    }
    return false;
  }

  // ---- callbacks (the web's _midiRegistration / _midiNotify) --------------------
  // dwFlags >> 16: 0 none, 1 window, 3 function, 5 event. A thread callback
  // is refused, as on the web.
  function registration(cb, inst, flags) {
    var type = flags >>> 16 & 7;
    if ([0, 1, 3, 5].indexOf(type) < 0) return null;
    if (type && !cb) return null;
    if (type === 5 && (cb & 0x80000000)) return null;   // the host's high bit is ReleaseMutex
    return { type: type, cb: cb >>> 0, inst: inst >>> 0 };
  }
  function notify(p, msg, p1) {
    var r = p.reg;
    if (!r.type) return;
    if (r.type === 5) { if (msg === MOM_DONE && N && N.setEvent) N.setEvent(r.cb); return; }
    cbq.push({ r: r, handle: p.handle, msg: msg, p1: p1 >>> 0 });
  }
  // Window callbacks are posted from pump (outside any import). A function
  // callback runs guest code: thread 0 calls it between its slices. A host
  // with a native MIDI queue (env.wine.threads.midiCallback) takes it at
  // thread 0's batch boundary; otherwise only the inline run loop may call
  // fire_midi_out_callback_bound (fireCallbacks), and a threaded guest drops it.
  function deliver(inline) {
    var e = o.exports();
    while (cbq.length && e) {
      var it = cbq[0], r = it.r;
      if (r.type === 1) {
        if (!e.post_message_q || !e.post_message_q(r.cb, it.msg, it.handle, it.p1)) break;
      } else if (r.type === 3) {
        if (N && N.midiCallback) { if (!N.midiCallback(it.handle, it.p1, r.cb, r.inst, it.msg)) break; }
        else if (inline) { if (!e.fire_midi_out_callback_bound || !e.fire_midi_out_callback_bound(it.handle, it.p1, r.cb, r.inst, it.msg)) break; }
        else if (o.threaded && o.threaded()) {
          counts.cbDropped++;
          once('cbthr', '[midi] CALLBACK_FUNCTION on a threaded guest: needs env.wine.threads.midiCallback; dropped');
          cbq.shift();
          continue;
        } else break;   // wait for the inline run loop
      }
      cbq.shift();
      counts.cbFired++;
    }
  }

  // ---- MIDIHDR (the web's midi_header) ---------------------------------------
  // wa = the header in wasm memory, ga its guest address, data lpData in
  // wasm memory. MIDIHDR: +0 lpData +4 dwBufferLength +8 dwBytesRecorded
  // +16 dwFlags (MHDR_DONE 1, PREPARED 2, INQUEUE 4 -- the web keeps 16
  // as its in-queue bit; Windows MHDR_INQUEUE is 4) +28 dwOffset.
  var MHDR_DONE = 1, MHDR_PREPARED = 2, MHDR_INQUEUE = 4;
  function hdrDone(p, h) {
    if (h.done) return;
    h.done = true;
    delete headers[h.wa];
    syncBusy();
    w32(h.wa + 16, (u32(h.wa + 16) | MHDR_DONE) & ~MHDR_INQUEUE);
    counts.momDone++;
    notify(p, MOM_DONE, h.ga);
  }
  function midiHeader(handle, wa, ga, data, size, op) {
    var p = ports[handle >>> 0];
    wa >>>= 0; ga >>>= 0; data >>>= 0;
    if (!p || (op === 2 && !p.stream)) return 5;           // MMSYSERR_INVALHANDLE
    if (!wa || !ga || (size >>> 0) < 64) return 11;        // MMSYSERR_INVALPARAM (cbMidiHdr)
    var u = mem();
    if (wa + 64 > u.length) return 11;
    var flags = u32(wa + 16), own = headers[wa];
    if (own && own.p !== p) return 11;
    if (own && !own.done) return 65;                       // MIDIERR_STILLPLAYING
    if (op === 0) {                                        // prepare
      if (!data) return 11;
      w32(wa + 16, flags | MHDR_PREPARED);
      return 0;
    }
    if (op === 1) {                                        // unprepare
      w32(wa + 16, flags & ~MHDR_PREPARED);
      return 0;
    }
    if (!(flags & MHDR_PREPARED)) return 64;               // MIDIERR_UNPREPARED
    if (!data) return 11;
    var bufLen = u32(wa + 4), len = op === 2 ? (u32(wa + 8) || bufLen) : bufLen;
    if (len > bufLen || data + len > u.length) return 11;
    var h = { p: p, wa: wa, ga: ga, done: false };
    if (op === 3) {                                        // midiOutLongMsg: SysEx now
      counts.longMsgs++;
      var f = clock.now();
      at(p, f, 0, u.slice(data, data + len));
      at(p, f, 0, null, function () { h.due = f; h.heard = true; });
      headers[wa] = h; h.due = Infinity; syncBusy();
      w32(wa + 16, (flags | MHDR_INQUEUE) & ~MHDR_DONE);
      return 0;
    }
    if (op !== 2) return 11;
    // midiStreamOut: MIDIEVENT {dwDeltaTime, dwStreamID, dwEvent[, dwParms]}.
    var evs = [];
    for (var pos = 0; pos + 12 <= len;) {
      var ev = u32(data + pos + 8), type = ev >>> 24, item = { off: pos, delta: u32(data + pos), type: type & 0xBF, cb: !!(type & 0x40), value: ev & 0xFFFFFF, bytes: null };
      if (type & 0x80) {                                   // MEVT_F_LONG: dwParms bytes follow
        if (item.type === 0x80) item.bytes = u.slice(data + pos + 12, data + pos + 12 + item.value);
        pos += 12 + ((item.value + 3) & ~3);
      } else pos += 12;
      if (item.type === 1 && !item.value) return 11;       // MEVT_TEMPO 0
      evs.push(item);
    }
    counts.streamOuts++;
    h.evs = evs; h.pos = 0;
    headers[wa] = h; syncBusy();
    p.stream.queue.push(h);
    w32(wa + 16, (flags | MHDR_INQUEUE) & ~MHDR_DONE);
    return 0;
  }

  // ---- midiStream (the web's _midiService, on output frames) ------------------
  // s.due: the output frame of the next event's deadline, carried across
  // events and tempo changes as a float (delta * tempo / division us).
  function streamEmit(p, end) {
    var s = p.stream;
    if (!s.running) return;
    var limit = end;
    for (var guard = 0; guard < 4096 && s.queue.length; guard++) {
      var h = s.queue[0];
      if (h.pos >= h.evs.length) {
        s.queue.shift();
        var last = s.due;
        at(p, last, 0, null, function () { h.heard = true; });
        h.due = last;
        continue;
      }
      var ev = h.evs[h.pos];
      if (!h.pending) { s.due += msFrames(ev.delta * s.tempo / s.division / 1000); h.pending = true; }
      if (s.due >= limit) break;
      h.pos++; h.pending = false;
      counts.streamEvents++;
      var f = Math.max(s.due, s.floor);
      if (ev.type === 0) at(p, f, ev.value);
      else if (ev.type === 1) s.tempo = ev.value;
      else if (ev.type === 0x80 && ev.bytes) at(p, f, 0, ev.bytes);
      // MEVT_F_CALLBACK: MOM_POSITIONCB when this event is heard.
      if (ev.cb) (h.cbs = h.cbs || []).push({ off: ev.off, f: f });
    }
  }
  function streamStart(p) {
    var s = p.stream, f = clock.now();
    if (s.running) return;
    if (s.due == null) s.due = f;
    else if (s.pausedAt != null) s.due += f - s.pausedAt;
    s.floor = f; s.pausedAt = null; s.running = true;
  }
  function streamPause(p) {
    var s = p.stream;
    if (!s.running) return;
    var f = clock.now();
    s.running = false; s.pausedAt = f;
    // Native: what was handed over past the pause does not start.
    if (sink && p.synth) sink.midiFlush(p.synth, f, true);
  }
  // midiStreamStop / close / reset: notes off, every buffer back (MOM_DONE).
  function streamDrain(p) {
    var s = p.stream;
    if (!s) return;
    var q = s.queue;
    s.queue = []; s.running = false; s.due = null; s.pausedAt = null;
    for (var k in headers) { var h = headers[k]; if (h.p === p && !h.done && h.evs) { h.heard = true; h.due = 0; } }
    q.forEach(function (h) { h.heard = true; h.due = 0; });
    retire();
  }

  // Headers whose last event has been heard: MOM_POSITIONCB for the events
  // flagged MEVT_F_CALLBACK (dwOffset = the event's offset), then MOM_DONE.
  function retire() {
    for (var k in headers) {
      var h = headers[k];
      while (h.cbs && h.cbs.length && h.cbs[0].f <= clock.played() + 1) {
        w32(h.wa + 28, h.cbs.shift().off);
        counts.positionCb++;
        notify(h.p, MOM_POSITIONCB, h.ga);
      }
      if (h.heard && h.due <= clock.played() + 1) hdrDone(h.p, h);
    }
  }

  // ---- midiOut / midiStream open and close -------------------------------------
  function openPort(dev, cb, inst, flags, stream) {
    if ((dev >>> 0) !== 0 && (dev >>> 0) !== 0xFFFFFFFF) return -2;   // MMSYSERR_BADDEVICEID
    if ((flags >>> 0) & ~0x70000) return -11;                          // MMSYSERR_INVALFLAG
    var r = registration(cb, inst, flags);
    if (!r) return -11;
    var p = newPort(stream ? 'stream' : 'out');
    p.reg = r;
    if (stream) p.stream = { queue: [], running: false, due: null, floor: 0, pausedAt: null, tempo: 500000, division: 480 };
    counts.opens++;
    log('[midi] open ' + (stream ? 'stream' : 'midiOut') + ' #' + p.handle.toString(16) + ' callback type ' + r.type + (p.synth ? '' : ' (silent)'));
    notify(p, MOM_OPEN, 0);
    return p.handle;
  }
  function closePort(p) {
    if (!p) return 5;
    resetPort(p, clock.now());
    streamDrain(p);
    for (var k in headers) if (headers[k].p === p) hdrDone(p, headers[k]);
    // The note-offs reach the synth before it goes back to the pool.
    var q = p.evs; p.evs = [];
    for (var i = 0; i < q.length; i++) apply(p, q[i]);
    dropPort(p);
    notify(p, MOM_CLOSE, 0);
    log('[midi] close #' + p.handle.toString(16));
    return 0;
  }

  var imports = {
    midi_num_devs: function () { return S ? 1 : 0; },
    midi_out_open: function (dev, cb, inst, flags) { var h = openPort(dev, cb, inst, flags, false); return h < 0 ? 0 : h; },
    midi_out_close: function (h) { return closePort(ports[h >>> 0]); },
    midi_out_short_msg: function (h, msg) {
      var p = ports[h >>> 0];
      if (!p) return 5;
      counts.shortMsgs++;
      // Running status is not allowed in midiOutShortMsg; a data byte first
      // is dropped (as the driver does).
      if (!(msg & 0x80)) return 0;
      at(p, clock.now(), msg);
      return 0;
    },
    midi_out_reset: function (h) {
      var p = ports[h >>> 0];
      if (!p) return 5;
      resetPort(p, clock.now());
      if (p.stream) streamDrain(p);
      // Pending midiOutLongMsg headers come back done.
      for (var k in headers) { var hh = headers[k]; if (hh.p === p && !hh.done) { hh.heard = true; hh.due = 0; } }
      retire();
      return 0;
    },
    midi_out_get_volume: function (h, wa) {
      var p = ports[h >>> 0];
      if (!wa) return 11;
      if (!p && (h >>> 0) !== 0 && (h >>> 0) !== 0xFFFFFFFF) return 5;
      w32(wa, p ? p.volume : defaultVolume);
      return 0;
    },
    midi_out_set_volume: function (h, v) {
      var p = ports[h >>> 0];
      if (!p && (h >>> 0) !== 0 && (h >>> 0) !== 0xFFFFFFFF) return 5;
      if (!p) { defaultVolume = v >>> 0; for (var k in ports) { ports[k].volume = v >>> 0; applyGain(ports[k]); } return 0; }
      p.volume = v >>> 0; applyGain(p);
      return 0;
    },
    midi_header: function (h, wa, ga, data, size, op) { return midiHeader(h, wa, ga, data, size, op); },
    midi_stream_open: function (dev, cb, inst, flags) { return openPort(dev, cb, inst, flags, true); },
    // 0 close, 1 pause, 2 restart, 3 stop; `now` is the guest's tick count
    // (the output clock is used instead).
    midi_stream_control: function (h, op) {
      var p = ports[h >>> 0], s = p && p.stream;
      if (!s) return 5;
      if (op === 0) return closePort(p);
      if (op === 1) streamPause(p);
      else if (op === 2) streamStart(p);
      else if (op === 3) {
        // midiStreamStop: what is queued past now is not played.
        var f = clock.now();
        p.evs = p.evs.filter(function (e) { return e.f < f || (e.msg & 0xF0) !== 0x90; });
        if (sink && p.synth) sink.midiFlush(p.synth, f, true);
        notesOff(p, f);
        streamDrain(p);
      }
      else return 11;
      return 0;
    },
    // The guest calls this from its message loop; events are placed by the
    // mixer, so all it does is retire what has been heard.
    midi_stream_service: function () { retire(); },
    // MIDIPROP_TIMEDIV (1) / MIDIPROP_TEMPO (2), with MIDIPROP_SET
    // (0x80000000) or MIDIPROP_GET (0x40000000); the struct is {cbStruct=8, value}.
    midi_stream_property: function (h, wa, flags) {
      var p = ports[h >>> 0], s = p && p.stream;
      if (!s) return 5;
      flags >>>= 0;
      if (!wa || [0x80000001, 0x80000002, 0x40000001, 0x40000002].indexOf(flags) < 0) return 11;
      if (u32(wa) !== 8) return 11;
      var key = flags & 1 ? 'division' : 'tempo';
      if (flags & 0x80000000) {
        var v = u32(wa + 4);
        if (!v) return 11;
        if (key === 'division' && v >= 0x8000) { once('smpte', '[midi] SMPTE time division unsupported'); return 11; }
        if (key === 'division' && (s.running || s.pausedAt != null)) return 11;
        s[key] = v;
      } else w32(wa + 4, s[key]);
      return 0;
    },
  };
  var defaultVolume = 0xFFFFFFFF;

  // ---- the MCI sequencer ------------------------------------------------------
  // One device per open .mid / .rmi: the flattened file (env.midi.parseFile:
  // ms, msg, lengthMs), a device with its own synth, and the MCI state.
  // `anchor` is the output frame of song time 0 while playing.
  function seqOpen(bytes, name) {
    var file = null;
    if (bytes && S && S.parseFile) {
      try { file = S.parseFile(bytes.lazy ? bytes.slice(0, bytes.length) : bytes); } catch (e) { file = null; }
    }
    var p = newPort('seq');
    p.seq = { name: name || '', file: file, length: file ? Math.round(file.lengthMs) : 0, state: 'stopped',
      pos: 0, from: 0, to: 0, anchor: 0, cursor: 0, end: 0, notify: null, format: 0 };
    log('[midi] MCI sequencer open "' + name + '" ' + (file ? file.msg.length + ' events, ' + p.seq.length + ' ms' : 'unreadable') + (p.synth ? '' : ' (silent)'));
    return p;
  }
  function seqPosition(q) {
    if (q.state !== 'playing') return q.pos;
    var t = (clock.played() - q.anchor) * 1000 / RATE;
    return Math.max(q.from, Math.min(q.to, Math.round(t)));
  }
  function seqEmit(p, end) {
    var q = p.seq, F = q.file;
    if (q.state !== 'playing' || !F) return;
    var limit = Math.min(end, q.end);
    while (q.cursor < F.msg.length) {
      var f = q.anchor + msFrames(F.ms[q.cursor]);
      if (f >= limit || F.ms[q.cursor] >= q.to) break;
      at(p, Math.max(f, q.floor), F.msg[q.cursor]);
      q.cursor++;
    }
  }
  // MM_MCINOTIFY(hwnd, MCI_NOTIFY_*, device id) for a pending notify.
  function seqNotify(q, status) {
    var n = q.notify;
    q.notify = null;
    if (!n || !n.hwnd) return;
    counts.mciNotify++;
    mciq.push({ hwnd: n.hwnd, status: status, id: n.id });
  }
  var mciq = [];
  function seqStop(p, f) {
    var q = p.seq;
    if (q.state === 'playing') { q.pos = seqPosition(q); notesOff(p, f); }
    q.state = 'stopped';
    p.evs = p.evs.filter(function (e) { return e.f < f || (e.msg & 0xF0) !== 0x90; });
    if (sink && p.synth) sink.midiFlush(p.synth, f, true);
  }
  // Play [from, to): controllers and programs before `from` are sent first
  // (a seek into the middle keeps the instruments).
  function seqPlay(p, from, to, notifyTo) {
    var q = p.seq, F = q.file, f = clock.now();
    if (q.notify) seqNotify(q, MCI_NOTIFY_SUPERSEDED);
    if (q.state === 'playing') seqStop(p, f);
    q.from = Math.max(0, Math.min(q.length, from == null ? (q.pos >= q.length ? 0 : q.pos) : from));
    q.to = to == null ? q.length : Math.max(q.from, Math.min(q.length, to));
    q.notify = notifyTo || null;
    counts.seqPlays++;
    q.anchor = f - msFrames(q.from); q.floor = f;
    q.end = q.anchor + msFrames(q.to) + 1;
    q.cursor = 0;
    if (F) {
      while (q.cursor < F.msg.length && F.ms[q.cursor] < q.from) {
        var m = F.msg[q.cursor++], op = m & 0xF0;
        if (op === 0xB0 || op === 0xC0 || op === 0xE0) at(p, f, m);
      }
    }
    q.state = 'playing';
    if (!p.synth) attach(p);
    log('[midi] MCI play "' + q.name + '" ' + q.from + '..' + q.to + ' ms' + (q.notify ? ' notify' : '') + (p.synth ? '' : ' (silent)'));
    return 0;
  }
  // The end of the song, when it is heard.
  function seqPump() {
    for (var i = 0; i < live.length; i++) {
      var p = live[i], q = p.seq;
      if (!q || q.state !== 'playing' || clock.played() < q.end) continue;
      q.pos = q.to; q.state = 'stopped';
      notesOff(p, clock.now());
      counts.seqDone++;
      seqNotify(q, MCI_NOTIFY_SUCCESSFUL);
    }
  }
  function seqClose(p) {
    if (!p || !p.seq) return;
    if (p.seq.notify) seqNotify(p.seq, MCI_NOTIFY_ABORTED);
    seqStop(p, clock.now());
    var q = p.evs; p.evs = [];
    for (var i = 0; i < q.length; i++) apply(p, q[i]);
    dropPort(p);
  }
  var MODE = { stopped: 525, playing: 526, paused: 529 };
  // mciSendCommand on a sequencer. params in wasm memory; devId is the
  // guest's MCI device id (for MM_MCINOTIFY's lParam).
  function seqCommand(p, cmd, flags, pw, devId) {
    var q = p.seq, f = clock.now();
    var hwnd = pw ? u32(pw) : 0, note = (flags & 1) && hwnd ? { hwnd: hwnd, id: devId } : null;
    var immediate = function () { if (note) { counts.mciNotify++; mciq.push({ hwnd: note.hwnd, status: MCI_NOTIFY_SUCCESSFUL, id: note.id }); } };
    switch (cmd) {
      case 0x0806: {   // MCI_PLAY {cb, from, to}; MCI_FROM 4, MCI_TO 8
        var from = pw && (flags & 4) ? u32(pw + 4) : null, to = pw && (flags & 8) ? u32(pw + 8) : null;
        if (from != null && from > q.length) return 0x113;   // MCIERR_OUTOFRANGE
        if (q.state === 'paused' && from == null) from = q.pos;
        return seqPlay(p, from, to, note);
      }
      case 0x0808:     // MCI_STOP
        if (q.notify) seqNotify(q, MCI_NOTIFY_ABORTED);
        seqStop(p, f); immediate(); return 0;
      case 0x0809:     // MCI_PAUSE
        if (q.state === 'playing') { seqStop(p, f); q.state = 'paused'; }
        immediate(); return 0;
      case 0x0855:     // MCI_RESUME
        if (q.state === 'paused') { var keep = q.notify; q.notify = null; seqPlay(p, q.pos, q.to, keep); }
        immediate(); return 0;
      case 0x0807: {   // MCI_SEEK {cb, to}; MCI_SEEK_TO_START 0x100, _TO_END 0x200, MCI_TO 8
        if (q.notify) seqNotify(q, MCI_NOTIFY_ABORTED);
        seqStop(p, f);
        q.pos = flags & 0x100 ? 0 : flags & 0x200 ? q.length : pw && (flags & 8) ? Math.min(q.length, u32(pw + 4)) : q.pos;
        immediate(); return 0;
      }
      case 0x080D:     // MCI_SET {cb, timeFormat}; MCI_SET_TIME_FORMAT 0x400
        if ((flags & 0x400) && pw) {
          var tf = u32(pw + 4);
          if (tf !== 0) return 0x11C;   // MCIERR_BAD_TIME_FORMAT: milliseconds only
          q.format = tf;
        }
        immediate(); return 0;
      case 0x0814: {   // MCI_STATUS {cb, dwReturn, dwItem, dwTrack}
        if (!pw) return 0x105;
        var item = u32(pw + 8), ret = 0;
        if (item === 1) ret = q.length;                       // LENGTH
        else if (item === 2) ret = seqPosition(q);            // POSITION
        else if (item === 3) ret = 1;                         // NUMBER_OF_TRACKS
        else if (item === 4) ret = MODE[q.state];             // MODE
        else if (item === 5 || item === 7) ret = 1;           // MEDIA_PRESENT, READY
        else if (item === 6) ret = q.format;                  // TIME_FORMAT
        else if (item === 8) ret = 1;                         // CURRENT_TRACK
        else if (item === 0x4002) ret = 120;                  // MCI_SEQ_STATUS_TEMPO
        else if (item === 0x4003) ret = 0xFFFFFFFF;           // MCI_SEQ_STATUS_PORT: the mapper (web)
        w32(pw + 4, ret);
        immediate(); return 0;
      }
      default:
        immediate(); return 0;
    }
  }
  // mciSendString on a sequencer: t = tokens, lower = lower-cased tokens.
  // -> {err, ret}. The string form carries no window here (the guest keeps
  // hwndCallback for MCIAVI), so "notify" is accepted without a message.
  function seqString(p, t, lower, devId) {
    var q = p.seq, verb = lower[0], f = clock.now();
    function after(name) { var i = lower.indexOf(name); return i >= 0 && i + 1 < t.length ? t[i + 1] : ''; }
    function num(s) { return s === '' ? null : Math.max(0, parseInt(s, 10) || 0); }
    if (lower.indexOf('notify') >= 0) once('strnotify', '[midi] mciSendString "notify" has no callback window here; no MM_MCINOTIFY');
    if (verb === 'play') {
      var from = num(after('from')), to = num(after('to'));
      if (from != null && from > q.length) return { err: 0x113 };
      if (q.state === 'paused' && from == null) from = q.pos;
      return { err: seqPlay(p, from, to, null) };
    }
    if (verb === 'stop') { seqStop(p, f); return { err: 0 }; }
    if (verb === 'pause') { if (q.state === 'playing') { seqStop(p, f); q.state = 'paused'; } return { err: 0 }; }
    if (verb === 'resume') { if (q.state === 'paused') seqPlay(p, q.pos, q.to, null); return { err: 0 }; }
    if (verb === 'seek') {
      seqStop(p, f);
      var dest = after('to').toLowerCase();
      q.pos = dest === 'start' ? 0 : dest === 'end' ? q.length : Math.min(q.length, num(dest) || 0);
      return { err: 0 };
    }
    if (verb === 'set') {
      if (lower.indexOf('time') >= 0 && lower.indexOf('format') >= 0) {
        var fmt = after('format').toLowerCase();
        if (fmt !== 'milliseconds' && fmt !== 'ms') return { err: 0x11C };
      }
      return { err: 0 };
    }
    if (verb === 'status') {
      var v = '';
      if (lower.indexOf('length') >= 0) v = String(q.length);
      else if (lower.indexOf('position') >= 0) v = String(seqPosition(q));
      else if (lower.indexOf('mode') >= 0) v = q.state;
      else if (lower.indexOf('tracks') >= 0) v = '1';
      else if (lower.indexOf('ready') >= 0 || lower.indexOf('present') >= 0) v = 'true';
      else if (lower.indexOf('format') >= 0) v = 'milliseconds';
      else if (lower.indexOf('track') >= 0) v = '1';
      else if (lower.indexOf('tempo') >= 0) v = '120';
      return { err: 0, ret: v };
    }
    return { err: 0 };
  }

  function pump() {
    if (sink) feed();
    retire();
    seqPump();
    var e = o.exports();
    while (mciq.length && e && e.post_message_q) {
      var m = mciq[0];
      if (!e.post_message_q(m.hwnd, MM_MCINOTIFY, m.status, m.id)) break;
      mciq.shift();
    }
    deliver(false);
  }

  return {
    imports: imports,
    mix: mix,
    pump: pump,
    busy: busy,
    fireCallbacks: function () { if (cbq.length) deliver(true); },
    seqOpen: seqOpen, seqClose: seqClose, seqCommand: seqCommand, seqString: seqString,
    counts: counts,
    soundfont: sf,
    devices: function () { return live.length; },
    close: function () {
      for (var i = live.length - 1; i >= 0; i--) dropPort(live[i]);
      for (var j = 0; j < pool.length; j++) { try { S.close(pool[j]); } catch (e) {} }
      pool = []; ports = {}; headers = {}; cbq = []; mciq = [];
    },
  };
}

module.exports = { create: create };
