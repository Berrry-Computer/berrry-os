// Contacts — list/add/delete backed by the Android ContactsProvider.
//
// State model:
//   env.cache('list')      — last-known list ({rawId,name,phone,email,..})
//                            populated on every successful sync;
//                            survives hot reload, dies on process restart
//   env.state.scrollY etc  — pure UI state (scroll, search buffer,
//                            mode flag, add-form buffer)
//
// We deliberately do not persist contacts under env.state — the provider
// is the source of truth and the cache is just a render hint so the first
// frame doesn't show "Loading…".

var android = require('./_android.js');
var contactsProvider = require('./contacts');

var _syncing = false;
var _syncError = null;
var _permState = 'unknown';   // 'unknown' | 'granted' | 'asked'

function syncFromProvider(env) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;
  contactsProvider.list(env, { limit: 500 }).then(function(list) {
    env.cache('list', list);
    _syncing = false;
    env.log('contacts: sync got ' + list.length + ' rows');
  })['catch'](function(err) {
    _syncError = String(err);
    _syncing = false;
    env.log('contacts: sync failed: ' + err);
  });
}

function ensurePermissionThenSync(env) {
  if (_permState === 'granted') return;
  var act = env.jni.getActivity();
  android.hasContactsPermission(env, act, function(granted) {
    if (granted) {
      _permState = 'granted';
      syncFromProvider(env);
      return;
    }
    if (_permState === 'asked') {
      // Already asked once this session; poll again next frame.
      android.hasContactsPermission(env, act, function(g2) {
        if (g2) { _permState = 'granted'; syncFromProvider(env); }
      });
      return;
    }
    _permState = 'asked';
    android.requestContactsPermission(env, act, function() {
      // Reply comes back via onRequestPermissionsResult which we don't
      // observe; next render-tick poll picks it up.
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
    ensurePermissionThenSync(env);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // In add mode, Back returns to list view instead of exiting the app.
    if (s.mode === 'add' && backPressed(env)) {
      s.mode = 'list';
      return;
    }
    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CONTACTS');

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

  var contacts = env.cache('list') || [];

  ctx.setFont(FONT.body);
  var searchBoxH = FONT.body + PAD;
  var addBtnW = searchBoxH;
  var syncBtnW = Math.max(searchBoxH, ctx.measureText('Sync').width + PAD);
  var fieldW = W - PAD * 2 - addBtnW - syncBtnW - GAP * 2;
  drawTextField(ctx, env, s.searchBuf, PAD, y, fieldW, searchBoxH, 'search',
    { focused: true, placeholder: 'Search...' });

  drawIconButton(ctx, env, 'plus', PAD + fieldW + GAP, y, addBtnW, searchBoxH,
    'add_new');
  if (env.input.hit === 'add_new') {
    s.mode = 'add';
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    return;
  }

  drawButton(ctx, env, _syncing ? '...' : 'Sync',
    PAD + fieldW + GAP + addBtnW + GAP, y, syncBtnW, searchBoxH, 'sync_btn');
  if (env.input.hit === 'sync_btn' && !_syncing) {
    if (_permState !== 'granted') ensurePermissionThenSync(env);
    else syncFromProvider(env);
  }

  y += searchBoxH + GAP;

  // Permission gate UI — first launch or denied.
  if (_permState !== 'granted') {
    ctx.setFont(FONT.body);
    centerText(ctx, _permState === 'asked'
      ? 'Waiting for contacts permission...'
      : 'Contacts permission needed', y + 80, W);
    ctx.setFont(FONT.small);
    centerText(ctx, 'Tap Sync above to (re)request.', y + 110, W);
    env.timer(500);  // re-check
    if (_permState === 'asked') ensurePermissionThenSync(env);
    return;
  }

  if (_syncing && contacts.length === 0) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Loading contacts...', y + 80, W);
    env.timer(300);
    return;
  }

  if (_syncError) {
    ctx.setFont(FONT.small);
    ctx.fillText('Sync error: ' + _syncError, PAD, y);
    y += FONT.small + GAP;
  }

  var query = s.searchBuf.toLowerCase();
  var filtered = [];
  for (var i = 0; i < contacts.length; i++) {
    var c = contacts[i];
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
      contacts.length === 0 ? 'No contacts yet' : 'No matches',
      y + 60, W);
    return;
  }

  scrollList(ctx, env, {
    items: filtered, y: y, h: H - y, rowH: rowH,
    renderItem: function(i, ix, iy, iw) {
      var c = filtered[i];
      var contactId = 'contact:' + (c.rawId || i);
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
      ctx.fillText(c.phone, textX, iy + Math.floor(rowH / 2) + GAP);

      if (rowPressed) ctx.setColor('#000000');
      ctx.fillRect(PAD, iy + rowH - RULE, W - PAD * 2, RULE);
      env.hitZone(0, iy, W, rowH, contactId);
    }
  });

  if (env.input.hit && env.input.hit.indexOf('contact:') === 0) {
    var ridStr = env.input.hit.slice(8);
    var rid = parseInt(ridStr, 10);
    var c = null;
    for (var k = 0; k < contacts.length; k++) {
      if (contacts[k].rawId === rid || k === rid) { c = contacts[k]; break; }
    }
    if (c) {
      env.navigate('view.contact@full()', {
        name: c.name,
        phone: c.phone,
        email: c.email || '',
        rawId: c.rawId
      });
    }
  }

  // Promise resolution doesn't drive the main loop — keep render firing
  // while async work is in flight so the cache update is picked up.
  if (_syncing) env.timer(300);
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

  // Re-render while the insert is in flight so completion lands visibly.
  if (_syncing) env.timer(300);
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
    syncFromProvider(env);  // refresh cache
  })['catch'](function(err) {
    env.log('contacts: save failed: ' + err);
    _syncError = 'Save failed: ' + err;
    _syncing = false;
  });
}
