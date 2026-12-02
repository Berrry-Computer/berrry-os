// SF-mon — a tiny Pokemon-style battle game skinned on the SF AI scene.
// Pick a fighter, then brawl through a gauntlet of SF AI NPCs. Turn-based,
// tap-driven, e-ink friendly (no animation). Types form a 5-cycle:
//   Hype > Safety > Compute > Open > Capital > Hype  (super=2x, weak=0.5x)

var TYPES = ['Hype', 'Safety', 'Compute', 'Open', 'Capital'];
// beats[T] = the type T is super-effective against.
var BEATS = { Hype: 'Safety', Safety: 'Compute', Compute: 'Open', Open: 'Capital', Capital: 'Hype' };

function typeMult(atk, def) {
  if (BEATS[atk] === def) return 2;      // super effective
  if (BEATS[def] === atk) return 0.5;    // not very effective
  return 1;
}

// --- roster (playable) ---
// glyph: symbolic feature drawn above the body. hp + moves define the mon.
var ROSTER = [
  { name: 'Clauditto', type: 'Safety', glyph: 'shield', hp: 120, quip: 'Happy to help!',
    moves: [ ['Constitutional Slam','Safety',34], ['Long Context','Compute',26], ['Polite Refusal','Safety',22], ['Artifact','Open',24] ] },
  { name: 'Sammon', type: 'Hype', glyph: 'rocket', hp: 110, quip: 'We are shipping.',
    moves: [ ['Ship It','Hype',30], ['Funding Round','Capital',28], ['Demo Day','Hype',24], ['Blog Post','Open',20] ] },
  { name: 'Grokzilla', type: 'Hype', glyph: 'rocket', hp: 115, quip: 'Based.',
    moves: [ ['Based Take','Hype',32], ['Meme Blast','Hype',26], ['Reply Guy','Capital',22], ['Real-Time','Compute',24] ] },
  { name: 'Geminaut', type: 'Compute', glyph: 'chip', hp: 125, quip: 'TPUs go brrr.',
    moves: [ ['TPU Barrage','Compute',34], ['Multimodal','Compute',26], ['Long Window','Open',22], ['Deep Pockets','Capital',24] ] },
  { name: 'Llamarch', type: 'Open', glyph: 'code', hp: 118, quip: 'Weights are free.',
    moves: [ ['Open Weights','Open',32], ['Fine-Tune','Open',26], ['Torch Rush','Compute',24], ['Ad Money','Capital',22] ] },
  { name: 'Mistraleon', type: 'Open', glyph: 'code', hp: 108, quip: 'Le Chat.',
    moves: [ ['Le Chat Pounce','Open',30], ['MoE Swarm','Compute',28], ['EU Grant','Capital',22], ['Le Hype','Hype',24] ] }
];

// --- gauntlet (opponents), in order ---
var GAUNTLET = [
  { name: 'E/acc Sprite', type: 'Hype', glyph: 'rocket', hp: 90, quip: 'Accelerate!',
    moves: [ ['Doom Loop','Hype',26], ['Manifesto','Hype',22], ['VC DM','Capital',20] ] },
  { name: 'Doomer', type: 'Safety', glyph: 'shield', hp: 100, quip: 'p(doom) rising.',
    moves: [ ['P(doom)','Safety',28], ['Pause Letter','Safety',24], ['Eval Trap','Compute',20] ] },
  { name: 'GPU Wyrm', type: 'Compute', glyph: 'chip', hp: 120, quip: 'Need more H100s.',
    moves: [ ['H100 Bite','Compute',30], ['CUDA Coil','Compute',26], ['Scalping','Capital',24] ] },
  { name: 'VC Raptor', type: 'Capital', glyph: 'coin', hp: 110, quip: 'Just wire it.',
    moves: [ ['Term Sheet','Capital',30], ['Down Round','Capital',26], ['Board Seat','Hype',22] ] },
  { name: 'The Recruiter', type: 'Capital', glyph: 'coin', hp: 130, quip: 'Comp is uncapped.',
    moves: [ ['Signing Bonus','Capital',32], ['Poach','Capital',28], ['Equity Cliff','Safety',24] ] }
];

