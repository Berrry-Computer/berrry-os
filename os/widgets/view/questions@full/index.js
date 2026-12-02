// Reload marker: data-backed question pages should refresh after data edits.
function loadQuestions(env, p) {
  if (p.path && env.fs && env.fs.read) {
    var raw = env.fs.read(p.path);
    if (raw) {
      try { return JSON.parse(raw); } catch (e) {}
    }
  }
  return p;
}

function questionsOf(data) {
  if (data && data.questions && data.questions.length) return data.questions;
  if (data && data.items && data.items.length) return data.items;
  return [];
}

module.exports = {
  name: 'view.questions',
  params: {},

  init: function(env) {
    initState(env, { answers: {} });
  },

  // Answer taps land here; render() only draws. Hit ids are 'q:<id>:<optIndex>'.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      var hit = (env.input || {}).hit;
      if (!hit || hit.indexOf('q:') !== 0) return false;
      var parts = hit.split(':');
      var o = parseInt(parts[parts.length - 1], 10);
      var id = parts.slice(1, -1).join(':');
      var data = loadQuestions(env, env.params || {});
      var qs = questionsOf(data);
      var s = env.state;
      if (!s.answers) s.answers = {};
      for (var i = 0; i < qs.length; i++) {
        var q = qs[i], qid = q.id || ('q' + i);
        if (qid !== id) continue;
        var opt = (q.options || [])[o];
        if (opt == null) return false;
        var val = opt.value || opt.label || String(opt);
        s.answers[id] = val;
        if (data && data.answersKey && env.cacheShared) {
          var merged = env.cacheShared('pager.answers.' + data.answersKey) || {};
          for (var ak in s.answers) merged[ak] = s.answers[ak];
          env.cacheShared('pager.answers.' + data.answersKey, merged);
        }
        emitEmbedResult(env, { type: 'submit', value: val, questionId: id, answers: s.answers });
        return true;
      }
      return false;
    });
  },

  render: function(ctx, env) {
    var data = loadQuestions(env, env.params || {});
    var qs = questionsOf(data);
    var s = env.state;
    if (!s.answers) s.answers = {};
    if (data && data.answers) {
      for (var dk in data.answers) if (s.answers[dk] == null && data.answers[dk] != null) s.answers[dk] = data.answers[dk];
    }
    if (data && data.answersKey && env.cacheShared && !s._loadedSharedAnswers) {
      var shared = env.cacheShared('pager.answers.' + data.answersKey) || {};
      for (var sk in shared) if (s.answers[sk] == null) s.answers[sk] = shared[sk];
      s._loadedSharedAnswers = true;
    }
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(PAD);
    ctx.setFont(FONT.title, 'bold');
    ly.text(ctx, (data && data.title) || 'Questions', { x: PAD, gap: GAP * 2 });

    if (!qs.length) {
      ctx.setFont(FONT.body);
      ly.text(ctx, 'No questions.', { x: PAD });
      return;
    }

    var totalOptions = 0;
    for (var qi = 0; qi < qs.length; qi++) totalOptions += (qs[qi].options || []).length;
    var minLabelH = qs.length * (FONT.body + 5 + 4);
    var gaps = Math.max(0, totalOptions - 1) * 4 + qs.length * GAP;
    var availForButtons = Math.max(1, env.h - ly.y - PAD - minLabelH - gaps);
    var btnH = Math.max(30, Math.min(40, Math.floor(availForButtons / Math.max(1, totalOptions))));
    var btnGap = btnH < 36 ? 4 : 6;

    for (var i = 0; i < qs.length && ly.y < env.h - PAD; i++) {
      var q = qs[i], id = q.id || ('q' + i);
      ctx.setFont(FONT.body);
      var qLines = wrapText(ctx, q.label || q.question || id, env.w - PAD * 2);
      for (var l = 0; l < qLines.length; l++) ly.text(ctx, qLines[l], { x: PAD, gap: l === qLines.length - 1 ? Math.max(4, Math.floor(btnGap / 2)) : 3 });

      var opts = q.options || [];
      for (var o = 0; o < opts.length && ly.y < env.h - PAD; o++) {
        var opt = opts[o], val = opt.value || opt.label || String(opt);
        var label = opt.label || String(opt);
        var hit = 'q:' + id + ':' + o;
        var picked = s.answers[id] === val;
        ctx.setFont(FONT.small);
        var by = ly.reserve(btnH);
        drawButton(ctx, env, label, PAD, by, env.w - PAD * 2, btnH, hit, { filled: picked, compact: true });
        ly.gap(btnGap);
      }
      ly.gap(Math.max(4, Math.floor(btnGap / 2)));
    }
  }
};
