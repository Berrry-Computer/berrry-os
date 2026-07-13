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

    var y = PAD;
    ctx.setFont(FONT.section);
    ctx.fillText((data && data.title) || 'Questions', PAD, y);
    y += FONT.section + GAP * 2;

    if (!qs.length) {
      ctx.setFont(FONT.body);
      ctx.fillText('No questions.', PAD, y);
      return;
    }

    var totalOptions = 0;
    for (var qi = 0; qi < qs.length; qi++) totalOptions += (qs[qi].options || []).length;
    var minLabelH = qs.length * (FONT.body + 5 + 4);
    var gaps = Math.max(0, totalOptions - 1) * 4 + qs.length * GAP;
    var availForButtons = Math.max(1, env.h - y - PAD - minLabelH - gaps);
    var btnH = Math.max(28, Math.min(44, Math.floor(availForButtons / Math.max(1, totalOptions))));
    var btnGap = btnH < 36 ? 4 : GAP;

    for (var i = 0; i < qs.length && y < env.h - PAD; i++) {
      var q = qs[i], id = q.id || ('q' + i);
      ctx.setFont(FONT.body);
      var qLines = wrapText(ctx, q.label || q.question || id, env.w - PAD * 2);
      for (var l = 0; l < qLines.length; l++) ctx.fillText(qLines[l], PAD, y + l * (FONT.body + 5));
      y += qLines.length * (FONT.body + 5) + Math.max(4, Math.floor(btnGap / 2));

      var opts = q.options || [];
      for (var o = 0; o < opts.length && y < env.h - PAD; o++) {
        var opt = opts[o], val = opt.value || opt.label || String(opt);
        var label = opt.label || String(opt);
        var hit = 'q:' + id + ':' + o;
        var picked = s.answers[id] === val;
        if (drawButton(ctx, env, label, PAD, y, env.w - PAD * 2, btnH, hit, { filled: picked })) {
          s.answers[id] = val;
          if (data && data.answersKey && env.cacheShared) {
            var merged = env.cacheShared('pager.answers.' + data.answersKey) || {};
            for (var ak in s.answers) merged[ak] = s.answers[ak];
            env.cacheShared('pager.answers.' + data.answersKey, merged);
          }
          emitEmbedResult(env, {
            type: 'submit',
            value: val,
            questionId: id,
            answers: s.answers
          });
        }
        y += btnH + btnGap;
      }
      y += Math.max(4, Math.floor(btnGap / 2));
    }
  }
};
