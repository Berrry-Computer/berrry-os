export default {
  name: 'input.notes.editor',
  params: { title: 'Notes' },

  init(env) {
    initState(env, { lines: [''], cursorLine: 0, cursorCol: 0, scrollY: 0 });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var lines = env.state.lines;
    var curLine = env.state.cursorLine;
    var curCol = env.state.cursorCol;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, env.params.title.toUpperCase());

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

    // Layout
    ctx.setFont(FONT.small);
    var lineMetrics = ctx.measureText('Mg');
    var lineH = lineMetrics.h + GAP;
    ctx.setFont(FONT.label);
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
    ctx.setFont(FONT.small);
    ctx.clip(0, contentY, W, H - contentY);

    for (var i = scrollY; i < Math.min(lines.length, scrollY + visibleLines + 1); i++) {
      var ly = contentY + (i - scrollY) * lineH;

      // Line number
      ctx.setFont(FONT.label);
      var numStr = '' + (i + 1);
      var nm = ctx.measureText(numStr);
      ctx.fillText(numStr, gutterW - GAP - nm.w, ly + lineH - GAP);

      // Gutter line
      ctx.fillRect(gutterW, contentY, 1, H - contentY);

      // Line text
      var line = lines[i];
      var textX = gutterW + GAP;
      if (line.startsWith('# ')) {
        ctx.setFont(FONT.title);
        ctx.fillText(line.slice(2), textX, ly + lineH - GAP);
        ctx.setFont(FONT.small);
      } else if (line.startsWith('## ')) {
        ctx.setFont(FONT.section);
        ctx.fillText(line.slice(3), textX, ly + lineH - GAP);
        ctx.setFont(FONT.small);
      } else {
        ctx.fillText(line, textX, ly + lineH - GAP);
      }

      // Blinking cursor
      if (i === curLine && Math.floor(Date.now() / 500) % 2 === 0) {
        var beforeCursor = line.slice(0, curCol);
        var cxPos = textX + ctx.measureText(beforeCursor).w;
        ctx.fillRect(cxPos, ly + GAP, 2, lineMetrics.h);
      }
    }

    ctx.unclip();
    env.timer(500);
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var pw = Math.floor(w * 0.6), ph = Math.floor(h * 0.72);
    var px = cx - Math.floor(pw / 2), py = cy - Math.floor(ph / 2);
    var fold = Math.floor(pw * 0.28);
    // Page outline (double stroke for weight)
    ctx.strokeRect(px, py, pw, ph);
    ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
    // Dog-ear fold
    ctx.setColor('#FFFFFF');
    ctx.fillRect(px + pw - fold, py, fold + 1, fold + 1);
    ctx.setColor('#000000');
    ctx.drawLine(px + pw - fold, py, px + pw - fold, py + fold);
    ctx.drawLine(px + pw - fold, py + fold, px + pw, py + fold);
    // Diagonal fold crease
    ctx.drawLine(px + pw - fold, py, px + pw, py + fold);
    // Text lines
    var margin = 6;
    var lx = px + margin, lw = pw - margin * 2 - fold;
    for (var i = 0; i < 4; i++) {
      var ly = py + Math.floor(ph * 0.28) + i * Math.floor(ph * 0.15);
      var lineW = i === 3 ? Math.floor(lw * 0.55) : lw;
      ctx.fillRect(lx, ly, lineW, 2);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
