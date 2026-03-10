export default {
  name: 'app.morse',
  params: {},

  init(env) {
    initState(env, { text: '', mode: 0, scroll: 0 });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Morse lookup table
    var MORSE = {
      A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.',
      G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..',
      M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.',
      S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-',
      Y: '-.--', Z: '--..', '0': '-----', '1': '.----', '2': '..---',
      '3': '...--', '4': '....-', '5': '.....', '6': '-....',
      '7': '--...', '8': '---..', '9': '----.'
    };

    // Reverse lookup
    var REV = {};
    var keys = Object.keys(MORSE);
    for (var i = 0; i < keys.length; i++) {
      REV[MORSE[keys[i]]] = keys[i];
    }

    // Toggle mode
    if (env.input.hit === 'toggle') {
      s.mode = s.mode === 0 ? 1 : 0;
      s.text = '';
    }

    // Handle text input
    if (env.input.key === 'Backspace') {
      s.text = s.text.slice(0, -1);
    } else if (env.input.text && env.input.text.length === 1) {
      var ch = env.input.text;
      if (s.mode === 0) {
        // Text-to-morse: accept letters, digits, space
        if (/[a-zA-Z0-9 ]/.test(ch)) s.text += ch;
      } else {
        // Morse-to-text: accept dot, dash, space, slash
        if (ch === '.' || ch === '-' || ch === ' ' || ch === '/') s.text += ch;
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'MORSE CODE');
    y += GAP;

    // Mode toggle button
    var btnW = W - PAD * 2;
    var modeLabel = s.mode === 0 ? 'TEXT -> MORSE' : 'MORSE -> TEXT';
    drawButton(ctx, env, modeLabel, PAD, y, btnW, 44, 'toggle', { filled: false });
    y += 36 + GAP * 2;

    // Input field
    var inputLabel = s.mode === 0 ? 'Type text:' : 'Type morse (. - space /):';
    ctx.setFont(FONT.small);
    ctx.fillText(inputLabel, PAD, y);
    var lm = ctx.measureText(inputLabel);
    y += lm.height + GAP;

    drawTextField(ctx, env, s.text, PAD, y, W - PAD * 2, 36, 'input', {});
    y += 36 + GAP * 2;

    // Translation
    var result = '';
    if (s.mode === 0) {
      // Text to morse
      var upper = s.text.toUpperCase();
      var parts = [];
      for (var i = 0; i < upper.length; i++) {
        var c = upper[i];
        if (c === ' ') parts.push('/');
        else if (MORSE[c]) parts.push(MORSE[c]);
      }
      result = parts.join(' ');
    } else {
      // Morse to text: words separated by /, letters by space
      var words = s.text.split('/');
      var decoded = [];
      for (var wi = 0; wi < words.length; wi++) {
        var letters = words[wi].trim().split(/\s+/);
        var word = '';
        for (var li = 0; li < letters.length; li++) {
          if (letters[li] && REV[letters[li]]) word += REV[letters[li]];
        }
        decoded.push(word);
      }
      result = decoded.join(' ');
    }

    // Output label
    ctx.setFont(FONT.small);
    var outLabel = s.mode === 0 ? 'Morse:' : 'Text:';
    ctx.fillText(outLabel, PAD, y);
    var olm = ctx.measureText(outLabel);
    y += olm.height + GAP;

    // Draw result text
    ctx.setFont(FONT.body);
    // Word-wrap the result
    var maxW = W - PAD * 2;
    var lines = [];
    var words2 = result.split(' ');
    var line = '';
    for (var i = 0; i < words2.length; i++) {
      var test = line ? line + ' ' + words2[i] : words2[i];
      var tw = ctx.measureText(test).width;
      if (tw > maxW && line) {
        lines.push(line);
        line = words2[i];
      } else {
        line = test;
      }
    }
    if (line) lines.push(line);

    for (var i = 0; i < Math.min(lines.length, 3); i++) {
      ctx.fillText(lines[i], PAD, y);
      var rm = ctx.measureText(lines[i]);
      y += rm.height + 4;
    }
    y += GAP;

    // Visual morse rendering (only in text-to-morse mode with content)
    if (s.mode === 0 && result.length > 0) {
      var dotR = 4;
      var dashW = 16;
      var dashH = 6;
      var symGap = 4;
      var charGap = 12;
      var wordGap = 24;
      var vx = PAD;
      var vy = y + dotR + 2;

      var upper = s.text.toUpperCase();
      for (var i = 0; i < upper.length; i++) {
        var c = upper[i];
        if (c === ' ') {
          vx += wordGap;
        } else if (MORSE[c]) {
          var code = MORSE[c];
          for (var j = 0; j < code.length; j++) {
            if (vx > W - PAD) { vx = PAD; vy += dotR * 2 + GAP; }
            if (code[j] === '.') {
              ctx.fillCircle(vx + dotR, vy, dotR);
              vx += dotR * 2 + symGap;
            } else {
              ctx.fillRect(vx, vy - dashH / 2, dashW, dashH);
              vx += dashW + symGap;
            }
          }
          vx += charGap;
        }
      }
      y = vy + dotR + GAP * 2;
    }

    // Separator
    y += GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Reference chart
    ctx.setFont(FONT.small);
    ctx.fillText('Reference', PAD, y);
    var refm = ctx.measureText('Reference');
    y += refm.height + GAP;

    // Draw chart in columns
    var cols = 4;
    var colW = Math.floor((W - PAD * 2) / cols);
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    ctx.setFont(FONT.label);
    var rowH = ctx.measureText('A').height + 4;

    ctx.clip(0, y, W, H - y);
    var startY = y;
    for (var i = 0; i < chars.length; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var cx = PAD + col * colW;
      var cy = startY + row * rowH;
      if (cy + rowH > H) break;
      ctx.fillText(chars[i] + ' ' + MORSE[chars[i]], cx, cy);
    }
    ctx.unclip();
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);
    var r = 3;
    var gap = 10;
    // Three dots
    ctx.fillCircle(cx - gap, cy - 6, r);
    ctx.fillCircle(cx, cy - 6, r);
    ctx.fillCircle(cx + gap, cy - 6, r);
    // Three dashes
    ctx.fillRect(cx - gap - 4, cy + 4, 8, 3);
    ctx.fillRect(cx - 4, cy + 4, 8, 3);
    ctx.fillRect(cx + gap - 4, cy + 4, 8, 3);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

