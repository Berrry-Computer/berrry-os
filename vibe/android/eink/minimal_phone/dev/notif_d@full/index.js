// Notification design 4/4: plan, risks, open questions.
var S = require('../next_a@full/_slide.js');
module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  var y = S.title(ctx, env, 'NOTIFICATIONS 4/4', 'Plan + risks');
  S.body(ctx, env, y, [
    '# Build (~780 lines)',
    '|1 Java + manifest|~210|',
    '|2 lib/_notif.js|~140|',
    '|3 service.notif|~60|',
    '|4 shade app|~280|',
    '|5 home strip + tile|~30|',
    '|6 vibe-data notif|~60|after R1',
    '',
    '# Check on device',
    'R1 pings arrive while another app is foreground, screen off',
    'R2 system rebinds after process death, or we call requestRebind',
    'R3 OTP text masked on A142 (Android 15), not on MP01',
    '',
    '# Open',
    'Q1 agent deny list: hand-picked to start',
    'Q2 wake the panel on new ones? Strip only to start'
  ]);
} };
