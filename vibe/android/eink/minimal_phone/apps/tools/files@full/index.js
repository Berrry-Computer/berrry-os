module.exports = {
  name: 'app.files',
  params: {},

  init(env) {
    initState(env, {
      inputPath: '',
      inputFocused: false,
      entries: [
        { name: 'apps/', type: 'dir', files: [
          '_stdlib.js',
          'app.files@full().js',
          'app.settings@full().js',
          'app.stopwatch@full().js',
          'app.weather@full().js',
          'app.contacts@full().js',
          'app.keydebug@full().js',
        ]},
        { name: 'state/', type: 'dir', files: [] },
        { name: 'fonts/', type: 'dir', files: ['default.ttf'] },
      ],
      expandedDir: -1,
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;

    var y = drawHeader(ctx, env, 'FILES');
    y += GAP;

    var fieldH = 44;
    ctx.setFont(FONT.body);

    if (s.inputFocused) {
      if (env.input.key === 'Backspace') {
        s.inputPath = s.inputPath.substring(0, s.inputPath.length - 1);
      } else if (env.input.key === 'Enter' && s.inputPath) {
        env.navigate('view.file@full()', { path: s.inputPath });
        return;
      } else if (env.input.text && env.input.text.length === 1) {
        s.inputPath = (s.inputPath || '') + env.input.text;
      }
    }

    drawTextField(ctx, env, s.inputPath, PAD, y, W - PAD * 2 - 60, fieldH, 'path_input', {
      focused: s.inputFocused,
      placeholder: 'type path...',
    });
    var goPressed = env.input.pressed === 'go_btn';
    drawButton(ctx, env, 'GO', W - PAD - 50, y, 50, fieldH, 'go_btn', { filled: goPressed });
    env.hitZone(PAD, y, W - PAD * 2 - 60, fieldH, 'path_input');

    if (env.input.hit === 'path_input') {
      s.inputFocused = !s.inputFocused;
    } else if (env.input.hit === 'go_btn' && s.inputPath) {
      env.navigate('view.file@full()', { path: s.inputPath });
      return;
    }

    y += fieldH + GAP * 2;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    ctx.setFont(FONT.body);
    var rowH = 48;

    for (var d = 0; d < s.entries.length; d++) {
      var dir = s.entries[d];
      var dirId = 'dir:' + d;
      var isExpanded = s.expandedDir === d;

      var dirPressed = env.input.pressed === dirId;
      if (dirPressed) {
        ctx.fillRect(0, y, W, rowH);
        ctx.setColor('#FFFFFF');
      }
      ctx.setFont(FONT.body);
      var arrow = isExpanded ? 'v ' : '> ';
      ctx.fillText(arrow + dir.name, PAD, y + 8);
      if (dirPressed) ctx.setColor('#000000');
      env.hitZone(0, y, W, rowH, dirId);

      if (env.input.hit === dirId) {
        s.expandedDir = isExpanded ? -1 : d;
      }

      y += rowH;

      if (isExpanded && dir.files.length > 0) {
        for (var f = 0; f < dir.files.length; f++) {
          var fileName = dir.files[f];
          var fileId = 'file:' + dir.name + fileName;
          var filePressed = env.input.pressed === fileId;

          if (filePressed) {
            ctx.fillRect(0, y, W, rowH);
            ctx.setColor('#FFFFFF');
          }
          ctx.setFont(FONT.small);
          ctx.fillText('  ' + fileName, PAD + 16, y + 10);
          if (filePressed) ctx.setColor('#000000');
          env.hitZone(0, y, W, rowH, fileId);

          if (env.input.hit === fileId) {
            env.navigate('view.file@full()', { path: dir.name + fileName });
            return;
          }

          y += rowH;
          if (y > H - PAD) break;
        }
      }

      ctx.fillRect(PAD, y, W - PAD * 2, RULE);
      y += RULE;

      if (y > H - PAD) break;
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
