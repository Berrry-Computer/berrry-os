// app.shakeedit@full -- confirm screen for shake-to-edit (docs/shake-to-edit.md).
//
// service.shake pushes this with params {spec, dir} instead of starting an
// agent session straight away: a shake in a pocket or a bumpy ride should not
// spawn a session. The user can type what to change, then Edit (writes the
// .agent-handoff.json the terminal consumes) or Cancel / Back.

var AGENTS = require('./_agents.js');

var AGENT_HANDOFF = '.agent-handoff.json';

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function provider(env) { return AGENTS.defaultProvider(env); }
function providerLabel(p) { return p === 'codex' ? 'Codex' : (p === 'fx' ? 'Fx' : 'Claude'); }

function start(env) {
  var p = env.params || {};
  var prov = provider(env);
  var ask = String(env.state.draft || '').trim();
  env.fs.write(AGENT_HANDOFF, JSON.stringify({
    provider: prov,
    action: 'new',
    sessionId: prov === 'claude' ? uuid() : '',
    prompt: 'Edit the Berrry app ' + p.spec + ' (source: ' + p.dir + '/). ' +
            (ask ? 'Change: ' + ask : 'Read it, then ask me what to change.'),
    cwd: AGENTS.agentCwd(env, prov),
    ts: Date.now()
  }));
  env.log('shakeedit: edit ' + p.spec + ' -> ' + p.dir);
  env.state.draft = '';
  env.back();
  env.navigate('app.terminal@full()');
}

module.exports = {
  name: 'app.shakeedit',

  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      var hit = (env.input || {}).hit;
      // Shown as a preview (pager deck, modal): buttons must not pop the host
      // or start a real session.
      if (env.embedded && (hit === 'edit' || hit === 'cancel')) return false;
      if (hit === 'edit') { start(env); return true; }
      if (hit === 'cancel') { env.state.draft = ''; env.back(); return true; }
      var f = fieldInput(env, env.state, 'draft', { id: 'fld', focused: !env.embedded || hasFocus(env) });
      if (f.submitted) { start(env); return true; }
      return f.repaint;
    });
  },

  render: function(ctx, env) {
    var p = env.params || {};
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, 'Edit this app?') + GAP;
    if (env.embedded) {   // no header chrome: keep the question on screen
      ctx.setColor('#000000');
      ctx.setFont(FONT.title, 'bold');
      ctx.fillText('Edit this app?', PAD, y);
      y += FONT.title + PAD;
    }

    ctx.setColor('#000000');
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(p.spec || '?', PAD, y, W - PAD * 2);
    y += FONT.body + GAP;
    ctx.setFont(FONT.small);
    ctx.fillText(p.dir || '', PAD, y, W - PAD * 2);
    y += FONT.small + PAD;

    ctx.setFont(FONT.body);
    var lines = wrapText(ctx, 'Start a ' + providerLabel(provider(env)) +
      ' session on this app. Say what to change, or leave it empty and the agent will ask.', W - PAD * 2);
    for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], PAD, y); y += FONT.body + 6; }
    y += GAP;

    var bh = uiTouchSize(env, 56, { min: 56, max: 96 });
    inputField(ctx, env, env.state, 'draft', {
      id: 'fld', managed: true, x: PAD, y: y, w: W - PAD * 2, h: bh,
      focused: !env.embedded || hasFocus(env), placeholder: 'What to change? (optional)'
    });
    y += bh + PAD;

    var bw = Math.floor((W - PAD * 2 - GAP) / 2);
    drawButton(ctx, env, 'Cancel', PAD, y, bw, bh, 'cancel');
    drawButton(ctx, env, 'Edit', PAD + bw + GAP, y, bw, bh, 'edit', { filled: true });
  }
};
