// _wine_audio.js -- berrry-wine's waveOut and DirectSound, mixed in JS.
//
// The rules are wine-assembly's lib/host-audio.js (VoiceManager and the
// wave_out_* imports): one voice per waveOut handle (STREAM: queued buffers,
// WOM_DONE when the play position passes the end of a buffer) or per
// DirectSound buffer (SNAPSHOT: Play captures a one-shot tail; a looping
// buffer is a ring the cursor sweeps from its start offset, re-read as the
// guest rewrites it). What differs is the output: the web gives every voice
// its own AudioBufferSource; here every voice is mixed in JS into one 44.1 kHz
// mono PCM16 stream for _tone.js (env.pcm on iOS). Mono, so DirectSound pan
// is kept but not heard; 3D properties are stored and read back, not heard.
//
// The clock is the output's: positions follow env.pcm.status().frames (what
// the player has rendered), not what was mixed, so waveOutGetPosition, a
// one-shot's cursor and WOM_DONE happen when the sound is heard. A looping
// DirectSound ring is the exception: it is read from guest memory when it
// is mixed, so its play cursor and notifications follow the mixer's read
// position (ringCursor). Mixing runs ahead of the clock by the output's own
// `lead` (Android AAudio) plus a margin of at least LEAD_BLOCKS blocks that
// grows with the recent gaps between pumps (leadFrames).
// With no output (Kindle, the host runner, a failed start) the same mixer
// runs against the wall clock, so a program pacing itself on the cursor
// still moves; `capture` keeps the mixed PCM for tests.
//
// MIDI (lib/_wine_midi.js, when the host has env.midi) is one more source
// in the same mix: its devices render a SoundFont synth into the block,
// split at their messages' output frames, on this clock.
//
//   var A = WineAudio.create({ mem, exports, native, out, log, capture,
//                              midi, soundfont, onMidiWant, onMidiBusy, threaded });
//   A.imports      host imports (voice_*, wave_out_*, midi_*), merged by _wine.js
//   A.midi         the MIDI side (null without env.midi): MCI sequencer, counts
//   A.pump()       mix ahead, complete WAVEHDRs / MIDIHDRs, signal notifications
//   A.stats()      {voices, leadMs, underruns, blocks, mixMs, played, out}
//   A.close()      stop the output, drop every voice
//
// Not here (stubs in _wine.js): MCI CD audio, waveIn, PlaySound, beeps; MIDI
// when the host has no env.midi (midiOutGetNumDevs answers 0).
//
// The native mixer (o.nativeMix = env.wine.audio, engine/wine/wine_audio.c)
// is the default where the host has it: the same rules in C, on a mixer
// thread of its own, with the voice_* / wave_out_* imports answered in C on
// the guest's threads, so the sound does not wait for this JS thread. Then
// create() returns createNative's wrapper (same interface): JS keeps the
// stats, MIDI's scheduling (fed ahead, lib/_wine_midi.js `sink`) and close.
// This JS mixer stays for A/B (app param audiomix=js) and hosts without it.

var WineMidi = require('_wine_midi');
var OUT_RATE = 44100, BLOCK = 882, LEAD_BLOCKS = 3, ANCHORS = 24, GAP_CAP_MS = 200;
var WOM_DONE = 0x3BD;

