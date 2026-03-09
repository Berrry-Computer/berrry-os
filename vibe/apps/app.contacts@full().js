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
    if (s.mode == null) s.mode = 'list';
    if (!s.addBuf) s.addBuf = { name: '', phone: '', email: '', field: 0 };
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var PAD = 20;
    var GAP = 8;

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
    ctx.setAlpha(1);

    // Header
    var y = PAD;
    ctx.setFont(18);
    var backLabel = (s.mode !== 'list') ? '< Back' : '< Home';
    ctx.fillText(backLabel, PAD, y);
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');
    ctx.setFont(22);
    var ttm = ctx.measureText('CONTACTS');
    ctx.fillText('CONTACTS', Math.floor((W - ttm.w) / 2), y);
    y += ttm.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    if (s.mode === 'list') {
      renderList(ctx, env, s, W, H, y, PAD, GAP);
    } else if (s.mode === 'detail') {
      renderDetail(ctx, env, s, W, H, y, PAD, GAP);
    } else if (s.mode === 'add') {
      renderAdd(ctx, env, s, W, H, y, PAD, GAP);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function renderList(ctx, env, s, W, H, y, PAD, GAP) {
  // Search bar
  if (env.input.key === 'Backspace' && s.mode === 'list') {
    s.searchBuf = s.searchBuf.slice(0, -1);
  } else if (env.input.text && s.mode === 'list') {
    s.searchBuf += env.input.text;
  }

  ctx.setFont(16);
  var searchM = ctx.measureText('Search...');
  var searchBoxH = searchM.h + PAD;
  ctx.strokeRect(PAD, y, W - PAD * 2, searchBoxH);
  var searchDisplay = s.searchBuf || 'Search...';
  if (!s.searchBuf) ctx.setAlpha(0.6);
  var sm = ctx.measureText(searchDisplay);
  ctx.fillText(searchDisplay, PAD + GAP, y + Math.floor((searchBoxH - sm.h) / 2));
  ctx.setAlpha(1);

  // Add button
  ctx.setFont(20);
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

  // Contact list — derive row height from text metrics
  ctx.setFont(18);
  var nameMetrics = ctx.measureText('Mg');
  ctx.setFont(15);
  var phoneMetrics = ctx.measureText('Mg');
  var avSize = nameMetrics.h + phoneMetrics.h + GAP;
  var rowH = avSize + GAP * 2;
  ctx.clip(0, y, W, H - y);

  var hit = env.input.pressed || env.input.hit;
  for (var i = 0; i < filtered.length; i++) {
    var c = filtered[i].c;
    var ry = y + i * rowH - s.scrollY;
    if (ry + rowH < y || ry > H) continue;

    var contactId = 'contact:' + filtered[i].idx;
    var rowPressed = hit === contactId;

    // Invert row on press
    if (rowPressed) {
      ctx.fillRect(0, ry, W, rowH);
      ctx.setColor('#FFFFFF');
    }

    // Avatar box — sized to match row content
    ctx.setFont(20);
    ctx.strokeRect(PAD, ry + GAP, avSize, avSize);
    var initial = c.name.charAt(0);
    var im = ctx.measureText(initial);
    ctx.fillText(initial, PAD + Math.floor(avSize / 2) - Math.floor(im.w / 2), ry + GAP + Math.floor((avSize - im.h) / 2));

    // Name and phone
    var textX = PAD + avSize + GAP * 2;
    ctx.setFont(18);
    var nameM = ctx.measureText(c.name);
    ctx.fillText(c.name, textX, ry + Math.floor(rowH / 2) - nameM.h);
    ctx.setFont(15);
    if (!rowPressed) ctx.setAlpha(0.7);
    var phoneM = ctx.measureText(c.phone);
    ctx.fillText(c.phone, textX, ry + Math.floor(rowH / 2) + GAP);
    ctx.setAlpha(1);

    if (rowPressed) ctx.setColor('#000000');

    // Row separator
    ctx.fillRect(textX, ry + rowH - 1, W - textX - PAD, 1);

    env.hitZone(0, ry, W, rowH, contactId);
  }
  ctx.unclip();

  // Handle contact tap
  if (env.input.hit && env.input.hit.indexOf('contact:') === 0) {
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
    ctx.setAlpha(0.6);
    var msg = 'No contacts found';
    var mm = ctx.measureText(msg);
    ctx.fillText(msg, Math.floor((W - mm.w) / 2), y + 60);
    ctx.setAlpha(1);
  }
}

function renderDetail(ctx, env, s, W, H, y, PAD, GAP) {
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
  ctx.setFont(28);
  var nm = ctx.measureText(c.name);
  ctx.fillText(c.name, Math.floor((W - nm.w) / 2), y);
  y += nm.h + GAP * 3;

  // Fields
  ctx.setFont(15);
  ctx.setAlpha(0.7);
  var phLab = ctx.measureText('PHONE');
  ctx.fillText('PHONE', PAD, y);
  ctx.setAlpha(1);
  y += phLab.h + GAP;
  ctx.setFont(20);
  var phVal = ctx.measureText(c.phone);
  ctx.fillText(c.phone, PAD, y);
  y += phVal.h + GAP * 2;

  if (c.email) {
    ctx.setFont(15);
    ctx.setAlpha(0.7);
    var emLab = ctx.measureText('EMAIL');
    ctx.fillText('EMAIL', PAD, y);
    ctx.setAlpha(1);
    y += emLab.h + GAP;
    ctx.setFont(20);
    var emVal = ctx.measureText(c.email);
    ctx.fillText(c.email, PAD, y);
    y += emVal.h + GAP * 2;
  }

  // Delete
  var delY = H - PAD * 3;
  ctx.setFont(16);
  var delLabel = 'DELETE CONTACT';
  var dm = ctx.measureText(delLabel);
  ctx.strokeRect(Math.floor((W - dm.w) / 2) - PAD, delY, dm.w + PAD * 2, 48);
  ctx.fillText(delLabel, Math.floor((W - dm.w) / 2), delY + Math.floor((48 - dm.h) / 2));
  env.hitZone(Math.floor((W - dm.w) / 2) - PAD, delY, dm.w + PAD * 2, 48, 'delete');

  if (env.input.hit === 'delete') {
    s.contacts.splice(s.selected, 1);
    s.mode = 'list';
    s.selected = -1;
  }
}

function renderAdd(ctx, env, s, W, H, y, PAD, GAP) {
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
  ctx.setFont(22);
  var ntm = ctx.measureText('NEW CONTACT');
  ctx.fillText('NEW CONTACT', Math.floor((W - ntm.w) / 2), y);
  y += ntm.h + GAP * 2;

  // Derive field height from text metrics
  ctx.setFont(15);
  var fieldLabelM = ctx.measureText('Mg');
  ctx.setFont(18);
  var fieldInputM = ctx.measureText('Mg');
  var boxH = fieldInputM.h + PAD;
  var fieldH = fieldLabelM.h + GAP + boxH + GAP;

  for (var i = 0; i < fields.length; i++) {
    var fy = y + i * fieldH;
    ctx.setFont(15);
    ctx.setAlpha(0.7);
    ctx.fillText(fields[i].toUpperCase(), PAD, fy);
    ctx.setAlpha(1);

    var active = buf.field === i;
    var boxY = fy + fieldLabelM.h + GAP;
    if (active) {
      ctx.fillRect(PAD, boxY, W - PAD * 2, boxH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.strokeRect(PAD, boxY, W - PAD * 2, boxH);
    }
    ctx.setFont(18);
    var val = buf[keys[i]] || '';
    var valM = ctx.measureText(val || (active ? '_' : ''));
    ctx.fillText(val || (active ? '_' : ''), PAD + GAP, boxY + Math.floor((boxH - valM.h) / 2));
    if (active) ctx.setColor('#000000');

    env.hitZone(PAD, boxY, W - PAD * 2, boxH, 'field:' + i);
  }

  // Field selection by tap
  if (env.input.hit && env.input.hit.indexOf('field:') === 0) {
    buf.field = parseInt(env.input.hit.slice(6));
  }

  // Save button
  var saveY = y + fields.length * fieldH + GAP * 2;
  var saveW = 140;
  var saveH = 48;
  var saveX = Math.floor((W - saveW) / 2);
  ctx.setFont(18);
  if (buf.name.trim()) {
    ctx.fillRect(saveX, saveY, saveW, saveH);
    ctx.setColor('#FFFFFF');
    var sm = ctx.measureText('SAVE');
    ctx.fillText('SAVE', saveX + Math.floor((saveW - sm.w) / 2), saveY + Math.floor((saveH - sm.h) / 2));
    ctx.setColor('#000000');
    env.hitZone(saveX, saveY, saveW, saveH, 'save');
  } else {
    ctx.setAlpha(0.6);
    ctx.strokeRect(saveX, saveY, saveW, saveH);
    var sm2 = ctx.measureText('SAVE');
    ctx.fillText('SAVE', saveX + Math.floor((saveW - sm2.w) / 2), saveY + Math.floor((saveH - sm2.h) / 2));
    ctx.setAlpha(1);
  }
  if (env.input.hit === 'save' && buf.name.trim()) {
    s.contacts.push({ name: buf.name.trim(), phone: buf.phone.trim(), email: buf.email.trim() });
    s.mode = 'list';
  }
}
