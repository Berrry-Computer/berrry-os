// Contacts — shared provider backed by the host contacts store.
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
var _generation = 0;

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
  var generation = _generation;
  Promise.resolve().then(function() { return contactsProvider.list(env, { limit: 500 }); }).then(function(list) {
    if (generation !== _generation) return;
    _contacts = list;
    _syncing = false;
    env.log('contacts: sync got ' + list.length + ' rows');
    scheduleRerender(env);
  })['catch'](function(err) {
    if (generation !== _generation) return;
    _contacts = [];
    _syncError = String(err);
    _syncing = false;
    env.log('contacts: sync failed: ' + err);
    scheduleRerender(env);
  });
}

function ensureSync(env) {
  if (env.contacts) { _permState = 'granted'; syncFromProvider(env); return; }
  if (_permState === 'granted') {
    if (!_syncing && _contacts.length === 0) syncFromProvider(env);
    return;
  }
  var act = env.jni.getActivity();
  var generation = _generation;
  android.hasContactsPermission(env, act, function(granted) {
    if (generation !== _generation) return;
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
      if (generation !== _generation) return;
      scheduleRerender(env);
    });
  });
}

module.exports = {
  name: 'app.contacts',
  params: {},

  init(env) {
    if (!env.contacts && !hasJni(env, 'contactsProvider')) return;
    _generation++;
    _contacts = []; _syncing = false; _syncError = null; _permState = 'unknown';
    initState(env, {
      scrollY: 0,
      searchBuf: '',
      mode: 'list',
      addBuf: { name: '', phone: '', email: '', field: 0 }
    });
    _firstRender = true;
  },

  onInput(events, env) {
    if (!env.contacts && !hasJni(env, 'contactsProvider')) return false;
    return eachInputEvent(env, events, function (env) {
      var s = env.state, inp = env.input || {};
      if (backPressed(env)) {
        if (s.mode === 'add') { s.mode = 'list'; env.hideKeyboard(); return claimed(); }
        if (s.searchFocus) { s.searchFocus = null; env.hideKeyboard(); return claimed(); }
        return true;
      }
      if (s.mode === 'add') {
        if (inp.key === 'Tab') s.addBuf.field = ((s.addBuf.field || 0) + 1) % 3;
        var keys = ['name', 'phone', 'email'];
        var submitted = false;
        for (var i = 0; i < keys.length; i++) {
          var result = fieldInput(env, s.addBuf, keys[i], {id:'field:' + i, focusKey:'field', focusValue:i});
          submitted = submitted || result.submitted;
        }
        if ((submitted || inp.hit === 'save') && s.addBuf.name.trim() && !_syncing) saveNewContact(env, s);
      } else {
        fieldInput(env, s, 'searchBuf', {id:'search', focusKey:'searchFocus', focusValue:'search'});
        if (inp.hit === 'retry') ensureSync(env);
        if (inp.hit === 'add_new') {
          s.mode = 'add'; s.addBuf = {name:'', phone:'', email:'', field:0};
          s.searchFocus = null; _syncError = null; env.showKeyboard('text');
        }
        if (inp.hit && inp.hit.indexOf('contact:') === 0) {
          var c = filteredContacts(s)[parseInt(inp.hit.slice(8), 10)];
          if (c) env.navigate('view.contact@full()', {name:c.name, phone:c.phone, email:c.email || '', rawId:c.rawId});
        }
      }
      return true;
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    if (!env.contacts && !hasJni(env, 'contactsProvider')) {
      drawUnavailable(ctx, env, 'Contacts',
                      'Contacts are unavailable on this device.');
      return;
    }

    var s = env.state;

    if (_firstRender) {
      _firstRender = false;
      ensureSync(env);
    }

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
    _generation++;
    _contacts = []; _syncing = false;
    env.cancelTimers();
  }
};

function renderList(ctx, env, s, W, H, y) {
  ctx.setFont(FONT.body);
  var searchBoxH = FONT.body + PAD;
  var addBtnW = searchBoxH;
  var fieldW = W - PAD * 2 - addBtnW - GAP;
  inputField(ctx, env, s, 'searchBuf', {
    managed: true,
    id: 'search',
    focusKey: 'searchFocus',
    focusValue: 'search',
    x: PAD,
    y: y,
    w: fieldW,
    h: searchBoxH,
    placeholder: 'Search...'
  });
  drawIconButton(ctx, env, 'plus', PAD + fieldW + GAP, y, addBtnW, searchBoxH,
    'add_new');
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
  if (!_syncing) env.cancelTimers();

  if (_syncError) {
    ctx.setFont(FONT.small);
    ctx.fillText('Sync error: ' + _syncError, PAD, y);
    y += FONT.small + GAP;
    drawButton(ctx, env, 'Retry', PAD, y, 140, FONT.body + PAD, 'retry');
    y += FONT.body + PAD + GAP;
  }

  var filtered = filteredContacts(s);

  ctx.setFont(FONT.body);
  var nameMetrics = ctx.measureText('Mg');
  ctx.setFont(FONT.label);
  var phoneMetrics = ctx.measureText('Mg');
  var avSize = nameMetrics.height + phoneMetrics.height + GAP;
  var rowH = avSize + GAP * 2;

  if (filtered.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx,
      _syncError ? 'Unable to load contacts' : (_contacts.length === 0 ? 'No contacts yet' : 'No matches'),
      y + 60, W);
    return;
  }

  var pagerH = uiPagerHeight(env);
  var listH = H - y - GAP - pagerH;
  var pager = pageList(ctx, env, {
    items: filtered, y: y, h: listH, rowH: rowH,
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
  // The stdlib pager hides the arrow you cannot use, which left a lone chevron
  // in one bottom corner on the first and last page -- it reads as a broken
  // control rather than an end stop. Ghost the disabled one back in so the
  // pager stays symmetric.
  drawDisabledPagerArrow(ctx, env, pager.page, pager.totalPages,
                         PAD, y + listH, W - PAD * 2, pagerH);

}

function filteredContacts(s) {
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

  return filtered;
}

// Ghost of the arrow drawPageIndicator omits at the ends of a clamped pager.
// Geometry mirrors drawPageIndicator so the ghost lands on the live arrow's
// baseline; decorative gray only, the live chrome stays pure black.
function drawDisabledPagerArrow(ctx, env, page, total, x, y, w, h) {
  if (total <= 1) return;
  if (y + h >= env.h - uiFooterBottomPad(env)) {
    var safeX = uiFooterHorizontalInset(env);
    x = safeX;
    w = env.w - safeX * 2;
    y = env.h - uiFooterBottomPad(env) - h;
  }
  var insetY = Math.max(4, Math.floor(h * 0.08));
  var innerY = y + insetY;
  var innerH = Math.max(28, h - insetY * 2);
  var arrowW = uiIconSize(env, 44, { min: 36, max: 56, gain: 0.6 });
  var arrowH = Math.min(innerH, arrowW);
  var arrowY = innerY + Math.floor(innerH / 2) - Math.floor(arrowH / 2);
  ctx.setColor('#000000');
  ctx.setAlpha(0.3);
  if (page <= 0) drawIcon(ctx, 'chevron_left', x, arrowY, arrowW, arrowH);
  if (page >= total - 1) drawIcon(ctx, 'chevron_right', x + w - arrowW, arrowY, arrowW, arrowH);
  ctx.setAlpha(1);
}

function renderAdd(ctx, env, s, W, H, y) {
  var fields = ['Name', 'Phone', 'Email'];
  var keys = ['name', 'phone', 'email'];
  var buf = s.addBuf;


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
    var field = inputField(ctx, env, buf, keys[i], {
      managed: true,
      id: 'field:' + i,
      focusKey: 'field',
      focusValue: i,
      x: PAD,
      y: boxY,
      w: W - PAD * 2,
      h: boxH
    });
  }

  var saveY = y + fields.length * fieldH + GAP * 2;
  ctx.setFont(FONT.body);
  var saveW = Math.max(140, ctx.measureText('SAVE').width + PAD * 4);
  var saveH = FONT.body + PAD;
  drawButton(ctx, env, _syncing ? 'SAVING...' : 'SAVE',
    Math.floor((W - saveW) / 2), saveY, saveW, saveH, 'save',
    { filled: !!buf.name.trim() });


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
  var generation = _generation;
  Promise.resolve().then(function() { return contactsProvider.add(env, payload); }).then(function(rawId) {
    if (generation !== _generation) return;
    env.log('contacts: saved rawId=' + rawId);
    _syncing = false;
    s.mode = 'list';
    s.searchFocus = null;
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    env.hideKeyboard();
    syncFromProvider(env);
    scheduleRerender(env);
  })['catch'](function(err) {
    if (generation !== _generation) return;
    env.log('contacts: save failed: ' + err);
    _syncError = 'Save failed: ' + err;
    _syncing = false;
    scheduleRerender(env);
  });
}
