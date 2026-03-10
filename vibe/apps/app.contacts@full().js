export default {
  name: 'app.contacts',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.contacts) {
      s.contacts = [
        { name: 'Alice', phone: '555-0101', email: 'alice@mail.com' },
        { name: 'Bob', phone: '555-0102', email: 'bob@mail.com' },
        { name: 'Carol', phone: '555-0103', email: '' },
        { name: 'Dave', phone: '555-0104', email: 'dave@work.org' },
        { name: 'Eve', phone: '555-0105', email: 'eve@secure.net' },
      ];
    }
    initState(env, { selected: -1, scrollY: 0, searchBuf: '', mode: 'list' });
    if (!s.addBuf) s.addBuf = { name: '', phone: '', email: '', field: 0 };
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      if (s.mode === 'detail' || s.mode === 'add') { s.mode = 'list'; s.selected = -1; return; }
      env.back(); return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CONTACTS');

    if (s.mode === 'list') {
      renderList(ctx, env, s, W, H, y);
    } else if (s.mode === 'detail') {
      renderDetail(ctx, env, s, W, H, y);
    } else if (s.mode === 'add') {
      renderAdd(ctx, env, s, W, H, y);
    }
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    // Head (double circle)
    var hr = Math.floor(Math.min(w, h) * 0.14);
    var headY = cy - Math.floor(h * 0.14);
    ctx.drawCircle(cx, headY, hr);
    ctx.drawCircle(cx, headY, hr - 1);
    // Body/shoulders (upper arc of large circle)
    var br = Math.floor(Math.min(w, h) * 0.32);
    var bodyY = cy + Math.floor(h * 0.32);
    ctx.drawCircle(cx, bodyY, br);
    ctx.drawCircle(cx, bodyY, br - 1);
    // Mask bottom of body circle
    ctx.setColor('#FFFFFF');
    var cutY = cy + Math.floor(h * 0.25);
    ctx.fillRect(cx - br - 2, cutY, br * 2 + 4, br + bodyY - cutY + 2);
    ctx.setColor('#000000');
    // Base line
    ctx.fillRect(cx - br, cutY, br * 2, 2);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function renderList(ctx, env, s, W, H, y) {
  // Search bar
  if (env.input.key === 'Backspace' && s.mode === 'list') {
    s.searchBuf = s.searchBuf.slice(0, -1);
  } else if (env.input.text && s.mode === 'list') {
    s.searchBuf += env.input.text;
  }

  ctx.setFont(FONT.small);
  var searchM = ctx.measureText('Search...');
  var searchBoxH = searchM.h + PAD;
  drawTextField(ctx, env, s.searchBuf, PAD, y, W - PAD * 2, searchBoxH, 'search', { focused: true, placeholder: 'Search...' });

  // Add button
  ctx.setFont(FONT.section);
  var plusM = ctx.measureText('+');
  ctx.fillText('+', W - PAD - plusM.w, y + Math.floor((searchBoxH - plusM.h) / 2));
  env.hitZone(W - PAD * 3, y - GAP, PAD * 3, searchBoxH + GAP * 2, 'add_new');
  if (env.input.hit === 'add_new') {
    s.mode = 'add';
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    return;
  }
  y += searchBoxH + GAP;

  // Filter + sort
  var query = s.searchBuf.toLowerCase();
  var filtered = [];
  for (var i = 0; i < s.contacts.length; i++) {
    if (!query || s.contacts[i].name.toLowerCase().indexOf(query) >= 0) {
      filtered.push({ idx: i, c: s.contacts[i] });
    }
  }
  filtered.sort(function(a, b) { return a.c.name < b.c.name ? -1 : 1; });

  // Contact list
  ctx.setFont(FONT.body);
  var nameMetrics = ctx.measureText('Mg');
  ctx.setFont(FONT.label);
  var phoneMetrics = ctx.measureText('Mg');
  var avSize = nameMetrics.h + phoneMetrics.h + GAP;
  var rowH = avSize + GAP * 2;
  ctx.clip(0, y, W, H - y);

  var hit = env.input.pressed;
  for (var i = 0; i < filtered.length; i++) {
    var c = filtered[i].c;
    var ry = y + i * rowH - s.scrollY;
    if (ry + rowH < y || ry > H) continue;

    var contactId = 'contact:' + filtered[i].idx;
    var rowPressed = hit === contactId;

    if (rowPressed) {
      ctx.fillRect(0, ry, W, rowH);
      ctx.setColor('#FFFFFF');
    }

    ctx.setFont(FONT.section);
    ctx.strokeRect(PAD, ry + GAP, avSize, avSize);
    var initial = c.name.charAt(0);
    var im = ctx.measureText(initial);
    ctx.fillText(initial, PAD + Math.floor(avSize / 2) - Math.floor(im.w / 2), ry + GAP + Math.floor((avSize - im.h) / 2));

    var textX = PAD + avSize + GAP * 2;
    ctx.setFont(FONT.body);
    var nameM = ctx.measureText(c.name);
    ctx.fillText(c.name, textX, ry + Math.floor(rowH / 2) - nameM.h);
    ctx.setFont(FONT.label);
    ctx.fillText(c.phone, textX, ry + Math.floor(rowH / 2) + GAP);

    if (rowPressed) ctx.setColor('#000000');

    ctx.fillRect(textX, ry + rowH - 1, W - textX - PAD, 1);
    env.hitZone(0, ry, W, rowH, contactId);
  }
  ctx.unclip();

  if (env.input.hit && env.input.hit.indexOf('contact:') === 0) {
    s.selected = parseInt(env.input.hit.slice(8));
    s.mode = 'detail';
  }

  if (env.input.swipe && env.input.swipe.active) {
    if (env.input.swipe.dir === 'up') s.scrollY += 100;
    if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 100);
  }

  if (filtered.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx, 'No contacts found', y + 60, W);
  }
}

