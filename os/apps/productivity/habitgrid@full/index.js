// app.habitgrid@full -- example of a custom widget whose data lives in a
// spreadsheet (lib/_sheetdb.js). One row per check-in: Date | Habit | Done.
// The widget draws the last 7 days per habit; a tap toggles that day's row.
// Open the same file in Sheets, or let an agent add rows: it is just a sheet.
// Params: sheet (default office/Habits.csv; any .csv or 'x.xlsx#Sheet').

var DB = require('_sheetdb');

var U = 1;
function u(n) { return Math.round(n * U); }

function sheet(env) { return (env.params && env.params.sheet) || 'office/Habits.csv'; }
function db(env) { return DB.open(env, sheet(env), { columns: ['Date', 'Habit', 'Done'] }); }

function iso(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function days() { var out = [], t = new Date(); for (var i = 6; i >= 0; i--) { var d = new Date(t.getFullYear(), t.getMonth(), t.getDate() - i); out.push(d); } return out; }

function habits(d) {
  var seen = [], rows = d.rows();
  rows.forEach(function (r) { if (r.Habit && seen.indexOf(r.Habit) < 0) seen.push(r.Habit); });
  return seen;
}

function done(d, habit, date) { var r = d.find({ Habit: habit, Date: date }); return !!(r && r.Done); }

function streak(d, habit) {
  var n = 0, t = new Date();
  for (var i = 0; i < 366; i++) {
    var day = iso(new Date(t.getFullYear(), t.getMonth(), t.getDate() - i));
    if (done(d, habit, day)) n++; else if (i > 0) break;
  }
  return n;
}

module.exports = {
  init: function (env) { env.state.adding = false; env.state.draft = ''; },

  onInput: function (events, env) {
    U = Math.max(1, FONT.body / 18);
    return eachInputEvent(env, events, function (env) {
      var s = env.state, inp = env.input || {}, hit = inp.hit, d = db(env);
      if (s.adding) {
        if (hit === 'cancel' || inp.key === 'Escape') { s.adding = false; s.focus = null; return claimed(); }
        var f = fieldInput(env, s, 'draft', { id: 'name', focused: true });
        if (f.submitted || hit === 'ok') {
          var name = String(s.draft || '').trim();
          if (name && !d.find({ Habit: name })) d.add({ Date: iso(new Date()), Habit: name, Done: false });
          s.adding = false; s.draft = ''; s.focus = null;
          return claimed();
        }
        return f.changed ? claimed() : false;
      }
      if (hit === 'add') { s.adding = true; s.draft = ''; s.focus = 'name'; return claimed(); }
      if (hit && hit.indexOf('t:') === 0) {
        var p = hit.slice(2).split('|'), habit = p[0], date = p[1], r = d.find({ Habit: habit, Date: date });
        if (r) d.update({ Habit: habit, Date: date }, { Done: !r.Done });
        else d.add({ Date: date, Habit: habit, Done: true });
        return claimed();
      }
      return false;
    });
  },

  render: function (ctx, env) {
    U = Math.max(1, FONT.body / 18);
    var s = env.state, W = env.w, d;
    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, 'Habits', { actions: [{ label: '+ Habit', id: 'add' }] }) + PAD;
    try { d = db(env); d.fresh(); }
    catch (e) { drawEmptyState(ctx, env, y, { title: 'Cannot open the sheet', body: String(e.message || e) }); return; }
    var hs = habits(d), ds = days(), nameW = Math.round(W * 0.3), cw = (W - PAD * 2 - nameW) / 7, rowH = u(64);
    // The day header only over a grid: with no habits it sat on the empty state.
    if (hs.length) {
      ctx.setFont(FONT.small, 'bold');
      ds.forEach(function (dd, i) {
        var t = 'SMTWTFS'[dd.getDay()] + dd.getDate();
        ctx.fillText(t, PAD + nameW + i * cw + (cw - ctx.measureText(t).width) / 2, y);
      });
      y += FONT.small + GAP * 2;
    }
    if (!hs.length) drawEmptyState(ctx, env, y, { title: 'No habits yet', body: 'Tap + Habit. Every check-in is a row in ' + sheet(env) + '.', action: { label: '+ Habit', id: 'add' } });
    hs.forEach(function (h) {
      if (y + rowH > env.h - u(60)) return;
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(h, PAD, y + u(8), nameW - GAP);
      ctx.setFont(FONT.small); ctx.fillText(streak(d, h) + ' day streak', PAD, y + u(34), nameW - GAP);
      ds.forEach(function (dd, i) {
        var x = PAD + nameW + i * cw, date = iso(dd), on = done(d, h, date), b = Math.min(cw, rowH) - u(14);
        var bx = x + (cw - b) / 2, by = y + (rowH - b) / 2;
        if (on) ctx.fillRect(bx, by, b, b);
        else { ctx.setLineWidth(RULE); ctx.strokeRect(bx, by, b, b); ctx.setLineWidth(1); }
        env.hitZone(x, y, cw, rowH, 't:' + h + '|' + date);
      });
      y += rowH;
      ctx.fillRect(PAD, y - 1, W - PAD * 2, 1);
    });
    ctx.setFont(FONT.small);
    ctx.fillText('Data: ' + d.path + ' · ' + d.count() + ' rows', PAD, env.h - u(30), W - PAD * 2);
    if (s.adding) {
      if (env.showKeyboard) env.showKeyboard('text');
      var inset = (env.system && env.system.keyboardInset) || 0, top = env.h - inset - u(150);
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, u(150)); ctx.setColor('#000000'); ctx.fillRect(0, top, W, 4);
      inputField(ctx, env, s, 'draft', { id: 'name', x: PAD, y: top + u(20), w: W - PAD * 2, h: u(52), focused: true, managed: true, placeholder: 'Habit name' });
      var kw = (W - PAD * 2 - GAP) / 2;
      drawButton(ctx, env, 'Cancel', PAD, top + u(84), kw, u(52), 'cancel');
      drawButton(ctx, env, 'Add', PAD + kw + GAP, top + u(84), kw, u(52), 'ok', { filled: true });
    }
    env.timer(!layersAnimate(env) ? 10000 : 2000);   // re-armed each frame: pick up outside edits (d.fresh)
  }
};
