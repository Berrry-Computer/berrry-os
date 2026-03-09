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
    const W = env.w;
    const H = env.h; // full = 800
    const lines = env.state.lines;
    let curLine = env.state.cursorLine;
    let curCol = env.state.cursorCol;

    // Back navigation
    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Title bar with back
    ctx.setFont(18);
    ctx.fillText('< Back', 12, 28);
    env.hitZone(0, 0, 120, 48, 'back_btn');
    ctx.setFont(24);
    var titleM = ctx.measureText(env.params.title);
    ctx.fillText(env.params.title, Math.floor((W - titleM.w) / 2), 28);
    ctx.drawLine(0, 36, W, 36);

    // Handle input
    if (env.input.key === 'Enter') {
      const before = lines[curLine].slice(0, curCol);
      const after = lines[curLine].slice(curCol);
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

    // Auto-scroll to keep cursor visible
    const lineH = 22;
    const gutterW = 44;
    const contentY = 42;
    const visibleLines = Math.floor((H - contentY) / lineH);

    if (curLine < env.state.scrollY) {
      env.state.scrollY = curLine;
    } else if (curLine >= env.state.scrollY + visibleLines) {
      env.state.scrollY = curLine - visibleLines + 1;
    }

    const scrollY = env.state.scrollY;

    // Render lines
    ctx.setFont(16);
    ctx.clip(0, contentY, W, H - contentY);

    for (let i = scrollY; i < Math.min(lines.length, scrollY + visibleLines + 1); i++) {
      const y = contentY + (i - scrollY) * lineH;

      // Line number
      ctx.setAlpha(0.35);
      const numStr = String(i + 1);
      ctx.fillText(numStr, gutterW - 8 - ctx.measureText(numStr).w, y + 16);
      ctx.setAlpha(1);

      // Gutter separator
      ctx.drawLine(gutterW, contentY, gutterW, H);

      // Line text
      const line = lines[i];
      // Markdown heading styling
      let textX = gutterW + 8;
      if (line.startsWith('# ')) {
        ctx.setFont(22);
        ctx.fillText(line.slice(2), textX, y + 17);
        ctx.setFont(16);
      } else if (line.startsWith('## ')) {
        ctx.setFont(19);
        ctx.fillText(line.slice(3), textX, y + 17);
        ctx.setFont(16);
      } else {
        ctx.fillText(line, textX, y + 16);
      }

      // Cursor
      if (i === curLine) {
        const beforeCursor = line.slice(0, curCol);
        const cxPos = textX + ctx.measureText(beforeCursor).w;
        ctx.fillRect(cxPos, y + 2, 2, lineH - 4);
      }
    }

    ctx.unclip();
  },

  destroy(env) {
    env.cancelTimers();
  }
};
