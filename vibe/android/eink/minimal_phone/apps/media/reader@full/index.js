module.exports = {
  name: 'app.reader',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.books) {
      s.books = [
        { name: 'Sample Text', path: null },
        { name: 'notes.txt', path: 'books/notes.txt' },
        { name: 'book1.txt', path: 'books/book1.txt' },
        { name: 'book2.txt', path: 'books/book2.txt' }
      ];
    }
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Reader');

    ctx.setFont(FONT.body);
    y += GAP;

    var books = s.books;
    var rowH = 64;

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
      ctx.fillText(books[i].name, PAD + 12, by + 12);

      ctx.setFont(FONT.small);
      var subtitle;
      if (books[i].path) {
        // Show parent directory only, not the full /sdcard/... path
        var p = books[i].path;
        var slash = p.lastIndexOf('/');
        subtitle = slash > 0 ? p.slice(0, slash) : 'File';
      } else {
        subtitle = 'Built-in sample';
      }
      ctx.fillText(subtitle, PAD + 12, by + 12 + FONT.body + 6);

      ctx.setColor('#000000');
      ctx.fillRect(PAD, by + rowH - RULE, W - PAD * 2, RULE);

      if (env.input.hit === hitId) {
        env.navigate('view.reader.book@full()', { name: books[i].name, path: books[i].path || '' });
        return;
      }
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
