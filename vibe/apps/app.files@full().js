export default {
  name: 'app.files',
  params: {},

  init(env) {
    initState(env, {
      mode: 'browse',       // 'browse' or 'view'
      path: '',             // current file path being viewed
      content: '',          // file content
      scrollY: 0,           // scroll offset in view mode
      inputPath: '',        // typed path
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
      expandedDir: -1,      // which dir index is expanded
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // --- VIEW MODE ---
    if (s.mode === 'view') {
      if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
        s.mode = 'browse';
        s.content = '';
        s.scrollY = 0;
        return;
      }

      var y = drawHeader(ctx, env, s.path);
      y += GAP;

      // Scroll with up/down keys
      var key = env.input.key;
      if (key === 'ArrowDown' || key === 'j') s.scrollY += 40;
      if (key === 'ArrowUp' || key === 'k') s.scrollY -= 40;
      if (key === 'Page_Down' || key === ' ') s.scrollY += H - 120;
      if (key === 'Page_Up') s.scrollY -= (H - 120);
      if (s.scrollY < 0) s.scrollY = 0;

      // Render file content
      ctx.setFont(FONT.small);
      var lineM = ctx.measureText('M');
      var lineH = lineM.height + 4;
      var lines = (s.content || '(empty)').split('\n');
      var visibleStart = Math.floor(s.scrollY / lineH);
      var visibleCount = Math.floor((H - y - PAD) / lineH) + 1;

      ctx.clip(0, y, W, H - y);
      for (var i = visibleStart; i < Math.min(lines.length, visibleStart + visibleCount); i++) {
        var ly = y + (i - visibleStart) * lineH;
        // Line number
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        var numStr = '' + (i + 1);
        var numM = ctx.measureText(numStr);
        ctx.fillText(numStr, PAD + 24 - numM.width, ly);
        // Line content (truncate if too long)
        var line = lines[i];
        if (line.length > 70) line = line.substring(0, 70) + '...';
        ctx.fillText(line, PAD + 32, ly);
      }
      ctx.unclip();

      // Scroll indicator
      if (lines.length * lineH > H - y) {
        var totalH = lines.length * lineH;
        var viewH = H - y - PAD;
        var barH = Math.max(20, Math.floor(viewH * viewH / totalH));
        var maxScroll = totalH - viewH;
        if (maxScroll < 1) maxScroll = 1;
        var barY = y + Math.floor((s.scrollY / maxScroll) * (viewH - barH));
        ctx.fillRect(W - 6, barY, 4, barH);
      }

      return;
    }

    // --- BROWSE MODE ---
    if (handleBack(env)) return;

    var y = drawHeader(ctx, env, 'FILES');
    y += GAP;

    // Path input field
    var fieldH = 44;
    ctx.setFont(FONT.body);

    // Handle text input when focused
    if (s.inputFocused) {
      if (env.input.key === 'Backspace') {
        s.inputPath = s.inputPath.substring(0, s.inputPath.length - 1);
      } else if (env.input.key === 'Enter' && s.inputPath) {
        // Try to open the file
        var content = env.fs.read(s.inputPath);
        if (content != null) {
          s.mode = 'view';
          s.path = s.inputPath;
          s.content = content;
          s.scrollY = 0;
          return;
        }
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
      var content = env.fs.read(s.inputPath);
      if (content != null) {
        s.mode = 'view';
        s.path = s.inputPath;
        s.content = content;
        s.scrollY = 0;
        return;
      }
    }

    y += fieldH + GAP * 2;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // Directory listing
    ctx.setFont(FONT.body);
    var rowH = 36;

    for (var d = 0; d < s.entries.length; d++) {
      var dir = s.entries[d];
      var dirId = 'dir:' + d;
      var isExpanded = s.expandedDir === d;

      // Dir row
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

      // Show files if expanded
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
            var filePath = dir.name + fileName;
            var content = env.fs.read(filePath);
            if (content != null) {
              s.mode = 'view';
              s.path = filePath;
              s.content = content;
              s.scrollY = 0;
              return;
            }
          }

          y += rowH;
          if (y > H - PAD) break;
        }
      }

      // Separator
      ctx.fillRect(PAD, y, W - PAD * 2, 1);
      y += 1;

      if (y > H - PAD) break;
    }
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    // Folder shape
    var fw = Math.floor(s * 0.6);
    var fh = Math.floor(s * 0.44);
    var fx = cx - Math.floor(fw / 2);
    var fy = cy - Math.floor(fh / 2) + 2;
    var tab = Math.floor(fw * 0.35);
    var tabH = Math.floor(fh * 0.18);
    // Tab on top-left
    ctx.strokeRect(fx, fy - tabH, tab, tabH);
    // Main body
    ctx.strokeRect(fx, fy, fw, fh);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