function renderDetail(ctx, env, s, W, H, y) {
  var c = s.contacts[s.selected];
  if (!c) { s.mode = 'list'; return; }

  y += GAP * 2;

  // Large avatar
  var avSize = 80;
  var avX = Math.floor(W / 2) - Math.floor(avSize / 2);
  ctx.strokeRect(avX, y, avSize, avSize);
  ctx.setFont(40);
  var im = ctx.measureText(c.name.charAt(0));
  ctx.fillText(c.name.charAt(0), Math.floor(W / 2) - Math.floor(im.w / 2), y + Math.floor((avSize - im.h) / 2));
  y += avSize + GAP * 2;

  // Name
  ctx.setFont(FONT.heading);
  centerText(ctx, c.name, y, W);
  var nm = ctx.measureText(c.name);
  y += nm.h + GAP * 3;

  // Fields
  ctx.setFont(FONT.label);
  var phLab = ctx.measureText('PHONE');
  ctx.fillText('PHONE', PAD, y);
  y += phLab.h + GAP;
  ctx.setFont(FONT.section);
  var phVal = ctx.measureText(c.phone);
  ctx.fillText(c.phone, PAD, y);
  y += phVal.h + GAP * 2;

  if (c.email) {
    ctx.setFont(FONT.label);
    var emLab = ctx.measureText('EMAIL');
    ctx.fillText('EMAIL', PAD, y);
    y += emLab.h + GAP;
    ctx.setFont(FONT.section);
    var emVal = ctx.measureText(c.email);
    ctx.fillText(c.email, PAD, y);
    y += emVal.h + GAP * 2;
  }

  // Delete
  var delY = H - PAD * 3;
  ctx.setFont(FONT.small);
  var delLabel = 'DELETE CONTACT';
  drawButton(ctx, env, delLabel, Math.floor(W / 2) - 80, delY, 160, 48, 'delete', {});

  if (env.input.hit === 'delete') {
    s.contacts.splice(s.selected, 1);
    s.mode = 'list';
    s.selected = -1;
  }
}

function renderAdd(ctx, env, s, W, H, y) {
  var fields = ['Name', 'Phone', 'Email'];
  var keys = ['name', 'phone', 'email'];
  var buf = s.addBuf;

  // Handle input
  if (env.input.key === 'Tab') {
    buf.field = (buf.field + 1) % 3;
  } else if (env.input.key === 'Backspace') {
    var k = keys[buf.field];
    buf[k] = buf[k].slice(0, -1);
  } else if (env.input.key === 'Enter' && buf.name.trim()) {
    s.contacts.push({ name: buf.name.trim(), phone: buf.phone.trim(), email: buf.email.trim() });
    s.mode = 'list';
    return;
  } else if (env.input.text) {
    buf[keys[buf.field]] += env.input.text;
  }

  y += GAP;
  ctx.setFont(FONT.title);
  centerText(ctx, 'NEW CONTACT', y, W);
  var ntm = ctx.measureText('NEW CONTACT');
  y += ntm.h + GAP * 2;

  // Derive field height from text metrics
  ctx.setFont(FONT.label);
  var fieldLabelM = ctx.measureText('Mg');
  ctx.setFont(FONT.body);
  var fieldInputM = ctx.measureText('Mg');
  var boxH = fieldInputM.h + PAD;
  var fieldH = fieldLabelM.h + GAP + boxH + GAP;

  for (var i = 0; i < fields.length; i++) {
    var fy = y + i * fieldH;
    ctx.setFont(FONT.label);
    ctx.fillText(fields[i].toUpperCase(), PAD, fy);

    var active = buf.field === i;
    var boxY = fy + fieldLabelM.h + GAP;
    ctx.setFont(FONT.body);
    drawTextField(ctx, env, buf[keys[i]] || '', PAD, boxY, W - PAD * 2, boxH, 'field:' + i, { focused: active });
  }

  if (env.input.hit && env.input.hit.indexOf('field:') === 0) {
    buf.field = parseInt(env.input.hit.slice(6));
  }

  // Save button
  var saveY = y + fields.length * fieldH + GAP * 2;
  var saveW = 140;
  var saveH = 48;
  var saveX = Math.floor((W - saveW) / 2);
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'SAVE', saveX, saveY, saveW, saveH, 'save', { filled: !!buf.name.trim() });

  if (env.input.hit === 'save' && buf.name.trim()) {
    s.contacts.push({ name: buf.name.trim(), phone: buf.phone.trim(), email: buf.email.trim() });
    s.mode = 'list';
  }
}
