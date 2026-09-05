module.exports = {
  init(env) {
    initState(env, { buf: "", lastKey: "", lastText: "", kbShown: false });
  },

  // Input is handled here; render() is draw-only. env.input.text is per-dispatch,
  // so each event's text must be appended once, per event.
  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      const s = env.state;
      if (handleBack(env)) return true;
      const input = env.input || {};
      let changed = false;
      if (input.text && input.text.length > 0) {
        s.buf += input.text;
        s.lastText = input.text;
        changed = true;
      }
      if (input.key === "Backspace" && s.buf.length > 0) {
        s.buf = s.buf.slice(0, -1);
        changed = true;
      }
      if (input.key === "Enter") {
        s.buf += "\n";
        changed = true;
      }
      if (input.key) { s.lastKey = input.key; changed = true; }
      if (input.hit === "kb_btn") {
        if (s.kbShown) { env.hideKeyboard(); s.kbShown = false; }
        else { env.showKeyboard(); s.kbShown = true; }
        changed = true;
      }
      return changed;
    });
  },

  render(ctx, env) {
    const s = env.state;
    ctx.clear("#ffffff");
    ctx.setColor("#000000");
    drawHeader(ctx, env, "IME Test");

    const y0 = 120;
    ctx.setFont(FONT.body);
    ctx.fillText("Tap button → type with soft keyboard", PAD, y0);
    ctx.fillText("env.input.text last: \"" + (s.lastText || "") + "\"", PAD, y0 + 30);
    ctx.fillText("env.input.key  last: \"" + (s.lastKey || "") + "\"", PAD, y0 + 55);

    drawButton(ctx, env, s.kbShown ? "Hide keyboard" : "Show keyboard",
               PAD, y0 + 100, env.w - 2 * PAD, 60, "kb_btn");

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
