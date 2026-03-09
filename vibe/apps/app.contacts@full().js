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
    if (s.selected == null) s.selected = -1;
    if (s.scrollY == null) s.scrollY = 0;
    if (!s.searchBuf) s.searchBuf = '';
    if (s.mode == null) s.mode = 'list'; // list, detail, add
    if (!s.addBuf) s.addBuf = { name: '', phone: '', email: '', field: 0 };
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (env.input.key === 'Escape') {
      if (s.mode === 'detail' || s.mode === 'add') { s.mode = 'list'; s.selected = -1; return; }
      env.back(); return;
    }
    if (env.input.hit === 'back_btn') {
      if (s.mode === 'detail' || s.mode === 'add') { s.mode = 'list'; s.selected = -1; return; }
      env.back(); return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    ctx.setFont(18);
    var backLabel = (s.mode !== 'list') ? '< Back' : '< Home';
    ctx.fillText(backLabel, 12, 28);
    env.hitZone(0, 0, 120, 48, 'back_btn');
    var title = 'Contacts';
    var ttm = ctx.measureText(title);
    ctx.fillText(title, Math.floor((W - ttm.w) / 2), 28);

    if (s.mode === 'list') {
      renderList(ctx, env, s, W, H);
    } else if (s.mode === 'detail') {
      renderDetail(ctx, env, s, W, H);
    } else if (s.mode === 'add') {
      renderAdd(ctx, env, s, W, H);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function renderList(ctx, env, s, W, H) {
  // Search bar
  if (env.input.key === 'Backspace' && s.mode === 'list') {
    s.searchBuf = s.searchBuf.slice(0, -1);
  } else if (env.input.text && s.mode === 'list') {
    s.searchBuf += env.input.text;
  }

  var barY = 48;
  ctx.setFont(16);
  ctx.setAlpha(0.15);
  ctx.fillRect(16, barY, W - 32, 30);
  ctx.setAlpha(1);
  ctx.setColor('#000000');
  var searchDisplay = s.searchBuf || 'Search...';
  if (!s.searchBuf) ctx.setAlpha(0.35);
  ctx.fillText(searchDisplay, 24, barY + 20);
  ctx.setAlpha(1);

  // Add button
  ctx.setFont(20);
  ctx.fillText('+', W - 30, barY + 20);
  env.hitZone(W - 48, barY - 4, 48, 48, 'add_new');
  if (env.input.hit === 'add_new') {
    s.mode = 'add';
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    return;
  }

  // Filter contacts
  var query = s.searchBuf.toLowerCase();
  var filtered = [];
  for (var i = 0; i < s.contacts.length; i++) {
    if (!query || s.contacts[i].name.toLowerCase().indexOf(query) >= 0) {
      filtered.push({ idx: i, c: s.contacts[i] });
    }
  }

  // Sort alphabetically
  filtered.sort(function(a, b) { return a.c.name < b.c.name ? -1 : 1; });

  // Contact list
  ctx.clip(0, 90, W, H - 90);
  var rowH = 60;
  var listY = 90 - s.scrollY;

  for (var i = 0; i < filtered.length; i++) {
    var c = filtered[i].c;
    var y = listY + i * rowH;
    if (y + rowH < 90 || y > H) continue;

    // Avatar circle
    ctx.setFont(20);
    ctx.strokeRect(20, y + 8, 40, 40);
    var initial = c.name.charAt(0);
    var im = ctx.measureText(initial);
    ctx.fillText(initial, 40 - Math.floor(im.w / 2), y + 36);

    // Name and phone
    ctx.setFont(18);
    ctx.fillText(c.name, 72, y + 26);
    ctx.setFont(14);
    ctx.setAlpha(0.5);
    ctx.fillText(c.phone, 72, y + 44);
    ctx.setAlpha(1);

    // Separator
    ctx.setAlpha(0.1);
    ctx.drawLine(72, y + rowH - 1, W - 16, y + rowH - 1);
    ctx.setAlpha(1);

    env.hitZone(0, y, W, rowH, 'contact:' + filtered[i].idx);
  }
  ctx.unclip();

  // Handle contact tap
  if (env.input.hit && env.input.hit.startsWith('contact:')) {
    s.selected = parseInt(env.input.hit.slice(8));
    s.mode = 'detail';
  }

  // Scrolling
  if (env.input.swipe && env.input.swipe.active) {
    if (env.input.swipe.dir === 'up') s.scrollY += 100;
    if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 100);
  }

  // Empty state
  if (filtered.length === 0) {
    ctx.setFont(16);
    ctx.setAlpha(0.4);
    ctx.fillText('No contacts found', Math.floor(W / 2) - 60, 160);
    ctx.setAlpha(1);
  }
}

function renderDetail(ctx, env, s, W, H) {
  var c = s.contacts[s.selected];
  if (!c) { s.mode = 'list'; return; }

  // Large avatar
  var avY = 80;
  ctx.strokeRect(Math.floor(W / 2) - 40, avY, 80, 80);
  ctx.setFont(40);
  var im = ctx.measureText(c.name.charAt(0));
  ctx.fillText(c.name.charAt(0), Math.floor(W / 2) - Math.floor(im.w / 2), avY + 56);

  // Name
  ctx.setFont(28);
  var nm = ctx.measureText(c.name);
  ctx.fillText(c.name, Math.floor((W - nm.w) / 2), avY + 110);

  // Info fields
  var fieldY = avY + 150;
  ctx.setFont(14);
  ctx.setAlpha(0.5);
  ctx.fillText('PHONE', 24, fieldY);
  ctx.setAlpha(1);
  ctx.setFont(20);
  ctx.fillText(c.phone, 24, fieldY + 24);

  if (c.email) {
    fieldY += 60;
    ctx.setFont(14);
    ctx.setAlpha(0.5);
    ctx.fillText('EMAIL', 24, fieldY);
    ctx.setAlpha(1);
    ctx.setFont(20);
    ctx.fillText(c.email, 24, fieldY + 24);
  }

  // Delete button
  var delY = H - 60;
  ctx.setFont(16);
  ctx.setAlpha(0.5);
  var delLabel = 'Delete Contact';
  var dm = ctx.measureText(delLabel);
  ctx.fillText(delLabel, Math.floor((W - dm.w) / 2), delY);
  ctx.setAlpha(1);
  env.hitZone(Math.floor(W / 2) - 80, delY - 20, 160, 48, 'delete');

  if (env.input.hit === 'delete') {
    s.contacts.splice(s.selected, 1);
    s.mode = 'list';
    s.selected = -1;
  }
}

function renderAdd(ctx, env, s, W, H) {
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

  ctx.setFont(22);
  ctx.fillText('New Contact', Math.floor(W / 2) - 60, 70);

  var fieldY = 100;
  for (var i = 0; i < fields.length; i++) {
    var y = fieldY + i * 70;
    ctx.setFont(14);
    ctx.setAlpha(0.5);
    ctx.fillText(fields[i].toUpperCase(), 24, y + 10);
    ctx.setAlpha(1);

    // Input box
    var active = buf.field === i;
    if (active) {
      ctx.fillRect(20, y + 16, W - 40, 36);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.strokeRect(20, y + 16, W - 40, 36);
    }
    ctx.setFont(18);
    var val = buf[keys[i]] || '';
    ctx.fillText(val || (active ? '_' : ''), 28, y + 40);
    if (active) ctx.setColor('#000000');

    env.hitZone(20, y + 16, W - 40, 36, 'field:' + i);
  }

  // Field selection by tap
  if (env.input.hit && env.input.hit.startsWith('field:')) {
    buf.field = parseInt(env.input.hit.slice(6));
  }

  // Save button
  var saveY = fieldY + 230;
  ctx.setFont(20);
  if (buf.name.trim()) {
    ctx.fillRect(Math.floor(W / 2) - 60, saveY, 120, 40);
    ctx.setColor('#FFFFFF');
    ctx.fillText('Save', Math.floor(W / 2) - 20, saveY + 28);
    ctx.setColor('#000000');
    env.hitZone(Math.floor(W / 2) - 60, saveY, 120, 40, 'save');
  } else {
    ctx.setAlpha(0.3);
    ctx.strokeRect(Math.floor(W / 2) - 60, saveY, 120, 40);
    ctx.fillText('Save', Math.floor(W / 2) - 20, saveY + 28);
    ctx.setAlpha(1);
  }
  if (env.input.hit === 'save' && buf.name.trim()) {
    s.contacts.push({ name: buf.name.trim(), phone: buf.phone.trim(), email: buf.email.trim() });
    s.mode = 'list';
  }
}