// ---------- drawing ----------

function hpBar(ctx, x, y, w, cur, max) {
  var h = 14;
  ctx.setColor('#000000');
  ctx.setLineWidth(2);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  var frac = Math.max(0, Math.min(1, cur / max));
  var iw = Math.floor((w - 4) * frac);
  if (iw > 0) ctx.fillRect(x + 2, y + 2, iw, h - 4);
}

// A small procedural creature inside box (bx,by,bw,bh). Body + eyes + a
// type-feature glyph above the head. Facing 'l' or 'r' just mirrors the eyes.
function drawMon(ctx, mon, bx, by, bw, bh, opts) {
  ctx.setColor('#000000');
  if (!opts || opts.border !== false) {
    ctx.setLineWidth(2);
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineWidth(1);
  }

  var cx = bx + bw / 2;
  var bodyR = Math.min(bw, bh) * 0.28;
  var cy = by + bh * 0.62;

  // feature glyph above head (kept inside the box)
  var gy = by + bh * 0.22, gs = bodyR * 0.78;
  drawGlyph(ctx, mon.glyph, cx, gy, gs);

  // body
  ctx.fillCircle(cx, cy, bodyR);
  // white eyes
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(cx - bodyR * 0.42, cy - bodyR * 0.15, bodyR * 0.22);
  ctx.fillCircle(cx + bodyR * 0.42, cy - bodyR * 0.15, bodyR * 0.22);
  ctx.setColor('#000000');
  ctx.fillCircle(cx - bodyR * 0.42, cy - bodyR * 0.15, bodyR * 0.09);
  ctx.fillCircle(cx + bodyR * 0.42, cy - bodyR * 0.15, bodyR * 0.09);
  // little feet
  ctx.fillRect(cx - bodyR * 0.6, cy + bodyR * 0.75, bodyR * 0.4, bodyR * 0.35);
  ctx.fillRect(cx + bodyR * 0.2, cy + bodyR * 0.75, bodyR * 0.4, bodyR * 0.35);
}

function drawGlyph(ctx, kind, cx, cy, s) {
  ctx.setColor('#000000');
  ctx.setLineWidth(2);
  if (kind === 'rocket') {
    ctx.fillPolygon([cx, cy - s, cx - s * 0.5, cy + s * 0.4, cx + s * 0.5, cy + s * 0.4]);
    ctx.fillRect(cx - s * 0.18, cy + s * 0.4, s * 0.36, s * 0.35);
  } else if (kind === 'shield') {
    ctx.fillPolygon([cx, cy - s, cx + s * 0.8, cy - s * 0.5, cx + s * 0.55, cy + s * 0.7,
                     cx, cy + s, cx - s * 0.55, cy + s * 0.7, cx - s * 0.8, cy - s * 0.5]);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - s * 0.08, cy - s * 0.5, s * 0.16, s);
    ctx.fillRect(cx - s * 0.4, cy - s * 0.08, s * 0.8, s * 0.16);
  } else if (kind === 'chip') {
    ctx.strokeRect(cx - s * 0.7, cy - s * 0.7, s * 1.4, s * 1.4);
    for (var i = -1; i <= 1; i++) {
      ctx.drawLine(cx + i * s * 0.5, cy - s * 0.7, cx + i * s * 0.5, cy - s * 1.0);
      ctx.drawLine(cx + i * s * 0.5, cy + s * 0.7, cx + i * s * 0.5, cy + s * 1.0);
      ctx.drawLine(cx - s * 0.7, cy + i * s * 0.5, cx - s * 1.0, cy + i * s * 0.5);
      ctx.drawLine(cx + s * 0.7, cy + i * s * 0.5, cx + s * 1.0, cy + i * s * 0.5);
    }
    ctx.fillRect(cx - s * 0.25, cy - s * 0.25, s * 0.5, s * 0.5);
  } else if (kind === 'coin') {
    ctx.fillCircle(cx, cy, s * 0.85);
    ctx.setColor('#FFFFFF');
    ctx.setFont(Math.max(14, Math.floor(s * 1.1)));
    var m = ctx.measureText('$');
    ctx.fillText('$', cx - m.width / 2, cy - m.height / 2);
  } else if (kind === 'code') {
    ctx.setFont(Math.max(14, Math.floor(s * 1.3)));
    var t = '</>';
    var mm = ctx.measureText(t);
    ctx.fillText(t, cx - mm.width / 2, cy - mm.height / 2);
  }
  ctx.setLineWidth(1);
}

