// Header card + one body card (repainted when the typed text, the last event,
// the keyboard toggle or a press on its button changes).
function imeTree(env) {
  const s = env.state, W = env.w, H = env.h, top = uiHeaderHeight(env);
  const pressed = env.input && env.input.pressed === "kb_btn";
  return ui.zstack({ key: "ime" }, [
    ui.header(env, "IME test"),
    ui.canvas({
      key: "body", x: 0, y: 0, w: W, h: H, origin: "widget", zones: true,
      deps: [W, H, top, s.buf, s.lastText, s.lastKey, !!s.kbShown, pressed],
      transition: _UI_CUT,
      draw: function (ctx) { drawImeBody(ctx, env, s, top); }
    }).enter({ opacity: 1, scale: 1 })
  ]);
}

function drawImeBody(ctx, env, s, y) {
  ctx.setColor("#000000");
  ctx.setFont(FONT.body);
  ctx.fillText("Tap the button, then type with the soft keyboard", PAD, y);
  y += textHeight(ctx) + GAP * 2;
  y = sectionLabel(ctx, env, "Last event", y);
  ctx.setFont(FONT.small, "mono");   // code: field names and raw values
  ctx.fillText("env.input.text: \"" + (s.lastText || "") + "\"", PAD, y);
  y += textHeight(ctx) + GAP;
  ctx.fillText("env.input.key:  \"" + (s.lastKey || "") + "\"", PAD, y);
  y += textHeight(ctx) + GAP * 3;

  const btnH = Math.max(48, uiPx(env, 60));
  drawButton(ctx, env, s.kbShown ? "Hide keyboard" : "Show keyboard",
             PAD, y, env.w - 2 * PAD, btnH, "kb_btn", { filled: !s.kbShown, size: FONT.body });

  const boxY = y + btnH + GAP * 3;
  const boxH = env.h - boxY - PAD;
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(PAD, boxY, env.w - 2 * PAD, boxH);
  ctx.setLineWidth(1);
  ctx.clip(PAD + 4, boxY + 4, env.w - 2 * PAD - 8, boxH - 8);
  ctx.setFont(FONT.body, "mono");
  const lines = s.buf.split("\n");
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], PAD + 8, boxY + 12 + i * 24);
  }
  ctx.unclip();
}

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

  layout(env) {
    return uiTreeMode(env) ? imeTree(env) : null;
  },

  render(ctx, env) {
    ctx.clear("#ffffff");
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, imeTree(env));
  },

  destroy(env) {
    env.hideKeyboard();
  }
};
