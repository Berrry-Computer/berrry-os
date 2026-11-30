// Notification design 1/4: the shape (docs/notification-access.md).
var S = require('../next_a@full/_slide.js');
module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  var y = S.title(ctx, env, 'NOTIFICATIONS 1/4', 'Java holds truth, JS pulls');
  S.body(ctx, env, y, [
    '# Java (system-bound service)',
    '> VibeNotificationListenerService',
    '>   posted/removed -> rev++, ping',
    '>   activeJson() open() cancel() reply()',
    '',
    '# JS (one headless service)',
    '> service.notif: ping -> rev changed?',
    '>   -> activeJson() -> cacheShared(notif)',
    '>   -> __bus notif_changed',
    '',
    '# Readers',
    '> lib/_notif.js -> shade app, home strip,',
    '>                  vibe-data (agents)',
    '',
    'Same pattern as the shipped in-call path (_calls.js: snapshot + rev) plus the shake listener (createProxy ping). A burst of 20 posts collapses into one snapshot.'
  ]);
} };
