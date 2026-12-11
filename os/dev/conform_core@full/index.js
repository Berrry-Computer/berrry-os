// Web conformance micro-fixture for the "env core" tier (docs/web-berrry-os.md
// W2): env.fs, env.state/cache/cacheShared/scratch, env.timeout/timer, child
// instances keyed by params, env.close, env.navigate/back. Every result lands
// on screen and in env.state so both hosts' traces must agree call for call.
// Taps: fs, mem, tmo, kids (toggle the child pair), closeB, push, back.
module.exports = {
  init(env) {
    initState(env, { log: [], ticks: 0, kids: true, depth: (env.params && env.params.d) || 0 });
    env.state.log = [];
    env.cacheShared('conform_seen', (env.cacheShared('conform_seen') || 0) + 1);
  },
  note(env, s) {
    var l = env.state.log;
    l.push(s);
    while (l.length > 14) l.shift();
  },
  fsProbe(env) {
    var fs = env.fs, n = this.note.bind(this, env);
    n('write=' + fs.write('conform/a.txt', 'héllo\nworld\n'));
    n('write2=' + fs.write('conform/b.json', JSON.stringify({ k: [1, 2] })));
    n('read=' + JSON.stringify(fs.read('conform/a.txt')));
    n('head=' + JSON.stringify(fs.readHead('conform/a.txt', 2)) + ' tail=' + JSON.stringify(fs.readTail('conform/a.txt', 6)));
    var st = fs.stat('conform/a.txt');
    n('stat=' + (st && st.size) + ',' + (st && st.isDir) + ' dir=' + JSON.stringify((fs.stat('conform') || {}).isDir));
    n('ls=' + JSON.stringify((fs.readDir('conform') || []).sort()));
    n('lss=' + JSON.stringify((fs.readDirStat('conform') || []).map(function (e) { return e.name + ':' + e.size; }).sort()));
    var b = fs.readBytes('conform/a.txt');
    n('bytes=' + (b && b.length) + ' wb=' + fs.writeBytes('conform/c.bin', new Uint8Array([1, 2, 255])));
    n('unlink=' + fs.unlink('conform/b.json') + ' again=' + fs.unlink('conform/b.json') + ' missing=' + fs.read('conform/b.json'));
    n('escape=' + fs.write('../x.txt', 'no') + ' abs=' + JSON.stringify(fs.read(VIBE_DATA + '/conform/a.txt')));
    n('after=' + JSON.stringify(fs.readDirStat('conform')));
  },
  memProbe(env) {
    var n = this.note.bind(this, env);
    env.cache('k', { a: 1 });
    env.scratch('s', 5);
    n('cache=' + JSON.stringify(env.cache('k')) + ' all=' + JSON.stringify(env.cache()));
    env.cache('k', null);
    n('cache_del=' + JSON.stringify(env.cache('k')));
    n('scratch=' + env.scratch('s') + ' shared=' + env.cacheShared('conform_seen'));
    env.state.mem = (env.state.mem || 0) + 1;
  },
  onInput(events, env) {
    var s = env.state, rep = false;
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit === 'fs') { this.fsProbe(env); rep = true; }
      else if (hit === 'mem') { this.memProbe(env); rep = true; }
      else if (hit === 'tmo') { env.timeout(300); this.note(env, 'timeout armed'); rep = true; }
      else if (hit === 'tmr') { env.timer(250); s.timerOn = true; this.note(env, 'timer 250'); rep = true; }
      else if (hit === 'stop') { env.cancelTimers(); s.timerOn = false; this.note(env, 'cancel'); rep = true; }
      else if (hit === 'kids') { s.kids = !s.kids; rep = true; }
      else if (hit === 'closeB') { env.close('app.conform_child@full()', { tag: 'B' }); this.note(env, 'closed B'); rep = true; }
      else if (hit === 'push') env.navigate('app.conform_core@full()', { d: s.depth + 1 });
      else if (hit === 'back') env.back();
    }
    return rep;
  },
  render(ctx, env) {
    var s = env.state;
    s.ticks++;
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var y = drawHeader(ctx, env, 'core d=' + s.depth + ' t=' + s.ticks);
    var ids = ['fs', 'mem', 'tmo', 'tmr', 'stop', 'kids', 'closeB', 'push', 'back'];
    var bw = Math.floor((env.w - PAD * 2) / 5);
    for (var i = 0; i < ids.length; i++) {
      drawButton(ctx, env, ids[i], PAD + (i % 5) * bw, y + 6 + Math.floor(i / 5) * 56, bw - 6, 50, ids[i]);
    }
    y += 6 + 2 * 56 + 6;
    if (s.kids) {
      env.render('app.conform_child@full()', { x: PAD, y: y, w: env.w - PAD * 2, h: 40, embedded: true, params: { tag: 'A' } });
      env.render('app.conform_child@full()', { x: PAD, y: y + 46, w: env.w - PAD * 2, h: 40, embedded: true, params: { tag: 'B' } });
    }
    y += 96;
    ctx.setFont(FONT.small);
    for (var j = 0; j < s.log.length; j++) ctx.fillText(s.log[j], PAD, y + j * 20, env.w - PAD * 2);
  },
  tick(env) { return true; },
};