// ---------- combat ----------

function rand(env) {
  // small variance; Math.random is fine inside widget JS
  return 0.85 + Math.random() * 0.15;
}

function attack(env, atkMon, defMon, move) {
  var mult = typeMult(move[1], defMon.type);
  var dmg = Math.round(move[2] * mult * rand(env));
  return { dmg: dmg, mult: mult };
}

// ---------- screens ----------

function startBattle(env, rosterIdx) {
  var s = env.state;
  s.screen = 'battle';
  s.pick = rosterIdx;
  s.stage = 0;
  s.pHP = ROSTER[rosterIdx].hp;
  s.eHP = GAUNTLET[0].hp;
  s.log = ROSTER[rosterIdx].name + ' enters the ring vs ' + GAUNTLET[0].name + '!';
  s.busy = false;
}

module.exports = {
  name: 'app.sfmon',
  params: {},

  init: function (env) {
    initState(env, { screen: 'select', pick: 0, stage: 0, pHP: 0, eHP: 0, log: '', busy: false });
  },

  // Input lives here; render() is draw-only. A move fired from render would
  // replay the whole turn on any repaint.
  onInput: function (events, env) {
    var self = this;
    return eachInputEvent(env, events, function (env) {
      var s = env.state;
      if (handleBack(env)) return true;
      var hit = env.input.hit;

      if (s.screen === 'select') {
        var idx = -1;
        if (hit && hit.indexOf('pick:') === 0) idx = parseInt(hit.slice(5), 10);
        if (idx < 0) {
          // Geometric fallback kept from the render-time version; render
          // publishes the card rects it just drew.
          var rects = env.cache('_pickRects') || [];
          for (var i = 0; i < rects.length; i++) {
            var r = rects[i];
            if (tapped(env, r[0], r[1], r[2], r[3])) { idx = i; break; }
          }
        }
        if (idx >= 0 && idx < ROSTER.length) { startBattle(env, idx); return true; }
        return false;
      }

      if (s.screen === 'win' || s.screen === 'lose') {
        if (hit === 'again') { s.screen = 'select'; return true; }
        return false;
      }

      if (hit && hit.indexOf('mv:') === 0) {
        var m = parseInt(hit.slice(3), 10);
        if (m >= 0 && m < 4 && ROSTER[s.pick].moves[m]) { self.doTurn(env, m); return true; }
      }
      return false;
    });
  },

  // Retained tree (uiTreeMode): the header card over one screen card (the
  // fighter grid, the battle or the end screen) that repaints when the game
  // or a press changes it. Without a layer engine render() paints the same
  // tree.
  layout: function (env) { return uiTreeMode(env) ? this.tree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, this.tree(env));
  },

  tree: function (env) {
    var self = this, s = env.state;
    var W = env.w, H = env.h;
    var title = s.screen === 'select' ? 'SF-mon'
      : s.screen === 'win' ? 'Victory'
      : s.screen === 'lose' ? 'Defeat'
      : 'Gym ' + (s.stage + 1) + '/' + GAUNTLET.length;
    var y = uiHeaderHeight(env);
    var t = env.input && env.input.touch;  // lint-render-input: allow
    // The card spans the whole screen (under the header card) so its pixels
    // land exactly as the frame drew them: the drawing here is full of
    // fractional coordinates, which a layer at a nonzero offset rounds.
    var screen = ui.canvas({
      key: 'screen', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, y, s.screen, s.pick, s.stage, s.pHP, s.eHP, s.log, t && t.down ? [t.downX, t.downY] : null],
      transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(0, 0, W, H);
        ctx.setColor('#000000');
        if (s.screen === 'select') self.renderSelect(ctx, env, y);
        else if (s.screen === 'win') self.renderEnd(ctx, env, true, y);
        else if (s.screen === 'lose') self.renderEnd(ctx, env, false, y);
        else self.renderBattle(ctx, env, y);
      }
    }).enter({ opacity: 1, scale: 1 });
    return ui.zstack({ key: 'sfmon' }, [ui.header(env, title), screen]);
  },

  renderSelect: function (ctx, env, headerY) {
    var W = env.w, H = env.h, pad = PAD;
    var top = sectionLabel(ctx, env, 'Choose your fighter', headerY);

    // 2-column grid via layoutX; rows sized to fill remaining height.
    var COLS = 2, rows = Math.ceil(ROSTER.length / COLS);
    var cols = layoutX(pad, W - pad * 2).cols(COLS, GAP);
    var ch = Math.floor((H - top - pad - GAP * (rows - 1)) / rows);
    var textH = FONT.body + 4 + FONT.small + 4;              // two lines
    var rects = [];

    for (var i = 0; i < ROSTER.length; i++) {
      var mon = ROSTER[i];
      var col = cols[i % COLS], r = Math.floor(i / COLS);
      var x = col.x, cw = col.w, cy = top + r * (ch + GAP);
      var pressed = pressing(env, x, cy, cw, ch);

      // card frame (invert on press for tap feedback)
      ctx.setColor('#000000');
      ctx.setLineWidth(uiLine(env, 2));
      if (pressed) ctx.fillRect(x, cy, cw, ch); else ctx.strokeRect(x, cy, cw, ch);
      ctx.setLineWidth(1);
      if (pressed) ctx.setColor('#FFFFFF');

      // sprite (borderless), centered in the space above the text
      var sprite = Math.min(cw - GAP * 4, ch - GAP * 3 - textH);
      var sx = x + Math.floor((cw - sprite) / 2), sy = cy + GAP;
      drawMon(ctx, mon, sx, sy, sprite, sprite, { border: false });

      // name + "Type (HP nn)" centered under the sprite via a layoutY cursor
      var body = layoutY(sy + sprite + GAP);
      ctx.setFont(FONT.body, 'bold');
      body.text(ctx, mon.name, { center: cw, x: x, gap: 4 });
      ctx.setFont(FONT.small);
      body.text(ctx, mon.type + ' (HP ' + mon.hp + ')', { center: cw, x: x });

      if (pressed) ctx.setColor('#000000');
      registerHitZone(env, x, cy, cw, ch, 'pick:' + i);
      rects.push([x, cy, cw, ch]);
    }
    env.cache('_pickRects', rects);
  },

  renderBattle: function (ctx, env, y) {
    var s = env.state;
    var W = env.w, H = env.h, pad = PAD;
    var me = ROSTER[s.pick], foe = GAUNTLET[s.stage];

    ctx.setColor('#000000');

    // Enemy panel (top): name + hp left, sprite right
    var panelH = Math.floor((H - y - pad) * 0.30);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(foe.name, pad, y + 6);
    ctx.setFont(FONT.small);
    ctx.fillText(foe.type, pad, y + 6 + FONT.body + 2);
    hpBar(ctx, pad, y + 6 + FONT.body + 2 + FONT.small + 6, W * 0.5, s.eHP, foe.hp);
    drawMon(ctx, foe, W - pad - panelH, y, panelH, panelH);

    // Player panel (mirror): sprite left, name+hp right
    var py = y + panelH + GAP;
    drawMon(ctx, me, pad, py, panelH, panelH);
    var infoX = pad + panelH + GAP;
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(me.name, infoX, py + 6);
    ctx.setFont(FONT.small);
    ctx.fillText(me.type, infoX, py + 6 + FONT.body + 2);
    hpBar(ctx, infoX, py + 6 + FONT.body + 2 + FONT.small + 6, W - infoX - pad, s.pHP, me.hp);

    // Log box
    var logY = py + panelH + GAP;
    var logH = FONT.small * 2 + GAP;
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(pad, logY, W - pad * 2, logH);
    ctx.setLineWidth(1);
    ctx.setFont(FONT.small);
    var lines = wrapText(ctx, s.log || '', W - pad * 2 - GAP);
    for (var li = 0; li < Math.min(2, lines.length); li++) {
      ctx.fillText(lines[li], pad + GAP / 2, logY + GAP / 2 + li * (FONT.small + 2));
    }

    // Move menu: 2x2 grid at bottom
    var menuTop = logY + logH + GAP;
    var menuH = H - menuTop - pad;
    var mCols = 2, mRows = 2;
    var mbw = Math.floor((W - pad * 2 - GAP) / mCols);
    var mbh = Math.floor((menuH - GAP) / mRows);
    ctx.setFont(FONT.small);
    for (var m = 0; m < 4; m++) {
      var mv = me.moves[m];
      if (!mv) continue;
      var mc = m % mCols, mr = Math.floor(m / mCols);
      var mx = pad + mc * (mbw + GAP), myy = menuTop + mr * (mbh + GAP);
      drawButton(ctx, env, mv[0], mx, myy, mbw, mbh, 'mv:' + m, { size: FONT.body });
    }
  },

  doTurn: function (env, moveIdx) {
    var s = env.state;
    var me = ROSTER[s.pick], foe = GAUNTLET[s.stage];
    var mv = me.moves[moveIdx];

    // Player strikes
    var a = attack(env, me, foe, mv);
    s.eHP = Math.max(0, s.eHP - a.dmg);
    var msg = me.name + ' used ' + mv[0] + '! (-' + a.dmg + ')';
    if (a.mult > 1) msg += ' Super effective!';
    else if (a.mult < 1) msg += ' Not very effective.';

    if (s.eHP <= 0) {
      // advance gauntlet
      if (s.stage + 1 >= GAUNTLET.length) {
        s.log = foe.name + ' fainted! You cleared the SF gauntlet. GG.';
        s.screen = 'win';
        return;
      }
      s.stage += 1;
      s.eHP = GAUNTLET[s.stage].hp;
      s.log = foe.name + ' fainted! Next up: ' + GAUNTLET[s.stage].name + ' — "' + GAUNTLET[s.stage].quip + '"';
      return;
    }

    // Enemy retaliates with a random move
    var emv = foe.moves[Math.floor(Math.random() * foe.moves.length)];
    var b = attack(env, foe, me, emv);
    s.pHP = Math.max(0, s.pHP - b.dmg);
    msg += '  ' + foe.name + ' used ' + emv[0] + '! (-' + b.dmg + ')';
    if (b.mult > 1) msg += ' Super effective!';

    if (s.pHP <= 0) {
      s.log = me.name + ' fainted! ' + foe.name + ' wins. VC funding withdrawn.';
      s.screen = 'lose';
      return;
    }
    s.log = msg;
  },

  renderEnd: function (ctx, env, won, y) {
    var W = env.w, H = env.h, pad = PAD;
    ctx.setColor('#000000');
    ctx.setFont(FONT.title, 'bold');
    centerText(ctx, won ? 'You dominated the round.' : 'You got acqui-hired.', H * 0.33, W);
    ctx.setFont(FONT.small);
    var lines = wrapText(ctx, env.state.log || '', W - pad * 2);
    for (var i = 0; i < lines.length; i++) centerText(ctx, lines[i], H * 0.33 + FONT.title + GAP + i * (FONT.small + 4), W);

    var bw = Math.min(240, W - pad * 2), bx = (W - bw) / 2, by = H * 0.62;
    drawButton(ctx, env, 'Play again', bx, by, bw, 56, 'again', { filled: true, size: FONT.body });
  }
};
