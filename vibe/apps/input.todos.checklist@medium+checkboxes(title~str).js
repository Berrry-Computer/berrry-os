export default {
  name: 'input.todos.checklist',
  params: { title: 'To Do' },

  init(env) {
    if (!env.state.items) env.state.items = [];
    if (!env.state.inputBuf) env.state.inputBuf = '';
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var items = env.state.items;
    var title = (env.params && env.params.title) || 'To Do';

    // Spacing system — matches launcher
    var PAD = 20;
    var GAP = 8;

    // Derive line height and checkbox size from font metrics
    ctx.setFont(17);
    var itemTextM = ctx.measureText('Mg');
    var CHECK = itemTextM.h;
    var LINE_H = CHECK + GAP * 3;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Section header
    ctx.setFont(20);
    var titleM = ctx.measureText(title.toUpperCase());
    ctx.fillText(title.toUpperCase(), PAD, GAP);
    var headerH = titleM.h + GAP;
    ctx.fillRect(PAD, headerH, W - PAD * 2, 1);

    // Handle keyboard input
    if (env.input.key === 'Enter' && env.state.inputBuf.trim()) {
      items.push({ text: env.state.inputBuf.trim(), done: false });
      env.state.inputBuf = '';
    } else if (env.input.key === 'Backspace') {
      env.state.inputBuf = env.state.inputBuf.slice(0, -1);
    } else if (env.input.text) {
      env.state.inputBuf += env.input.text;
    }

    // Handle tap to toggle
    if (env.input.hit) {
      var idx = parseInt(env.input.hit, 10);
      if (!isNaN(idx) && idx >= 0 && idx < items.length) {
        items[idx].done = !items[idx].done;
      }
    }

    // Items
    ctx.setFont(17);
    var startY = headerH + 1 + GAP;
    ctx.setFont(16);
    var inputTextM = ctx.measureText('Mg');
    var inputBoxH = Math.max(48, inputTextM.h + PAD);
    var maxVisible = Math.floor((H - startY - inputBoxH) / LINE_H);

    var hit = env.input.pressed || env.input.hit;
    for (var i = 0; i < Math.min(items.length, maxVisible); i++) {
      var item = items[i];
      var iy = startY + i * LINE_H;
      var rowPressed = hit === String(i);

      // Invert row on press
      if (rowPressed) {
        ctx.fillRect(0, iy, W, LINE_H);
        ctx.setColor('#FFFFFF');
      }

      env.hitZone(0, iy, W, LINE_H, String(i));
      ctx.strokeRect(PAD, iy + Math.floor((LINE_H - CHECK) / 2), CHECK, CHECK);
      if (item.done) {
        var cx = PAD;
        var cy = iy + Math.floor((LINE_H - CHECK) / 2);
        ctx.drawLine(cx, cy, cx + CHECK, cy + CHECK);
        ctx.drawLine(cx + CHECK, cy, cx, cy + CHECK);
      }

      ctx.setFont(17);
      var tm = ctx.measureText(item.text);
      ctx.fillText(item.text, PAD + CHECK + GAP, iy + Math.floor((LINE_H - tm.h) / 2));
        if (rowPressed) ctx.setColor('#000000');
    }

    // Empty state
    if (items.length === 0) {
      ctx.setFont(16);
      var emptyMsg = 'No tasks yet';
      var em = ctx.measureText(emptyMsg);
      ctx.fillText(emptyMsg, Math.floor((W - em.w) / 2), startY + GAP * 2);
    }

    // Input area at bottom — full-width touch target
    ctx.setFont(16);
    var inputM = ctx.measureText('Mg');
    var boxH = Math.max(48, inputM.h + PAD);
    var inputY = H - boxH;
    ctx.strokeRect(PAD, inputY, W - PAD * 2, boxH);
    var inputDisplay = env.state.inputBuf || '';
    ctx.fillText(inputDisplay + '|', PAD + GAP, inputY + Math.floor((boxH - inputM.h) / 2));
    env.hitZone(0, inputY - GAP, W, boxH + GAP, 'input_focus');
  },

  destroy(env) {
    env.cancelTimers();
  }
};
