export default {
  name: 'app.reader',
  params: {},

  init(env) {
    var s = env.state;
    initState(env, {
      mode: 'library',
      currentFile: null,
      page: 0,
      fontSize: FONT.body
    });
    if (!s.books) {
      s.books = [
        { name: 'Sample Text', path: null },
        { name: 'notes.txt', path: 'books/notes.txt' },
        { name: 'book1.txt', path: 'books/book1.txt' },
        { name: 'book2.txt', path: 'books/book2.txt' }
      ];
    }
    if (!s.sampleText) {
      s.sampleText = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.\n\nCurabitur pretium tincidunt lacus. Nulla gravida orci a odio. Nullam varius, turpis et commodo pharetra, est eros bibendum elit, nec luctus magna felis sollicitudin mauris. Integer in mauris eu nibh euismod gravida. Duis ac tellus et risus vulputate vehicula. Donec lobortis risus a elit. Etiam tempor. Ut ullamcorper, ligula ut dictum pharetra, nisi nunc fringilla magna, in commodo elit erat nec turpis. Ut pharetra auctor tortor.\n\nPraesent dapibus, neque id cursus faucibus, tortor neque egestas augue, eu vulputate magna eros eu erat. Aliquam erat volutpat. Nam dui mi, tincidunt quis, accumsan porttitor, facilisis luctus, metus. Phasellus ultrices nulla quis nibh. Quisque a lectus. Donec consectetuer ligula vulputate sem tristique cursus. Nam nulla quam, gravida non, commodo a, sodales sit amet, nisi.\n\nPellentesque fermentum dolor. Aliquam quam lectus, facilisis auctor, ultrices ut, elementum vulputate, nunc. Sed lacus. Suspendisse faucibus, nunc et pellentesque egestas, lacus ante convallis tellus, vitae iaculis lacus elit id tortor. Vivamus aliquet elit ac nisl. Fusce fermentum odio nec arcu. Vivamus euismod mauris.\n\nIn ut quam vitae odio lacinia tincidunt. Praesent ut ligula non mi varius sagittis. Cras sagittis. Praesent ac sem eget est egestas volutpat. Vivamus a tellus. Pellentesque habitant morbi tristique senectus et netus et malesuada fames ac turpis egestas. Proin pharetra nonummy pede. Mauris et orci. Aenean nec lorem.';
    }
    if (!s.content) s.content = null;
    if (!s.scrollY) s.scrollY = 0;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      if (s.mode === 'reading') {
        s.mode = 'library';
        s.content = null;
        s.page = 0;
      } else {
        env.back();
      }
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (s.mode === 'library') {
      renderLibrary(ctx, env, s, W, H);
    } else {
      renderReading(ctx, env, s, W, H);
    }
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2);
    var cy = Math.floor(h / 2);
    var bw = Math.floor(w * 0.3);
    var bh = Math.floor(h * 0.4);
    var spine = 2;
    // Left page
    ctx.strokeRect(cx - bw - spine, cy - bh, bw, bh * 2);
    // Right page
    ctx.strokeRect(cx + spine, cy - bh, bw, bh * 2);
    // Spine
    ctx.fillRect(cx - spine, cy - bh, spine * 2, bh * 2);
    // Text lines on left page
    var lx = cx - bw - spine + 4;
    var ly = cy - bh + 6;
    for (var i = 0; i < 4; i++) {
      ctx.fillRect(lx, ly + i * 8, bw - 8, 2);
    }
    // Text lines on right page
    var rx = cx + spine + 4;
    for (var i = 0; i < 4; i++) {
      ctx.fillRect(rx, ly + i * 8, bw - 8, 2);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function renderLibrary(ctx, env, s, W, H) {
  var y = drawHeader(ctx, env, 'READER');

  ctx.setFont(FONT.body);
  y += GAP;

  var books = s.books;
  var rowH = 52;

  for (var i = 0; i < books.length; i++) {
    var by = y + i * rowH;
    if (by + rowH > H) break;

    var hitId = 'book_' + i;
    env.hitZone(PAD, by, W - PAD * 2, rowH, hitId);

    if (env.input.pressed === hitId) {
      ctx.setColor('#000000');
      ctx.fillRect(PAD, by, W - PAD * 2, rowH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.setColor('#000000');
    }

    ctx.setFont(FONT.body);
    ctx.fillText(books[i].name, PAD + 12, by + 20);

    if (books[i].path) {
      ctx.setFont(FONT.small);
      var pathText = '/sdcard/vibe/' + books[i].path;
      ctx.fillText(pathText, PAD + 12, by + 38);
    } else {
      ctx.setFont(FONT.small);
      ctx.fillText('Built-in sample', PAD + 12, by + 38);
    }

    ctx.setColor('#000000');
    ctx.fillRect(PAD, by + rowH - 1, W - PAD * 2, 1);

    if (env.input.hit === hitId) {
      openBook(env, s, i);
      return;
    }
  }
}

function openBook(env, s, index) {
  var book = s.books[index];
  s.currentFile = book.name;
  s.page = 0;

  if (book.path) {
    var text = env.fs.read(book.path);
    s.content = text || '(Could not read file)';
  } else {
    s.content = s.sampleText;
  }
  s.mode = 'reading';
}

function wrapText(ctx, text, maxW, fontSize) {
  ctx.setFont(fontSize);
  var paragraphs = text.split('\n');
  var lines = [];

  for (var p = 0; p < paragraphs.length; p++) {
    var para = paragraphs[p];
    if (para.length === 0) {
      lines.push('');
      continue;
    }
    var words = para.split(' ');
    var line = '';

    for (var i = 0; i < words.length; i++) {
      var test = line.length === 0 ? words[i] : line + ' ' + words[i];
      var m = ctx.measureText(test);
      if (m.width > maxW && line.length > 0) {
        lines.push(line);
        line = words[i];
      } else {
        line = test;
      }
    }
    if (line.length > 0) lines.push(line);
  }
  return lines;
}

function renderReading(ctx, env, s, W, H) {
  var y = drawHeader(ctx, env, s.currentFile || 'READING');

  var marginX = PAD;
  var textW = W - marginX * 2;
  var fontSize = s.fontSize || FONT.body;
  var lineH = fontSize + 6;
  var footerH = 40;
  var textAreaH = H - y - footerH - GAP;
  var linesPerPage = Math.floor(textAreaH / lineH);

  var lines = wrapText(ctx, s.content || '', textW, fontSize);
  var totalPages = Math.max(1, Math.ceil(lines.length / linesPerPage));

  if (s.page >= totalPages) s.page = totalPages - 1;
  if (s.page < 0) s.page = 0;

  // Handle input
  var key = env.input.key;
  if (key === ' ' || key === 'ArrowRight' || key === 'ArrowDown') {
    if (s.page < totalPages - 1) s.page++;
  } else if (key === 'Backspace' || key === 'ArrowLeft' || key === 'ArrowUp') {
    if (s.page > 0) s.page--;
  }

  // Draw text
  ctx.setFont(fontSize);
  ctx.setColor('#000000');
  var startLine = s.page * linesPerPage;
  var endLine = Math.min(startLine + linesPerPage, lines.length);
  var ty = y + GAP;

  for (var i = startLine; i < endLine; i++) {
    if (lines[i].length > 0) {
      ctx.fillText(lines[i], marginX, ty);
    }
    ty += lineH;
  }

  // Footer
  var footerY = H - footerH;
  ctx.fillRect(0, footerY, W, 1);

  ctx.setFont(FONT.small);
  var pageStr = 'Page ' + (s.page + 1) + ' of ' + totalPages;
  centerText(ctx, pageStr, footerY + 14, W);

  // Prev/Next buttons
  var btnW = 80;
  var btnH = 28;
  var btnY = footerY + 6;

  if (s.page > 0) {
    drawButton(ctx, env, '< Prev', PAD, btnY, btnW, btnH, 'prev_btn', { ghost: true });
    if (env.input.hit === 'prev_btn') s.page--;
  }
  if (s.page < totalPages - 1) {
    drawButton(ctx, env, 'Next >', W - PAD - btnW, btnY, btnW, btnH, 'next_btn', { ghost: true });
    if (env.input.hit === 'next_btn') s.page++;
  }
}

