// nettest -- env.http smoke test for hosts that are bringing up a network
// stack (the bare-x86 kernel: NE2000 + lwIP, docs/baremetal-berrry-os.md).
//
// Waits until env.capabilities.network is true (the bare-metal host flips
// it when DHCP binds), then fetches each URL listed one per line in
// /vibe/nettest (mk-image.sh --net-test URL ...; a line `POST URL BODY`
// posts BODY; every request carries an X-Test header), one after another, and
// shows status, bytes, ms and KB/s per URL. Every result is also logged
// (`nettest: ...`), which the bare-metal kernel puts on COM1. Boot it with
//   tools/baremetal/mk-image.sh --boot 'app.nettest@full()' --net-test URL
// A host without the capability (or with it absent: Android) starts at once.

var _urls = null, _i = 0, _busy = false, _rows = [], _t0 = 0, _done = false;

function loadUrls(env) {
  var txt = env.fs.readAbs('/vibe/nettest') || env.fs.read('nettest.txt') || '';
  return txt.split('\n').map(function(s) { return s.trim(); }).filter(function(s) { return s && s[0] !== '#'; });
}

function netReady(env) {
  var c = env.capabilities;
  return !c || c.network !== false;
}

function next(env) {
  if (_busy || _done) return;
  if (_i >= _urls.length) {
    _done = true;
    env.log('nettest: done ' + _rows.length + ' requests');
    return;
  }
  var line = _urls[_i++], url = line, opts = { headers: { 'X-Test': 'berrry' } };
  var m = /^(POST|PUT|DELETE)\s+(\S+)\s*(.*)$/.exec(line);
  if (m) { url = m[2]; opts.method = m[1]; opts.body = m[3]; }
  _busy = true;
  _t0 = Date.now();
  env.log('nettest: ' + (opts.method || 'GET') + ' ' + url);
  env.http(url, opts, function(res) {
    var ms = Date.now() - _t0;
    var bytes = res && res.body ? res.body.length : 0;
    var kbs = ms > 0 ? Math.round(bytes / 1024 * 1000 / ms) : 0;
    var row = { url: url, status: res ? res.status : 0, bytes: bytes, ms: ms, kbs: kbs,
                error: res && res.error ? String(res.error) : '', json: !!(res && res.json) };
    _rows.push(row);
    env.log('nettest: ' + url + ' status=' + row.status + ' bytes=' + bytes + ' ms=' + ms +
            ' KB/s=' + kbs + ' json=' + row.json +
            (bytes && bytes < 300 ? ' body=' + JSON.stringify(res.body) : '') +
            (isNetError(res) ? ' error=' + row.error + ' shown as "' + netErrorText(res, env) + '"' : ''));
    _busy = false;
    next(env);
  });
}

module.exports = {
  name: 'app.nettest',
  params: {},

  init(env) {
    _urls = loadUrls(env);
    env.log('nettest: ' + _urls.length + ' urls, network=' + netReady(env));
    env.timer(500);
  },

  onInput(events, env) {
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (ev.hit === 'back_btn' || ev.key === 'Escape') { env.back(); return claimed(); }
      if (ev.hit === 'rerun') { _i = 0; _rows = []; _done = false; next(env); return true; }
    }
    return false;
  },

  render(ctx, env) {
    if (!_busy && !_done && netReady(env)) next(env);
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'Net test');
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    var c = env.capabilities;
    ctx.fillText('network: ' + (c ? String(c.network) : '(no capabilities: Android)'), PAD, y + 8);
    y += 40;
    ctx.setFont(FONT.small);
    for (var i = 0; i < _rows.length; i++) {
      var r = _rows[i];
      ctx.fillText(r.url, PAD, y, env.w - 2 * PAD);
      y += 20;
      ctx.fillText(r.error ? ('error: ' + r.error) :
        (r.status + '  ' + r.bytes + ' B  ' + r.ms + ' ms  ' + r.kbs + ' KB/s' + (r.json ? '  json' : '')), PAD + 16, y, env.w - 2 * PAD - 16);
      y += 28;
    }
    if (_busy) ctx.fillText('fetching ' + _urls[_i - 1] + ' ...', PAD, y, env.w - 2 * PAD);
    else if (!netReady(env)) ctx.fillText('waiting for the network (DHCP) ...', PAD, y);
    else if (!_urls.length) ctx.fillText('no URLs: write them to /vibe/nettest', PAD, y);
    if (_done) drawButton(ctx, env, 'Run again', PAD, env.h - 80, 200, 60, 'rerun');
  }
};
