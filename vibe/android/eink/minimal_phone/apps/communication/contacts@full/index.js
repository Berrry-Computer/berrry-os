// Contacts — list/add/delete backed by the Android ContactsProvider.
//
// _contacts is module-level so multiple renders of the same widget
// instance see the same data; it's wiped on widget destroy / hot reload
// / process restart, which is fine — the next render kicks off a fresh
// sync via ensureSync().

var android = require('./_android.js');
var contactsProvider = require('./contacts');

var _contacts = [];
var _syncing = false;
var _syncError = null;
var _permState = 'unknown';   // 'unknown' | 'granted' | 'asked'
var _firstRender = true;

function scheduleRerender(env) {
  // Promise resolution alone doesn't drive the C main loop. env.timer is
  // a recurring interval — setting it to 50ms once is enough to land the
  // .then's state changes in a render; subsequent renders bring it back
  // to 0 / cancelTimers when idle.
  if (env && env.timer) env.timer(50);
}

function syncFromProvider(env) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  contactsProvider.list(env, { limit: 500 }).then(function(list) {
    _contacts = list;
    _syncing = false;
    env.log('contacts: sync got ' + list.length + ' rows');
    scheduleRerender(env);
  })['catch'](function(err) {
    _syncError = String(err);
    _syncing = false;
    env.log('contacts: sync failed: ' + err);
    scheduleRerender(env);
  });
}

function ensureSync(env) {
  if (_permState === 'granted') {
    if (!_syncing && _contacts.length === 0) syncFromProvider(env);
    return;
  }
  var act = env.jni.getActivity();
  android.hasContactsPermission(env, act, function(granted) {
    if (granted) {
      _permState = 'granted';
      syncFromProvider(env);
      return;
    }
    if (_permState === 'asked') {
      scheduleRerender(env);
      return;
    }
    _permState = 'asked';
    android.requestContactsPermission(env, act, function() {
      scheduleRerender(env);
    });
  });
}

