module.exports = {
  init(env) {
    initState(env, { buf: "", lastKey: "", lastText: "", kbShown: false });
  },

  render(ctx, env) {
    const s = env.state;
    ctx.clear("#ffffff");
    ctx.setColor("#000000");
    drawHeader(ctx, env, "IME TEST");
    handleBack(env);

    if (env.input.text && env.input.text.length > 0) {
      s.buf += env.input.text;
      s.lastText = env.input.text;
    }
    if (env.input.key === "Backspace" && s.buf.length > 0) {
      s.buf = s.buf.slice(0, -1);
    }
    if (env.input.key === "Enter") {
      s.buf += "\n";
    }
    if (env.input.key) s.lastKey = env.input.key;

    const y0 = 120;
    ctx.setFont(FONT.body);
    ctx.fillText("Tap button → type with soft keyboard", PAD, y0);
    ctx.fillText("env.input.text last: \"" + (s.lastText || "") + "\"", PAD, y0 + 30);
    ctx.fillText("env.input.key  last: \"" + (s.lastKey || "") + "\"", PAD, y0 + 55);

    drawButton(ctx, env, s.kbShown ? "Hide keyboard" : "Show keyboard",
               PAD, y0 + 100, env.w - 2 * PAD, 60, "kb_btn");
    if (env.input.hit === "kb_btn") {
      if (s.kbShown) { env.hideKeyboard(); s.kbShown = false; }
      else           { env.showKeyboard(); s.kbShown = true;  }
    }

    const boxY = y0 + 200;
    const boxH = env.h - boxY - PAD;
    ctx.setLineWidth(RULE);
    ctx.strokeRect(PAD, boxY, env.w - 2 * PAD, boxH);
    ctx.clip(PAD + 4, boxY + 4, env.w - 2 * PAD - 8, boxH - 8);
    ctx.setFont(FONT.body, "mono");
    const lines = s.buf.split("\n");
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], PAD + 8, boxY + 12 + i * 24);
    }
    ctx.unclip();
  },

  destroy(env) {
    env.hideKeyboard();
  }
};
