export default {
  name: 'input.notes.editor',
  params: { title: 'Notes' },

  init(env) {
    if (!env.state.lines) env.state.lines = [''];
    if (env.state.cursorLine == null) env.state.cursorLine = 0;
    if (env.state.cursorCol == null) env.state.cursorCol = 0;
    if (env.state.scrollY == null) env.state.scrollY = 0;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var PAD = 20;
    var GAP = 8;
    var lines = env.state.lines;
    var curLine = env.state.cursorLine;
    var curCol = env.state.cursorCol;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Header
    var y = PAD;
    ctx.setFont(18);
    ctx.fillText('< Back', PAD, y);
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');
    ctx.setFont(22);
    var titleM = ctx.measureText(env.params.title.toUpperCase());
    ctx.fillText(env.params.title.toUpperCase(), Math.floor((W - titleM.w) / 2), y);
    y += titleM.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // Handle input
    if (env.input.key === 'Enter') {
      var before = lines[curLine].slice(0, curCol);
      var after = lines[curLine].slice(curCol);
      lines[curLine] = before;
      lines.splice(curLine + 1, 0, after);
      curLine++;
      curCol = 0;
    } else if (env.input.key === 'Backspace') {
      if (curCol > 0) {
        lines[curLine] = lines[curLine].slice(0, curCol - 1) + lines[curLine].slice(curCol);
        curCol--;
      } else if (curLine > 0) {
        curCol = lines[curLine - 1].length;
        lines[curLine - 1] += lines[curLine];
        lines.splice(curLine, 1);
        curLine--;
      }
    } else if (env.input.key === 'ArrowUp' && curLine > 0) {
      curLine--;
      curCol = Math.min(curCol, lines[curLine].length);
    } else if (env.input.key === 'ArrowDown' && curLine < lines.length - 1) {
      curLine++;
      curCol = Math.min(curCol, lines[curLine].length);
    } else if (env.input.key === 'ArrowLeft') {
      if (curCol > 0) curCol--;
      else if (curLine > 0) { curLine--; curCol = lines[curLine].length; }
    } else if (env.input.key === 'ArrowRight') {
      if (curCol < lines[curLine].length) curCol++;
      else if (curLine < lines.length - 1) { curLine++; curCol = 0; }
    } else if (env.input.text) {
      lines[curLine] = lines[curLine].slice(0, curCol) + env.input.text + lines[curLine].slice(curCol);
      curCol += env.input.text.length;
    }

    env.state.cursorLine = curLine;
    env.state.cursorCol = curCol;

    // Layout — derive line height from font metrics
    ctx.setFont(16);
    var lineMetrics = ctx.measureText('Mg');
    var lineH = lineMetrics.h + GAP;
    // Gutter sized to fit 3-digit line numbers
    ctx.setFont(15);
    var gutterM = ctx.measureText('999');
    var gutterW = gutterM.w + GAP * 2;
    var contentY = y;
    var visibleLines = Math.floor((H - contentY) / lineH);

    // Auto-scroll
    if (curLine < env.state.scrollY) {
      env.state.scrollY = curLine;
    } else if (curLine >= env.state.scrollY + visibleLines) {
      env.state.scrollY = curLine - visibleLines + 1;
    }
    var scrollY = env.state.scrollY;

    // Render lines
    ctx.setFont(16);
    ctx.clip(0, contentY, W, H - contentY);

    for (var i = scrollY; i < Math.min(lines.length, scrollY + visibleLines + 1); i++) {
      var ly = contentY + (i - scrollY) * lineH;

      // Line number
      ctx.setAlpha(0.6);
      ctx.setFont(15);
      var numStr = '' + (i + 1);
      var nm = ctx.measureText(numStr);
      ctx.fillText(numStr, gutterW - GAP - nm.w, ly + lineH - GAP);
      ctx.setAlpha(1);

      // Gutter line
      ctx.fillRect(gutterW, contentY, 1, H - contentY);

      // Line text
      var line = lines[i];
      var textX = gutterW + GAP;
      if (line.startsWith('# ')) {
        ctx.setFont(22);
        ctx.fillText(line.slice(2), textX, ly + lineH - GAP);
        ctx.setFont(16);
      } else if (line.startsWith('## ')) {
        ctx.setFont(19);
        ctx.fillText(line.slice(3), textX, ly + lineH - GAP);
        ctx.setFont(16);
      } else {
        ctx.fillText(line, textX, ly + lineH - GAP);
      }

      // Cursor
      if (i === curLine) {
        var beforeCursor = line.slice(0, curCol);
        var cxPos = textX + ctx.measureText(beforeCursor).w;
        ctx.fillRect(cxPos, ly + 2, 2, lineH - 4);
      }
    }

    ctx.unclip();
  },

  destroy(env) {
    env.cancelTimers();
  }
};