module.exports = {
  name: 'app.contacts',
  params: {},

  init(env) {
    initState(env, {
      scrollY: 0,
      searchBuf: '',
      mode: 'list',
      addBuf: { name: '', phone: '', email: '', field: 0 }
    });
    _firstRender = true;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (_firstRender) {
      _firstRender = false;
      ensureSync(env);
    }

    if (s.mode === 'add' && backPressed(env)) {
      s.mode = 'list';
      return;
    }
    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Contacts');

    if (s.mode === 'add') {
      renderAdd(ctx, env, s, W, H, y);
    } else {
      renderList(ctx, env, s, W, H, y);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function renderList(ctx, env, s, W, H, y) {
  if (env.input.key === 'Backspace' && s.mode === 'list') {
    s.searchBuf = s.searchBuf.slice(0, -1);
  } else if (env.input.text && s.mode === 'list') {
    s.searchBuf += env.input.text;
  }

  ctx.setFont(FONT.body);
  var searchBoxH = FONT.body + PAD;
  var addBtnW = searchBoxH;
  var fieldW = W - PAD * 2 - addBtnW - GAP;
  drawTextField(ctx, env, s.searchBuf, PAD, y, fieldW, searchBoxH, 'search',
    { focused: true, placeholder: 'Search...' });
  drawIconButton(ctx, env, 'plus', PAD + fieldW + GAP, y, addBtnW, searchBoxH,
    'add_new');
  if (env.input.hit === 'add_new') {
    s.mode = 'add';
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    return;
  }

  y += searchBoxH + GAP;

  if (_permState !== 'granted') {
    ctx.setFont(FONT.body);
    centerText(ctx, _permState === 'asked'
      ? 'Waiting for contacts permission...'
      : 'Requesting contacts permission...', y + 80, W);
    env.timer(400);
    ensureSync(env);
    return;
  }

  if (_syncing && _contacts.length === 0) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Loading contacts...', y + 80, W);
    env.timer(200);
    return;
  }

  if (_syncError) {
    ctx.setFont(FONT.small);
    ctx.fillText('Sync error: ' + _syncError, PAD, y);
    y += FONT.small + GAP;
  }

  var query = s.searchBuf.toLowerCase();
  var filtered = [];
  for (var i = 0; i < _contacts.length; i++) {
    var c = _contacts[i];
    if (!query || (c.name || '').toLowerCase().indexOf(query) >= 0) {
      filtered.push(c);
    }
  }
  filtered.sort(function(a, b) {
    return (a.name || '') < (b.name || '') ? -1 : 1;
  });

  ctx.setFont(FONT.body);
  var nameMetrics = ctx.measureText('Mg');
  ctx.setFont(FONT.label);
  var phoneMetrics = ctx.measureText('Mg');
  var avSize = nameMetrics.height + phoneMetrics.height + GAP;
  var rowH = avSize + GAP * 2;

  if (filtered.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx,
      _contacts.length === 0 ? 'No contacts yet' : 'No matches',
      y + 60, W);
    return;
  }

  scrollList(ctx, env, {
    items: filtered, y: y, h: H - y, rowH: rowH,
    renderItem: function(i, ix, iy, iw) {
      var c = filtered[i];
      var contactId = 'contact:' + i;
      var rowPressed = env.input.pressed === contactId;

      if (rowPressed) {
        ctx.fillRect(0, iy, W, rowH);
        ctx.setColor('#FFFFFF');
      }

      ctx.setFont(FONT.heading);
      var nameStr = typeof c.name === 'string' ? c.name : String(c.name);
      var initial = nameStr.charAt(0);
      var im = ctx.measureText(initial);
      ctx.fillText(initial,
        ix + Math.floor(avSize / 2) - Math.floor(im.width / 2),
        iy + GAP + Math.floor((avSize - im.height) / 2));

      var textX = ix + avSize + GAP * 2;
      ctx.setFont(FONT.body);
      var nameM = ctx.measureText(c.name);
      ctx.fillText(c.name, textX, iy + Math.floor(rowH / 2) - nameM.height);
      ctx.setFont(FONT.label);
      ctx.fillText(c.phone || '(no phone)', textX, iy + Math.floor(rowH / 2) + GAP);

      if (rowPressed) ctx.setColor('#000000');
      ctx.fillRect(PAD, iy + rowH - RULE, W - PAD * 2, RULE);
      env.hitZone(0, iy, W, rowH, contactId);
    }
  });

  if (env.input.hit && env.input.hit.indexOf('contact:') === 0) {
    var idx = parseInt(env.input.hit.slice(8), 10);
    var c = filtered[idx];
    if (c) {
      env.navigate('view.contact@full()', {
        name: c.name,
        phone: c.phone,
        email: c.email || '',
        rawId: c.rawId
      });
    }
  }
}

function renderAdd(ctx, env, s, W, H, y) {
  var fields = ['Name', 'Phone', 'Email'];
  var keys = ['name', 'phone', 'email'];
  var buf = s.addBuf;

  if (env.input.key === 'Tab') {
    buf.field = (buf.field + 1) % 3;
  } else if (env.input.key === 'Backspace') {
    var k = keys[buf.field];
    buf[k] = buf[k].slice(0, -1);
  } else if (env.input.key === 'Enter' && buf.name.trim()) {
    saveNewContact(env, s);
    return;
  } else if (env.input.text) {
    buf[keys[buf.field]] += env.input.text;
  }

  y += GAP;
  ctx.setFont(FONT.title);
  centerText(ctx, 'NEW CONTACT', y, W);
  y += FONT.title + GAP * 2;

  ctx.setFont(FONT.label);
  var fieldLabelM = ctx.measureText('Mg');
  ctx.setFont(FONT.body);
  var fieldInputM = ctx.measureText('Mg');
  var boxH = fieldInputM.height + PAD;
  var fieldH = fieldLabelM.height + GAP + boxH + GAP;

  for (var i = 0; i < fields.length; i++) {
    var fy = y + i * fieldH;
    ctx.setFont(FONT.label);
    ctx.fillText(fields[i].toUpperCase(), PAD, fy);
    var boxY = fy + fieldLabelM.height + GAP;
    ctx.setFont(FONT.body);
    drawTextField(ctx, env, buf[keys[i]] || '', PAD, boxY, W - PAD * 2, boxH,
      'field:' + i, { focused: buf.field === i });
  }

  if (env.input.hit && env.input.hit.indexOf('field:') === 0) {
    buf.field = parseInt(env.input.hit.slice(6));
  }

  var saveY = y + fields.length * fieldH + GAP * 2;
  ctx.setFont(FONT.body);
  var saveW = Math.max(140, ctx.measureText('SAVE').width + PAD * 4);
  var saveH = FONT.body + PAD;
  drawButton(ctx, env, _syncing ? 'SAVING...' : 'SAVE',
    Math.floor((W - saveW) / 2), saveY, saveW, saveH, 'save',
    { filled: !!buf.name.trim() });

  if (env.input.hit === 'save' && buf.name.trim() && !_syncing) {
    saveNewContact(env, s);
  }

  if (_syncError) {
    ctx.setFont(FONT.small);
    centerText(ctx, _syncError, saveY + saveH + GAP * 2, W);
  }
}

function saveNewContact(env, s) {
  var buf = s.addBuf;
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  var payload = {
    name: buf.name.trim(),
    phone: buf.phone.trim(),
    email: buf.email.trim()
  };
  env.log('contacts: saving ' + JSON.stringify(payload));
  contactsProvider.add(env, payload).then(function(rawId) {
    env.log('contacts: saved rawId=' + rawId);
    _syncing = false;
    s.mode = 'list';
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    syncFromProvider(env);
    scheduleRerender(env);
  })['catch'](function(err) {
    env.log('contacts: save failed: ' + err);
    _syncError = 'Save failed: ' + err;
    _syncing = false;
    scheduleRerender(env);
  });
}

