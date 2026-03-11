export default {
  name: 'app.sysinfo',
  params: {},

  init(env) {
    initState(env, {
      initTime: Date.now()
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, 'SYSTEM');
    y += GAP;

    var W = env.w;
    var labelX = PAD;
    var valueX = 160;
    var rowH = 36;
    var barW = 200;
    var barH = 14;

    function drawRow(label, value) {
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      ctx.fillText(label, labelX, y);
      ctx.setFont(FONT.body);
      ctx.fillText(value, valueX, y);
      y += rowH;
    }

    function drawDivider() {
      y += GAP / 2;
      ctx.setColor('#000000');
      ctx.fillRect(PAD, y, W - PAD * 2, RULE);
      y += RULE + GAP;
    }

    // Battery section
    ctx.setFont(FONT.section);
    ctx.setColor('#000000');
    ctx.fillText('Battery', PAD, y);
    y += rowH;

    var bat = env.system.battery;
    ctx.setFont(FONT.body);
    ctx.fillText(bat + '%', labelX, y);

    var bx = labelX + 60;
    var by = y - barH + 2;
    ctx.strokeRect(bx, by, barW, barH);
    var fill = Math.round((bat / 100) * (barW - 4));
    ctx.fillRect(bx + 2, by + 2, fill, barH - 4);
    y += rowH;

    drawDivider();

    // Date & Time
    ctx.setFont(FONT.section);
    ctx.fillText('Date & Time', PAD, y);
    y += rowH;

    var now = env.system.time;
    var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var dateStr = days[now.getDay()] + ', ' + now.getDate() + ' ' + months[now.getMonth()] + ' ' + now.getFullYear();
    var timeStr = pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());

    drawRow('Date', dateStr);
    drawRow('Time', timeStr);

    drawDivider();

    // Device info
    ctx.setFont(FONT.section);
    ctx.fillText('Device', PAD, y);
    y += rowH;

    drawRow('Model', 'Minimal Phone');
    drawRow('Display', '600 x 800 e-ink');
    drawRow('Input', 'QWERTY + Touch');

    drawDivider();

    // Software
    ctx.setFont(FONT.section);
    ctx.fillText('Software', PAD, y);
    y += rowH;

    drawRow('OS', 'Vibe OS v0.1');
    drawRow('Renderer', 'Canvas / ABGR');
    drawRow('Scripting', 'JavaScriptCore');

    drawDivider();

    // Uptime
    var elapsed = Date.now() - env.state.initTime;
    var secs = Math.floor(elapsed / 1000);
    var mins = Math.floor(secs / 60);
    var hrs = Math.floor(mins / 60);
    var uptimeStr = hrs + 'h ' + pad2(mins % 60) + 'm ' + pad2(secs % 60) + 's';

    ctx.setFont(FONT.section);
    ctx.fillText('Uptime', PAD, y);
    y += rowH;

    ctx.setFont(FONT.body);
    ctx.fillText(uptimeStr, labelX, y);

    env.timer(1000);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

