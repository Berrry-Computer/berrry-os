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
    let y = drawHeader(ctx, env, 'SYSTEM');
    y += GAP;

    const W = env.w;
    const labelX = PAD;
    const valueX = 160;
    const rowH = 36;
    const barW = 200;
    const barH = 14;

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

    const bat = env.system.battery;
    ctx.setFont(FONT.body);
    ctx.fillText(bat + '%', labelX, y);

    const bx = labelX + 60;
    const by = y - barH + 2;
    ctx.strokeRect(bx, by, barW, barH);
    const fill = Math.round((bat / 100) * (barW - 4));
    ctx.fillRect(bx + 2, by + 2, fill, barH - 4);
    y += rowH;

    drawDivider();

    // Date & Time
    ctx.setFont(FONT.section);
    ctx.fillText('Date & Time', PAD, y);
    y += rowH;

    const now = env.system.time;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dateStr = days[now.getDay()] + ', ' + now.getDate() + ' ' + months[now.getMonth()] + ' ' + now.getFullYear();
    const timeStr = pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());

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
    const elapsed = Date.now() - env.state.initTime;
    const secs = Math.floor(elapsed / 1000);
    const mins = Math.floor(secs / 60);
    const hrs = Math.floor(mins / 60);
    const uptimeStr = hrs + 'h ' + pad2(mins % 60) + 'm ' + pad2(secs % 60) + 's';

    ctx.setFont(FONT.section);
    ctx.fillText('Uptime', PAD, y);
    y += rowH;

    ctx.setFont(FONT.body);
    ctx.fillText(uptimeStr, labelX, y);

    env.timer(1000);
  },

  icon(ctx, env) {
    const w = env.w;
    const h = env.h;
    const pad = 6;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Monitor outline
    const mw = w - pad * 2;
    const mh = h - pad * 2 - 10;
    ctx.strokeRect(pad, pad, mw, mh);

    // Stand
    const cx = Math.floor(w / 2);
    ctx.fillRect(cx - 6, pad + mh, 12, 4);
    ctx.fillRect(cx - 10, pad + mh + 4, 20, 3);

    // "i" in center
    ctx.setFont(FONT.title);
    const m = ctx.measureText('i');
    ctx.fillText('i', cx - Math.floor(m.w / 2), Math.floor(pad + mh / 2) - Math.floor(m.h / 2));
  },

  destroy(env) {
    env.cancelTimers();
  }
};

