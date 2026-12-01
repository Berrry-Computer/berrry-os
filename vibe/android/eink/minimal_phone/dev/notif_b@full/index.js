// Notification design 2/4: what the review changed.
var S = require('../next_a@full/_slide.js');
module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  var y = S.title(ctx, env, 'NOTIFICATIONS 2/4', 'Review fixes');
  S.body(ctx, env, y, [
    '# Was -> now',
    'env.notif.* -> lib/_notif.js (layer-4 rule: no env.jni in widgets)',
    '',
    'JSON per event over a JS watcher -> ping only; proxy cb has no active widget, so it may only write cacheShared',
    '',
    'Every widget watches -> one service.notif owns it',
    '',
    'No way to open one -> open(key) fires contentIntent',
    '',
    'Icons skipped -> reuse appIconLuma(pkg)',
    '',
    'Per-widget gate -> gate the agent bridge (OTPs over Wi-Fi HTTP)',
    '',
    'POST_NOTIFICATIONS -> dropped (API 33, we target 28)',
    '',
    'available() -> granted() vs connected() + rebind'
  ]);
} };