function create(o) {
  if (o.nativeMix) return createNative(o);
  var log = o.log || function () {};
  var cursorMode = o.cursor || 'mix';
  var N = o.native || null;
  var voices = {}, nextId = 0x0B0001, live = [];
  var regs = {}, headers = {}, serial = 0;
  var out = o.out || null, outOn = false, outErr = '';
  var written = 0;                    // output frames mixed and submitted
  var clk = { frames: 0, ms: 0, t0: 0, last: 0 };
  var acc = new Float32Array(BLOCK), pcm = new Uint8Array(BLOCK * 2);
  // PCM16 little-endian: every host (arm64, x86-64) is little-endian.
  var pcm16 = new Int16Array(pcm.buffer), quiet = true, tmp = new Float32Array(4096);
  var starvedTotal = 0;   // never reset: app.wine's slice reads it
  var st = { blocks: 0, mixMs: 0, mixMax: 0, underruns: 0, starved: 0, writes: 0, writeErr: 0, leadSum: 0, leadN: 0, late: 0, lateBytes: 0, gapMax: 0, stale: 0 };
  // Lifetime totals of the same (tests sample them over minutes): underruns,
  // frames the output skipped, voices run dry, rewrites of already-mixed
  // ring bytes (`late`), failed writes, the longest gap between pumps.
  var tot = { underruns: 0, skipped: 0, starved: 0, late: 0, lateBytes: 0, writeErr: 0, gapMax: 0, pumps: 0, stale: 0, ringBlocks: 0,
    gaps40: 0, gaps70: 0, gaps150: 0 };
  var cap = o.capture ? { buf: new Int16Array(OUT_RATE * o.capture), n: 0 } : null;
  var lastPump = 0, lastPumpT = 0, gapEnv = 0;
  // Lifetime counts (tests, the perf line): never reset.
  var counts = { waveOpens: 0, waveWrites: 0, waveBytes: 0, womDone: 0, plays: 0, notifies: 0, lastWaveOut: 0 };

  function now() { return o.now ? o.now() : Date.now(); }

  // ---- the clock -----------------------------------------------------------
  function startOut() {
    if (outOn || clk.t0) return;
    clk.t0 = now();
    if (out) {
      var s = null;
      try { s = out.start(); } catch (e) { s = { error: String(e) }; }
      outOn = !!(s && s.playing);
      outErr = outOn ? '' : (s && s.error) || 'no output';
      log('[wine] audio: ' + (outOn ? 'env.pcm 44.1 kHz mono' : 'silent clock (' + outErr + ')'));
    } else log('[wine] audio: no output, wall clock');
    written = 0; clk.frames = 0; clk.ms = clk.t0; clk.last = 0; clk.lead = 0;
  }
  // The output's frames-played count. Sampled at most every 4 ms (a status
  // call crosses to the player's queue); between samples it runs on the wall
  // clock, never past what was mixed and never backwards.
  function rawPlayed() {
    var t = now();
    if (!clk.t0) return 0;
    if (outOn) {
      if (t - clk.ms >= 4) {
        var s = null;
        try { s = out.status(); } catch (e) { s = null; }
        if (s && s.error) { outOn = false; outErr = s.error; log('[wine] audio: output stopped: ' + s.error); }
        else if (s) { clk.frames = +s.frames || 0; clk.ms = t; clk.lead = +s.lead || 0; }
      }
      if (outOn) return clk.frames + (t - clk.ms) * OUT_RATE / 1000;
    }
    return (t - clk.t0) * OUT_RATE / 1000;
  }
  function played() {
    var p = Math.min(rawPlayed(), written);
    if (p < clk.last) p = clk.last;
    return (clk.last = p);
  }

  // ---- voices --------------------------------------------------------------
  function open(rate, ch, bits) {
    startOut();
    var id = nextId++;
    voices[id] = {
      id: id, rate: rate || 22050, ch: ch || 1, bits: bits || 16,
      fb: Math.max(1, (ch || 1) * ((bits || 16) >> 3)),
      freq: rate || 22050, gain: 1, pan: 0, spatial: null,
      mode: null, pos: 0, anchors: [],
      // stream
      data: null, base: 0, len: 0, bytesWritten: 0, paused: false, pausedPos: 0,
      // snapshot
      playing: false, loop: false, ringPtr: 0, ringLen: 0, shot: null, size: 0, start: 0,
      notify: null,
    };
    return id;
  }

  // Source frame being heard at output frame P, from the per-block anchors
  // the mixer leaves ({o: output frame, p: source frame, e: end, s: step}).
  function srcAt(v, P) {
    var a = v.anchors, n = a.length;
    if (!n) return v.pos;
    if (P < a[0].o) return a[0].p;
    for (var i = n - 1; i >= 0; i--) {
      var x = a[i];
      if (x.o <= P) { var q = x.p + (P - x.o) * x.s; return q < x.e ? q : x.e; }
    }
    return a[0].p;
  }

  function getPos(id) {
    var v = voices[id];
    if (!v) return 0;
    if (v.mode === 'stream') {
      if (v.paused) return v.pausedPos;
      var b = Math.floor(srcAt(v, played())) * v.fb;
      return b < 0 ? 0 : b > v.bytesWritten ? v.bytesWritten : b;
    }
    if (v.mode === 'snapshot') {
      if (!v.size) return 0;
      var cur = ringCursor(v), f = Math.floor(cur) * v.fb;
      // The write cursor this answer gives (play + 15 ms, unwrapped): the
      // guest may write from here on, until it asks again (lateCheck).
      if (v.loop) v.wcAt = Math.floor(cur + v.freq * 0.015);
      return v.loop ? f % v.size : Math.min(v.size, f);
    }
    return v.bytesWritten;
  }
  // The play cursor of a DirectSound buffer, in source frames (unwrapped).
  // A looping ring is read live from guest memory when it is MIXED, up to
  // a lead ahead of what is heard, so its cursor is the mixer's read
  // position, as on the web, where it is the worklet's (audio-worklet-host
  // cursorOf): the guest refills from the write cursor (play + 15 ms) on,
  // and everything before that must already be taken. A cursor on the
  // heard clock put the write cursor 50+ ms behind the read, so NFS II SE
  // rewrote ~90% of its stream after it had been mixed and the old lap
  // played instead (docs/berrry-wine.md, Audio). `cursor: 'heard'` (app
  // param dscursor=heard) keeps the old rule for A/B. One-shots are copied
  // at Play, so they keep the heard clock.
  function ringCursor(v) {
    if (v.loop && cursorMode !== 'heard') return v.pos;
    return srcAt(v, played());
  }

  // ---- STREAM (waveOut, voice_write_stream) --------------------------------
  // Queued PCM is decoded at submit to mono floats at the source rate, in
  // one growing array indexed by source frame (v.base = frame of data[0]).
  function writeStream(id, ptr, len) {
    var v = voices[id];
    if (!v || len <= 0) return;
    if (v.mode !== 'stream') { v.mode = 'stream'; v.anchors = []; }
    var frames = Math.floor(len / v.fb), end = v.len + frames;
    if (!v.data || end > v.data.length) {
      // Drop what has been heard before growing.
      var keep = Math.max(0, Math.floor(Math.min(v.pos, srcAt(v, played()))) - v.base);
      if (v.paused) keep = Math.min(keep, Math.max(0, Math.floor(v.pausedPos / v.fb) - v.base));
      var cap2 = Math.max(4096, (v.len - keep + frames) * 2);
      var d = new Float32Array(cap2);
      if (v.data) d.set(v.data.subarray(keep, v.len));
      v.base += keep; v.len -= keep; v.data = d; end = v.len + frames;
    }
    decode(v, mem(), ptr >>> 0, frames, v.data, v.len);
    v.len = end;
    // Whole frames: a WAVEHDR's end must be reachable by the play position.
    v.bytesWritten += frames * v.fb;
    if (live.indexOf(v) < 0) live.push(v);
  }
  function decode(v, u8, p, frames, dst, at) {
    var i, k;
    if (v.bits === 8) {
      if (v.ch === 1) for (i = 0; i < frames; i++) dst[at + i] = (u8[p + i] - 128) * 0.0078125;
      else for (i = 0, k = p; i < frames; i++, k += v.fb) dst[at + i] = (u8[k] + u8[k + 1] - 256) * 0.00390625;
    } else {
      for (i = 0, k = p; i < frames; i++, k += v.fb) {
        var s = (u8[k] | (u8[k + 1] << 8)) << 16 >> 16;
        if (v.ch > 1) s = (s + ((u8[k + 2] | (u8[k + 3] << 8)) << 16 >> 16)) * 0.5;
        dst[at + i] = s * 0.000030517578125;
      }
    }
  }
  function stopVoice(v) {
    if (v.notify && v.notify.active) notifyStop(v);
    v.playing = false; v.anchors = []; v.shot = null;
    if (v.mode === 'stream') {
      v.data = null; v.base = 0; v.len = 0; v.pos = 0; v.bytesWritten = 0;
      v.paused = false; v.pausedPos = 0;
    }
    var i = live.indexOf(v);
    if (i >= 0) live.splice(i, 1);
  }

  // ---- SNAPSHOT (DirectSound buffers) --------------------------------------
  function playRing(id, ptr, len, startOff, loop) {
    var v = voices[id];
    if (!v) return;
    v.mode = 'snapshot';
    if (loop === 2) {
      // Unlock of a playing looping ring: the mixer reads the ring from
      // guest memory as it goes, so the new bytes are picked up already.
      if (v.loop && v.playing) { lateCheck(v, ptr >>> 0, len >>> 0); v.ringPtr = ptr >>> 0; v.ringLen = len >>> 0; v.refills++; }
      return;
    }
    var off = Math.max(0, Math.min(len, startOff | 0));
    off -= off % v.fb;
    v.anchors = [];
    if (loop) {
      // A looping buffer is a ring: the cursor starts at `off` and wraps.
      v.loop = true; v.ringPtr = ptr >>> 0; v.ringLen = len >>> 0; v.shot = null;
      v.shadow = new Uint8Array(len >>> 0); v.lapFrames = 0; v.refills = 0;
      v.lapSeen = 0; v.lapChanged = 0; v.streaming = false; v.wcAt = null;
      v.size = len; v.start = off; v.pos = off / v.fb;
    } else {
      // A one-shot plays off..end: copy it now (the guest may rewrite it).
      v.loop = false; v.size = len - off; v.start = off;
      var frames = Math.floor(v.size / v.fb);
      v.shot = new Float32Array(frames);
      decode(v, mem(), (ptr + off) >>> 0, frames, v.shot, 0);
      v.pos = 0;
    }
    v.playing = v.size > 0;
    counts.plays++;
    if (v.playing && live.indexOf(v) < 0) live.push(v);
    notifyStart(v, len, off, !!loop);
  }
  // A rewrite of ring bytes the mixer has already taken: the guest wrote
  // from the write cursor it was last given (play + 15 ms, the WAT's rule;
  // v.wcAt) into what the mixer has read since, so the output has the old
  // lap's bytes there instead. Counted in bytes that differ from what was
  // mixed. Holds for either cursor rule: with the heard one the mixer is
  // always a lead past that cursor; with the mix one only when it ran
  // ahead of the guest between two GetCurrentPosition calls.
  function lateCheck(v, ptr, len) {
    if (!v.shadow || v.shadow.length !== len || ptr !== v.ringPtr || !len) return;
    var fb = v.fb, fr = Math.floor(len / fb);
    var w = Math.floor(ringCursor(v) + v.freq * 0.015);   // write cursor, unwrapped frames
    if (v.wcAt != null && v.wcAt < w) w = v.wcAt;
    var m = Math.floor(v.pos);                                  // mixed through
    if (m <= w || !fr) return;
    var u8 = mem(), sh = v.shadow, n = 0, f = w % fr;
    for (var k = 0, span = Math.min(m - w, fr); k < span; k++) {
      for (var c = 0, o = f * fb; c < fb; c++, o++) if (u8[ptr + o] !== sh[o]) n++;
      if (++f === fr) f = 0;
    }
    if (n) { st.late++; st.lateBytes += n; tot.late++; tot.lateBytes += n; }
  }
  // A ring block about to be mixed that is byte for byte what was mixed
  // there one lap ago, and not silence, in a ring the guest streams into:
  // the guest has not refilled it yet (a stale read, heard as a repeat of
  // the old lap). "Streams into" = some block of the last lap changed; a
  // looped sample the guest Unlocks but never changes (NFS III's second
  // ring) is all "stale" and means nothing. A diagnostic: late rewrites
  // are the direct evidence.
  function staleCheck(v, u8, rp, fr, i0, n) {
    var sh = v.shadow, fb = v.fb, same = 0, quiet = true;
    for (var j = 0, x = i0 % fr; j < n; j++) {
      var o = x * fb, eq = true;
      for (var c = 0; c < fb; c++) {
        var b = u8[rp + o + c];
        if (b !== sh[o + c]) eq = false;
        if (b !== 0 && !(v.bits === 8 && b === 128)) quiet = false;
      }
      if (eq) same++;
      if (++x === fr) x = 0;
    }
    var old = same * 2 > n;
    if (!old) v.lapChanged++;
    v.lapSeen += n;
    if (v.lapSeen >= fr) { v.streaming = v.lapChanged > 0; v.lapSeen = 0; v.lapChanged = 0; }
    if (!v.streaming) return;
    tot.ringBlocks++;
    if (!quiet && old) { st.stale++; tot.stale++; }
  }
  function isPlaying(id) {
    notifyPump();
    var v = voices[id];
    if (!v) return 0;
    if (v.notify && v.notify.active) return 1;
    if (v.mode === 'snapshot') {
      if (!v.playing) return 0;
      if (v.loop) return 1;
      // A one-shot retires on the output clock, once its last frame is heard.
      if (Math.floor(srcAt(v, played())) * v.fb < v.size) return 1;
      v.playing = false;
      return 0;
    }
    return v.len > 0 && srcAt(v, played()) < v.base + v.len ? 1 : 0;
  }

  // ---- notification positions (IDirectSoundNotify) -------------------------
  function notifySet(id, ptr, count, size) {
    var v = voices[id];
    if (!v) return 0x80070057;
    notifyPump();
    if (v.playing) return 0x88780032;      // DSERR_INVALIDCALL while playing
    ptr >>>= 0; count >>>= 0; size >>>= 0;
    var u8 = mem();
    if (!size || count > 100000 || (count && (!ptr || ptr + count * 8 > u8.length))) return 0x80070057;
    var entries = [];
    for (var i = 0; i < count; i++) {
      var a = ptr + i * 8;
      var off = (u8[a] | u8[a + 1] << 8 | u8[a + 2] << 16 | u8[a + 3] << 24) >>> 0;
      var h = (u8[a + 4] | u8[a + 5] << 8 | u8[a + 6] << 16 | u8[a + 7] << 24) >>> 0;
      if (!h || (h & 0x80000000) || (off !== 0xFFFFFFFF && off >= size)) return 0x80070057;
      entries.push({ offset: off, handle: h });
    }
    v.notify = { entries: entries, size: size, active: false, last: 0, start: 0, loop: false };
    return 0;
  }
  function notifyStart(v, size, off, loop) {
    var n = v.notify;
    if (!n || !n.entries.length) return;
    n.size = size; n.start = off; n.loop = loop; n.last = off - 1; n.active = true;
  }
  function signal(h) { if (N && N.setEvent) N.setEvent(h >>> 0); }
  // Unwrapped byte position of a playing buffer, on the output clock.
  function notifyPos(v) {
    var n = v.notify, f = Math.floor(ringCursor(v)) * v.fb;
    return v.loop ? f : n.start + Math.min(n.size - n.start, f);
  }
  function notifyPump() {
    var sig = 0;
    for (var i = 0; i < live.length; i++) {
      var v = live[i], n = v.notify;
      if (!n || !n.active) continue;
      var end = Math.max(n.last, notifyPos(v));
      for (var j = 0; j < n.entries.length; j++) {
        var it = n.entries[j];
        if (it.offset === 0xFFFFFFFF) continue;
        var crossed = n.loop
          ? Math.floor((end - it.offset) / n.size) > Math.floor((n.last - it.offset) / n.size)
          : n.last < it.offset && end >= it.offset;
        if (crossed) { signal(it.handle); sig++; counts.notifies++; }
      }
      n.last = end;
      if (!n.loop && end >= n.size) {
        n.active = false; v.playing = false;
        for (j = 0; j < n.entries.length; j++) if (n.entries[j].offset === 0xFFFFFFFF) { signal(n.entries[j].handle); sig++; }
      }
    }
    return sig;
  }
  function notifyStop(v) {
    var n = v.notify;
    if (!n) return;
    var was = n.active;
    notifyPump();
    if (!was || n.active) for (var j = 0; j < n.entries.length; j++) if (n.entries[j].offset === 0xFFFFFFFF) signal(n.entries[j].handle);
    n.active = false;
  }

  // ---- WAVEHDR completion (WOM_DONE) ---------------------------------------
  function completeHeader(handle, hdrWA, h) {
    var list = headers[handle];
    if (!list || list[hdrWA] !== h) return 0;
    delete list[hdrWA];
    var u8 = mem(), a = hdrWA + 16;
    var flags = (u8[a] | u8[a + 1] << 8 | u8[a + 2] << 16 | u8[a + 3] << 24) >>> 0;
    if (!(flags & 0x10)) return 0;              // not WHDR_INQUEUE any more
    counts.womDone++;
    flags = (flags | 1) & ~0x10;                // WHDR_DONE, clear WHDR_INQUEUE
    u8[a] = flags & 255; u8[a + 1] = flags >>> 8 & 255; u8[a + 2] = flags >>> 16 & 255; u8[a + 3] = flags >>> 24 & 255;
    var r = h.reg;
    if (!r || r.retired) return 1;
    if (r.type === 5 && r.cb) signal(r.cb);
    else if (r.type === 1 && r.cb) {
      var e = o.exports();
      if (e && e.post_message_q) e.post_message_q(r.cb >>> 0, WOM_DONE, handle >>> 0, h.ga >>> 0);
    } else if (r.type === 3 && r.cb && N && N.waveCallback) {
      // CALLBACK_FUNCTION runs guest code: thread 0 calls it at its next
      // batch boundary (engine/wine/wine_threads.c), not inside an import.
      N.waveCallback(handle >>> 0, h.ga >>> 0, r.cb >>> 0, r.inst >>> 0);
    }
    return 1;
  }
  function pumpHeaders() {
    var done = 0;
    for (var hk in headers) {
      var list = headers[hk], v = voices[hk];
      if (!v || v.paused) continue;
      var pos = -1;
      for (var wk in list) {
        if (pos < 0) pos = getPos(+hk);
        var h = list[wk];
        if (pos >= h.due) done += completeHeader(+hk, +wk, h);
      }
    }
    return done;
  }
  function hasHeaders(handle) { var l = headers[handle]; for (var k in l) return true; return false; }
  function completeAll(handle) {
    var list = headers[handle], n = 0;
    if (list) for (var wk in list) n += completeHeader(handle, +wk, list[wk]);
    return n;
  }

  // ---- the mixer -----------------------------------------------------------
  function mixVoice(v, P0) {
    var step = v.freq / OUT_RATE, pos = v.pos, g = v.gain, k = 0, i, f, a, b;
    if (g <= 0 || step <= 0) return;
    var p0 = pos;
    if (v.mode === 'stream') {
      if (v.paused) return;
      var d = v.data, base = v.base, last = base + v.len - 1;
      if (!d || pos > last) return;
      for (; k < BLOCK; k++) {
        i = pos | 0;
        if (i > last) break;
        f = pos - i; a = d[i - base]; b = i < last ? d[i + 1 - base] : a;
        acc[k] += (a + (b - a) * f) * g;
        pos += step;
      }
      // Ran dry mid-block: the program did not queue its next buffer in time
      // (a guest too slow to decode), heard as a gap, not an output underrun.
      if (k < BLOCK && k > 0) { st.starved++; starvedTotal++; tot.starved++; }
      if (pos > last + 1) pos = last + 1;
    } else if (v.mode === 'snapshot' && v.playing) {
      if (!v.loop) {
        var s = v.shot, n = s ? s.length : 0;
        if (pos >= n) return;
        for (; k < BLOCK; k++) {
          i = pos | 0;
          if (i >= n) break;
          f = pos - i; a = s[i]; b = i + 1 < n ? s[i + 1] : a;
          acc[k] += (a + (b - a) * f) * g;
          pos += step;
        }
        if (pos > n) pos = n;
      } else {
        // A looping ring is read live from guest memory (the web's worklet
        // rule): what the guest's mixer wrote ahead of the cursor is heard.
        // This block's span of the ring is decoded once, wrapping, then
        // interpolated like a one-shot.
        var u8 = mem(), rp = v.ringPtr, fr = Math.floor(v.ringLen / v.fb);
        if (!fr || rp + v.ringLen > u8.length) return;
        var i0 = Math.floor(pos), need = Math.ceil(pos - i0 + BLOCK * step) + 2;
        if (tmp.length < need) tmp = new Float32Array(need * 2);
        if (v.shadow && v.refills && v.lapFrames >= fr) staleCheck(v, u8, rp, fr, i0, need - 2);
        v.lapFrames = (v.lapFrames || 0) + need - 2;
        for (var j = 0, x = i0 % fr; j < need; x = 0) {
          var run = Math.min(need - j, fr - x);
          decode(v, u8, rp + x * v.fb, run, tmp, j);
          // What this block heard of the ring, for the late-write check.
          if (v.shadow) v.shadow.set(u8.subarray(rp + x * v.fb, rp + (x + run) * v.fb), x * v.fb);
          j += run;
        }
        var rel = pos - i0;
        for (; k < BLOCK; k++) {
          i = rel | 0; f = rel - i; a = tmp[i];
          acc[k] += (a + (tmp[i + 1] - a) * f) * g;
          rel += step;
        }
        pos = i0 + rel;
        // Keep the unwrapped position small without changing the cursor.
        if (pos > fr * 1024) { var w = Math.floor(pos / fr) * fr; pos -= w; p0 -= w; shiftAnchors(v, w); }
      }
    } else return;
    var an = v.anchors;
    an.push({ o: P0, p: p0, e: pos, s: step });
    if (an.length > ANCHORS) an.shift();
    v.pos = pos;
  }
  function shiftAnchors(v, w) { for (var i = 0; i < v.anchors.length; i++) { v.anchors[i].p -= w; v.anchors[i].e -= w; } }
  function mixBlock() {
    var t = now(), i;
    if (live.length || (midi && midi.busy())) {
      acc.fill(0);
      for (i = 0; i < live.length; i++) mixVoice(live[i], written);
      if (midi) midi.mix(acc, written, BLOCK);
      for (i = 0; i < BLOCK; i++) {
        var s = acc[i];
        pcm16[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : (s * 32767) | 0;
      }
      quiet = false;
    } else if (!quiet) { pcm16.fill(0); quiet = true; }
    if (cap) { var room = Math.min(BLOCK, cap.buf.length - cap.n); if (room > 0) { cap.buf.set(pcm16.subarray(0, room), cap.n); cap.n += room; } }
    written += BLOCK;
    var dt = now() - t;
    st.blocks++; st.mixMs += dt; if (dt > st.mixMax) st.mixMax = dt;
    if (outOn) {
      st.writes++;
      try {
        var r = out.write(pcm);
        if (r && r.then) r.then(null, function (e) { st.writeErr++; tot.writeErr++; if (tot.writeErr < 4) log('[wine] audio: write: ' + e); });
      } catch (e) { st.writeErr++; tot.writeErr++; }
    }
  }
  // Retire voices with nothing left to play.
  function prune() {
    for (var i = live.length - 1; i >= 0; i--) {
      var v = live[i];
      // A one-shot whose last frame has been heard is done (as isPlaying).
      if (v.mode === 'snapshot' && v.playing && !v.loop && v.pos >= (v.shot ? v.shot.length : 0) &&
          Math.floor(srcAt(v, played())) * v.fb >= v.size && !(v.notify && v.notify.active)) v.playing = false;
      var idle = v.mode === 'stream' ? !v.len || (v.pos >= v.base + v.len && srcAt(v, played()) >= v.base + v.len && !hasHeaders(v.id)) : !v.playing && !(v.notify && v.notify.active);
      if (idle) live.splice(i, 1);
    }
  }

  function pump(force) {
    if (!clk.t0) return 0;
    var t = now();
    if (!force && t - lastPump < 4) return 0;
    lastPump = t;
    if (lastPumpT) {
      var gap = t - lastPumpT;
      gapEnv = Math.max(Math.min(gap, GAP_CAP_MS), gapEnv - gap * 0.001);
      if (gap > st.gapMax) st.gapMax = gap;
      if (gap > tot.gapMax) tot.gapMax = gap;
      if (gap > 40) { tot.gaps40++; if (gap > 70) { tot.gaps70++; if (gap > 150) tot.gaps150++; } }
      // app param jsprof=1 (apps/tools/wine@full/_jsprof.js): what the JS
      // thread did in that gap.
      if (gap > 70 && api.onGap) api.onGap(lastPumpT, t);
    }
    lastPumpT = t; tot.pumps++;
    var raw = rawPlayed();
    if (raw > written) {
      // Starved (or the clock jumped while JS was busy): the next block plays
      // now, so the mix restarts at the player's frame.
      var skip = Math.ceil(raw) - written;
      if (written && live.length) { st.underruns++; tot.underruns++; tot.skipped += skip; }
      // The capture is what is heard: the skipped span is silence.
      if (cap && written) { var z = Math.min(skip, cap.buf.length - cap.n); if (z > 0) { cap.buf.fill(0, cap.n, cap.n + z); cap.n += z; } }
      written = Math.ceil(raw);
    }
    // An output that pulls ahead of what it plays (Android's AAudio reports
    // `lead`) must find that much already written, plus a block of margin.
    var target = raw + leadFrames();
    while (written < target) mixBlock();
    var p = played();
    st.leadSum += written - p; st.leadN++;
    var n = pumpHeaders() + notifyPump();
    if (midi) midi.pump();
    prune();
    return n;
  }
  // How far past the output's clock the mix is kept, in frames: what the
  // output pulls ahead of it (`lead`, Android's AAudio: ~200 ms on the A142)
  // plus a margin that outlasts the JS thread's gaps between pumps: at least
  // LEAD_BLOCKS blocks, more while recent gaps were longer (gapEnv: the
  // longest recent gap, decaying 1 ms a second so it outlasts the minute
  // between rare long gaps, capped at GAP_CAP_MS). With only a block past
  // `lead`, the A142's 40-90 ms gaps (a 32 ms render, then the timer) let the
  // device drain its ring and pad with silence; the iPad's one 80-100 ms gap
  // a minute was an underrun each time. A looping ring's cursor is the mix
  // position, so a longer lead costs latency, not sync.
  function leadFrames() {
    if (o.legacyLead) return Math.max(LEAD_BLOCKS * BLOCK, (clk.lead || 0) + BLOCK);   // the old rule (A/B)
    var margin = Math.max(LEAD_BLOCKS * BLOCK, Math.ceil((gapEnv + 20) * OUT_RATE / 1000));
    return (clk.lead || 0) + margin;
  }
  // The output frame a message sent now plays at: what is heard now plus
  // the lead pump keeps, never before what has been mixed.
  function nowFrame() {
    startOut();
    var t = rawPlayed() + leadFrames();
    return Math.max(written, Math.ceil(t));
  }

  function mem() { return o.mem(); }

  var imports = {
    voice_open: function (rate, ch, bits) { return open(rate >>> 0, ch >>> 0, bits >>> 0); },
    voice_write_stream: function (id, ptr, len) { writeStream(id >>> 0, ptr >>> 0, len >>> 0); return 0; },
    voice_play_ring: function (id, ptr, len, off, loop) { playRing(id >>> 0, ptr >>> 0, len >>> 0, off >>> 0, loop | 0); return 0; },
    // Upstream's Unlock report (Dec 2026): the loop==2 refresh; the written range is not needed.
    voice_refresh_ring: function (id, ptr, len) { playRing(id >>> 0, ptr >>> 0, len >>> 0, 0, 2); return 0; },
    voice_stop: function (id) { var v = voices[id >>> 0]; if (v) stopVoice(v); return 0; },
    voice_close: function (id) {
      var v = voices[id >>> 0];
      if (v) { v.notify = null; stopVoice(v); delete voices[id >>> 0]; }
      return 0;
    },
    voice_get_pos: function (id) { notifyPump(); return getPos(id >>> 0); },
    voice_is_playing: function (id) { return isPlaying(id >>> 0); },
    voice_notify_set: function (id, ptr, count, size) { return notifySet(id >>> 0, ptr, count, size); },
    voice_set_volume_linear: function (id, vol) { var v = voices[id >>> 0]; if (v) v.gain = Math.max(0, Math.min(1, (vol >>> 0) / 65535)); },
    voice_set_volume_db: function (id, cb) {
      // DirectSound attenuation: 0 = full, -10000 = silent; 10^(cB/2000).
      var v = voices[id >>> 0];
      if (v) v.gain = Math.pow(10, Math.max(-10000, Math.min(0, cb | 0)) / 2000);
    },
    voice_set_pan: function (id, cb) { var v = voices[id >>> 0]; if (v) v.pan = Math.max(-10000, Math.min(10000, cb | 0)) / 10000; },
    voice_set_freq: function (id, hz) {
      var v = voices[id >>> 0];
      if (v) v.freq = (hz >>> 0) || v.rate;
    },
    // IDirectSound3DBuffer / Listener: stored and read back as given.
    voice_3d_set: function (id, prop, a, b, c) {
      var key = id >>> 0, s = spatial[key] || (spatial[key] = {});
      prop |= 0;
      s[prop] = a | 0;
      if ([0, 3, 8].indexOf(prop) >= 0 || (key === 0 && [6, 9].indexOf(prop) >= 0)) { s[prop + 1] = b | 0; s[prop + 2] = c | 0; }
      else if (key !== 0 && prop === 6) s[7] = b | 0;
    },
    voice_3d_get: function (id, prop) {
      var s = spatial[id >>> 0];
      if (s && s[prop | 0] !== undefined) return s[prop | 0];
      return spatialDefault(id >>> 0, prop | 0);
    },

    wave_out_open: function (rate, ch, bits, type, cb, inst) {
      var id = open(rate >>> 0, ch >>> 0, bits >>> 0);
      voices[id].mode = 'stream';
      if (regs[id]) regs[id].retired = true;
      regs[id] = { type: type | 0, cb: cb >>> 0, inst: inst >>> 0, retired: false };
      counts.waveOpens++; counts.lastWaveOut = id;
      log('[waveOut] open: ' + rate + 'Hz ' + ch + 'ch ' + bits + 'bit -> voice#' + id + ' callback type ' + type);
      return id;
    },
    wave_out_write: function (handle, ptr, len) {
      counts.waveWrites++; counts.waveBytes += len >>> 0;
      writeStream(handle >>> 0, ptr >>> 0, len >>> 0);
      return 0;
    },
    wave_out_schedule_done: function (handle, hdrWA, hdrGA, len) {
      handle >>>= 0; hdrWA >>>= 0;
      var v = voices[handle];
      if (!hdrWA) return 0;
      var list = headers[handle] || (headers[handle] = {});
      var h = list[hdrWA] = { ga: hdrGA >>> 0, due: v ? v.bytesWritten : 0, reg: regs[handle] || null, serial: ++serial };
      if (!v) completeHeader(handle, hdrWA, h);
      return 0;
    },
    wave_out_reset: function (handle) {
      handle >>>= 0;
      if (!regs[handle]) return 5;               // MMSYSERR_INVALHANDLE
      completeAll(handle);
      var v = voices[handle];
      if (v) stopVoice(v);
      return 0;
    },
    wave_out_pause: function (handle) {
      var v = voices[handle >>> 0];
      if (!v || v.mode !== 'stream') return 5;
      if (v.paused) return 0;
      v.pausedPos = getPos(handle >>> 0);
      v.paused = true;
      return 0;
    },
    wave_out_restart: function (handle) {
      var v = voices[handle >>> 0];
      if (!v || v.mode !== 'stream') return 5;
      if (!v.paused) return 0;
      // Resume from what was heard: the mixed-ahead tail plays again.
      v.paused = false;
      v.pos = Math.max(v.base, Math.floor(v.pausedPos / v.fb));
      v.anchors = [];
      if (live.indexOf(v) < 0) live.push(v);
      return 0;
    },
    wave_out_close: function (handle) {
      handle >>>= 0;
      if (!regs[handle]) return 5;
      regs[handle].retired = true;
      delete regs[handle];
      delete headers[handle];
      var v = voices[handle];
      if (v) { stopVoice(v); delete voices[handle]; }
      log('[waveOut] close voice#' + handle);
      return 0;
    },
    wave_out_get_pos: function (handle) { return getPos(handle >>> 0); },
    wave_out_set_volume: function (handle, vol) {
      var v = voices[handle >>> 0];
      if (v) v.gain = Math.max(0, Math.min(1, (vol >>> 0) / 65535));
    },
  };
  var spatial = {};
  var midi = o.midi ? WineMidi.create({
    synth: o.midi, soundfont: o.soundfont, onWant: o.onMidiWant, onBusy: o.onMidiBusy, threaded: o.threaded,
    mem: mem, exports: o.exports, native: N, log: log,
    clock: { now: nowFrame, played: played, start: startOut },
  }) : null;
  if (midi) for (var mk in midi.imports) imports[mk] = midi.imports[mk];
  // The web's _listenerSpatialDefaults / _voiceSpatialDefaults: listener
  // front (0,0,1), top (0,1,0), factors 1; a buffer's cones 360 degrees,
  // cone orientation (0,0,1), distances 1 .. 1e9.
  var f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  function fbits(x) { f32[0] = x; return u32[0] | 0; }
  function spatialDefault(id, prop) {
    if (id === 0) return prop === 8 || prop === 10 || (prop >= 12 && prop <= 14) ? fbits(1) : 0;
    if (prop === 6 || prop === 7) return 360;
    if (prop === 10 || prop === 12) return fbits(1);
    if (prop === 13) return fbits(1e9);
    return 0;
  }

  var api = {
    onGap: null,
    imports: imports,
    midi: midi,
    pump: pump,
    active: function () { return !!clk.t0; },
    playing: function () { return live.length > 0 || !!(midi && midi.busy()); },
    stats: function () {
      var lead = st.leadN ? st.leadSum / st.leadN / OUT_RATE * 1000 : 0;
      return {
        voices: Object.keys(voices).length, live: live.length,
        out: outOn ? 'pcm' : clk.t0 ? 'clock' : 'off', error: outErr,
        played: Math.round(played()), written: written, frames: clk.frames,
        leadMs: Math.round(lead * 10) / 10, underruns: st.underruns, starved: st.starved,
        blocks: st.blocks, mixMsPerBlock: st.blocks ? Math.round(st.mixMs / st.blocks * 1000) / 1000 : 0,
        mixMaxMs: st.mixMax, writes: st.writes, writeErrors: st.writeErr,
        late: st.late, lateBytes: st.lateBytes, gapMaxMs: st.gapMax, stale: st.stale,
      };
    },
    counts: counts,
    starvedTotal: function () { return starvedTotal; },
    getPos: getPos,
    totals: tot,
    // The live voices' formats and ring sizes (tests log them).
    voiceInfo: function () {
      return live.map(function (v) {
        return { id: v.id, mode: v.mode, loop: v.loop, rate: v.rate, freq: v.freq, ch: v.ch, bits: v.bits, ring: v.ringLen || v.size || 0 };
      });
    },
    resetStats: function () { st.blocks = st.mixMs = st.mixMax = st.underruns = st.starved = st.leadSum = st.leadN = st.late = st.lateBytes = st.gapMax = st.stale = 0; },
    capture: function () { return cap ? cap.buf.subarray(0, cap.n) : null; },
    close: function () {
      if (midi) midi.close();
      for (var k in voices) stopVoice(voices[k]);
      voices = {}; live = []; regs = {}; headers = {};
      if (outOn) { try { out.stop(); } catch (e) {} }
      outOn = false; clk.t0 = 0;
    },
  };
  return api;
}

// ---- the native mixer's wrapper ----------------------------------------------
function createNative(o) {
  var NA = o.nativeMix, log = o.log || function () {};
  var so = { capture: o.capture || 0, lead: o.lead || 0, cursor: o.cursor === 'heard' ? 'heard' : null,
    ahead: o.ahead === false ? 0 : 1 };
  if (o.ab) for (var k in o.ab) so[k] = o.ab[k];
  NA.start(so);
  log('[wine] audio: native mixer (engine/wine/wine_audio.c)' + (NA.output ? '' : ', no output: wall clock'));
  // The C side's numbers, at most every 20 ms (each call builds objects).
  var snap = null, snapT = 0;
  function S(force) {
    var t = Date.now();
    if (force || !snap || t - snapT > 20) { snap = NA.stats(); snapT = t; }
    return snap;
  }
  // Live views: tests keep the object and read it again later.
  function live(group, keys) {
    var x = {};
    keys.forEach(function (k) {
      Object.defineProperty(x, k, { enumerable: true, get: function () { return S()[group][k]; },
        // totals.gapMax = 0 (a test's window) resets the C side's maxima.
        set: function (val) { if (k === 'gapMax' && !val) { NA.resetStats('gap'); snap = null; } } });
    });
    return x;
  }
  var totals = live('totals', ['underruns', 'skipped', 'starved', 'late', 'lateBytes', 'writeErr', 'gapMax', 'pumps',
    'stale', 'ringBlocks', 'gaps40', 'gaps70', 'gaps150', 'phSleep', 'phLock', 'phStatus', 'phWork', 'phFire', 'lateLagMs', 'lateAgeMs', 'aheadMs']);
  var counts = live('counts', ['waveOpens', 'waveWrites', 'waveBytes', 'womDone', 'plays', 'notifies', 'lastWaveOut', 'getPos', 'unlocks']);
  var clockOf = {
    now: function () { return NA.clock().now; },
    played: function () { return NA.clock().played; },
    start: function () { NA.startOut(); },
  };
  var midi = o.midi ? WineMidi.create({
    synth: o.midi, soundfont: o.soundfont, onWant: o.onMidiWant, onBusy: o.onMidiBusy, threaded: o.threaded,
    mem: function () { return o.mem(); }, exports: o.exports, native: o.native || null, log: log,
    clock: clockOf, sink: NA,
  }) : null;
  // voice_* / wave_out_* are answered in C (gen-bind's native_audio); only
  // MIDI's imports stay in JS.
  var imports = {};
  if (midi) for (var mk in midi.imports) imports[mk] = midi.imports[mk];
  var lastPumpT = 0, closed = false;
  var api = {
    onGap: null,
    native: true,
    imports: imports,
    midi: midi,
    // Feeds MIDI ahead and retires its buffers; the PCM needs nothing from
    // here. A gap between calls is still timed for jsprof=1.
    pump: function () {
      if (closed) return 0;
      var t = Date.now();
      if (t - lastPumpT < 4) return 0;
      if (lastPumpT && t - lastPumpT > 70 && api.onGap) api.onGap(lastPumpT, t);
      lastPumpT = t;
      if (midi) {
        midi.pump();
        var s = S();
        midi.counts.energy = s.midiEnergy; midi.counts.audible = s.midiAudible; midi.counts.rendered = s.midiRendered;
      }
      return 0;
    },
    active: function () { return !closed && S().active; },
    playing: function () { return !closed && (S().playing || !!(midi && midi.busy())); },
    stats: function () {
      var s = S(true);
      return {
        voices: s.voices, live: s.live, out: s.out, error: s.error, mixer: 'native',
        played: s.played, written: s.written, frames: s.frames, leadMs: s.leadMs, latencyMs: s.latencyMs,
        outLeadMs: s.outLeadMs, underruns: s.underruns, starved: s.starved, blocks: s.blocks,
        mixMsPerBlock: s.mixMsPerBlock, mixMaxMs: s.mixMaxMs, writes: s.writes, writeErrors: s.writeErrors,
        late: s.late, lateBytes: s.lateBytes, gapMaxMs: s.gapMaxMs, stale: s.stale,
      };
    },
    counts: counts,
    totals: totals,
    starvedTotal: function () { return S().starvedTotal; },
    getPos: function (id) { return NA.getPos(id >>> 0); },
    voiceInfo: function () { return NA.voiceInfo(); },
    resetStats: function () { NA.resetStats(); snap = null; },
    capture: function () { return NA.capture(); },
    close: function () {
      if (closed) return;
      closed = true;
      if (midi) midi.close();
      NA.stop();
    },
  };
  return api;
}

module.exports = { create: create, OUT_RATE: OUT_RATE, BLOCK: BLOCK };
