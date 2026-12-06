// Contacts — shared provider backed by the host contacts store.
//
// _contacts is module-level so multiple renders of the same widget
// instance see the same data; it's wiped on widget destroy / hot reload
// / process restart, which is fine — the next render kicks off a fresh
// sync via ensureSync().

var contactsProvider = require('./contacts');

var _contacts = [];
var _syncing = false;
var _syncError = null;
var _permState = 'unknown';   // 'unknown' | 'granted' | 'asked'
var _askedAt = 0;             // when the permission dialog went up
var ASK_GIVE_UP_MS = 10000;   // no answer by then: show the denied state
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
  if (contactsProvider.storeManaged(env)) { _permState = 'granted'; syncFromProvider(env); return; }
  if (_permState === 'granted') {
    if (!_syncing && _contacts.length === 0) syncFromProvider(env);
    return;
  }
  var generation = _generation;
  contactsProvider.checkAccess(env, function(granted) {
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
    _askedAt = Date.now();
    contactsProvider.requestAccess(env, function() {
      if (generation !== _generation) return;
      scheduleRerender(env);
    });
  });
}

module.exports = {
  name: 'app.contacts',
  params: {},

  init(env) {
    if (!contactsProvider.available(env)) return;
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
    if (!contactsProvider.available(env)) return false;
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
        if (inp.hit === 'retry') {
          if (_permState === 'asked') _permState = 'unknown';   // ask again
          _syncError = null;
          ensureSync(env);
        }
        if (inp.hit === 'contacts_settings') env.openUrl('app-settings:');
        if (inp.hit === 'add_new') {
          s.mode = 'add'; s.addBuf = {name:'', phone:'', email:'', field:0};
          s.searchFocus = null; _syncError = null; env.showKeyboard('text');
        }
        if (inp.hit && inp.hit.indexOf('contact:') === 0) {
          var c = filteredContacts(s)[parseInt(inp.hit.slice(8), 10)];
          if (c) env.navigate('view.contact@full()', {name:c.name, phone:c.phone, email:c.email || '', rawId:c.rawId});
        }
        // The list is the tree's ui.pageList (render-time paging is gone).
        else pageListInput(env, { stateKey: 'page' });
      }
      return true;
    });
  },

  // Retained tree (uiTreeMode) for the list: header, search field (its own
  // card: text, focus, caret), the + key, a status card and the contact list
  // (ui.pageList). The New contact form stays immediate (three fields).
  layout(env) {
    if (!contactsProvider.available(env) || env.state.mode === 'add' || !uiTreeMode(env)) return null;
    return listTree(env);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    if (!contactsProvider.available(env)) {
      drawUnavailable(ctx, env, 'Contacts',
                      'Contacts are unavailable on this device.');
      return;
    }

    var s = env.state;

    if (s.mode !== 'add') {
      ctx.clear(THEME.bg);
      if (!uiTreeMode(env)) uiPaintTree(ctx, env, listTree(env));
      return;
    }

    if (_firstRender) {
      _firstRender = false;
      ensureSync(env);
    }

    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);

    var y = drawHeader(ctx, env, 'New contact');
    renderAdd(ctx, env, s, W, H, y);
  },

  destroy(env) {
    _generation++;
    _contacts = []; _syncing = false;
    env.cancelTimers();
  }
};

// One retained block: the old immediate draw code in widget coordinates, its
// hit zones kept as layer hits, repainted only when deps change.
function card(key, x, y, w, h, deps, draw) {
  return ui.canvas({ key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
                     deps: deps, transition: _UI_CUT, draw: draw }).enter({ opacity: 1, scale: 1 });
}

// Contacts unreadable: access turned off (the common case; iOS asks once) or
// a provider error. Says which, and offers the Settings screen where access is
// turned back on when the host can open it, else asking again.
function deniedState(env, kids, my, error) {
  var W = env.w, H = env.h;
  var denied = /denied|not authori[sz]ed|permission/i.test(error);
  var settings = denied && typeof env.openUrl === 'function';
  var es = {
    title: denied ? 'Contacts access is off' : 'Could not load contacts',
    body: denied ? 'Allow Berrry to read your contacts in Settings, then come back.'
                 : 'Something went wrong reading the address book.',
    action: settings ? { label: 'Open Settings', id: 'contacts_settings' } : { label: 'Try again', id: 'retry' },
    hint: settings ? 'Then reopen Contacts.' : (denied ? null : String(error))
  };
  kids.push(card('err', 0, my, W, H - my, [es, W, my, pressing(env, 0, my, W, H - my)], function(ctx) {
    drawEmptyState(ctx, env, my, es);
  }));
  return ui.zstack({ key: 'contacts' }, kids);
}

function listTree(env) {
  var W = env.w, H = env.h, s = env.state;
  if (_firstRender) {
    _firstRender = false;
    ensureSync(env);
  }
  var kids = [ui.header(env, 'Contacts')];
  var y = uiHeaderHeight(env);

  // Round 4: the search field and a plain 2px "+" key share one row.
  var searchBoxH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP);
  var addBtnW = searchBoxH;
  var fieldW = W - PAD * 2 - addBtnW - GAP;
  var sy = y;
  var focused = s.searchFocus === 'search';
  // inputField asserts the keyboard every frame it draws; the card only
  // draws on a change, so keep the assertion here.
  if (focused && env.showKeyboard) env.showKeyboard('text');
  kids.push(card('search', PAD, sy, fieldW, searchBoxH,
    [String(s.searchBuf || ''), focused, hasFocus(env), env.cache('_fieldCursor:search') || null,
     env.cache('_fieldSelection:search') || null, pressing(env, PAD, sy, fieldW, searchBoxH),
     W, sy, fieldW, searchBoxH], function(ctx) {
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      inputField(ctx, env, s, 'searchBuf', {
        managed: true,
        id: 'search',
        focusKey: 'searchFocus',
        focusValue: 'search',
        x: PAD,
        y: sy,
        w: fieldW,
        h: searchBoxH,
        placeholder: 'Search...'
      });
    }));
  kids.push(card('add', PAD + fieldW + GAP, sy, addBtnW, searchBoxH,
    [W, sy, addBtnW, pressing(env, PAD + fieldW + GAP, sy, addBtnW, searchBoxH)], function(ctx) {
      ctx.setColor(THEME.ink);
      drawKey(ctx, env, null, PAD + fieldW + GAP, sy, addBtnW, searchBoxH, 'add_new', {
        draw: function(x0, y0, w0, h0) {
          var m = Math.floor(w0 * 0.25);
          drawIcon(ctx, 'plus', x0 + m, y0 + m, w0 - m * 2, h0 - m * 2);
        }
      });
    }));
  y += searchBoxH + GAP * 2;

  var my = y;
  function message(text, font, dy) {
    kids.push(card('msg', 0, my, W, H - my, [text, font, dy, W, my], function(ctx) {
      ctx.setColor(THEME.ink);
      ctx.setFont(font);
      centerText(ctx, text, my + dy, W);
    }));
    return ui.zstack({ key: 'contacts' }, kids);
  }

  if (_permState === 'asked' && Date.now() - _askedAt > ASK_GIVE_UP_MS) {
    env.cancelTimers();
    return deniedState(env, kids, my, 'Permission denied');
  }
  if (_permState !== 'granted') {
    env.timer(400);
    ensureSync(env);
    return message(_permState === 'asked'
      ? 'Waiting for contacts permission...'
      : 'Requesting contacts permission...', FONT.body, 80);
  }

  if (_syncing && _contacts.length === 0) {
    env.timer(200);
    return message('Loading contacts...', FONT.body, 80);
  }
  if (!_syncing) env.cancelTimers();

  if (_syncError) return deniedState(env, kids, my, _syncError);

  var filtered = filteredContacts(s);

  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body);
  var nameMetrics = mc.measureText('Mg');
  mc.setFont(FONT.small);
  var phoneMetrics = mc.measureText('Mg');
  mc.restore();
  var avSize = nameMetrics.height + phoneMetrics.height + GAP;
  var rowH = Math.max(avSize + GAP * 3, uiPx(env, 56), uiMinTouchPx(env));

  if (filtered.length === 0) {
    if (_contacts.length) return message('No matches', FONT.body, 60);
    var none = { title: 'No contacts yet', body: 'People you add here or in your phone\'s address book show up in this list.',
                 action: { label: 'Add contact', id: 'add_new' } };
    kids.push(card('msg', 0, my, W, H - my, [none, W, my], function(ctx) { drawEmptyState(ctx, env, my, none); }));
    return ui.zstack({ key: 'contacts' }, kids);
  }

  var pagerH = uiPagerHeight(env);
  var listH = H - y - GAP - pagerH;
  kids.push(ui.pageList(env, {
    items: filtered, y: y, h: listH, rowH: rowH, stateKey: 'page',
    // Rows show the filtered contacts' names and numbers.
    version: [filtered.map(function(c) { return [c.name, c.phone]; }), avSize, nameMetrics.height],
    renderItem: function(i, ix, iy, iw, ctx) {
      var c = filtered[i];
      var contactId = 'contact:' + i;
      var rowPressed = env.input.pressed === contactId;  // lint-render-input: allow

      if (rowPressed) {
        ctx.fillRect(0, iy, W, rowH);
        ctx.setColor(THEME.bg);
      }

      ctx.setFont(FONT.title, 'bold');
      var nameStr = typeof c.name === 'string' ? c.name : String(c.name);
      var initial = nameStr.charAt(0);
      var im = ctx.measureText(initial);
      ctx.fillText(initial,
        ix + Math.floor(avSize / 2) - Math.floor(im.width / 2),
        iy + Math.floor((rowH - im.height) / 2));

      // Name over a plain caption (the number), centred as a pair in the row.
      var textX = ix + avSize + GAP * 2;
      var pairTop = iy + Math.floor((rowH - avSize) / 2);
      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, nameStr, W - PAD - textX), textX, pairTop);
      ctx.setFont(FONT.small);
      ctx.fillText(c.phone || 'No phone', textX, pairTop + nameMetrics.height + GAP);

      if (rowPressed) ctx.setColor(THEME.ink);
      ctx.fillRect(PAD, iy + rowH - RULE, W - PAD * 2, RULE);
      env.hitZone(0, iy, W, rowH, contactId);
    }
  }));
  // The stdlib pager hides the arrow you cannot use, which left a lone chevron
  // in one bottom corner on the first and last page -- it reads as a broken
  // control rather than an end stop. Ghost the disabled one back in so the
  // pager stays symmetric.
  var perPage = Math.max(1, Math.floor(listH / rowH));
  var total = Math.max(1, Math.ceil(filtered.length / perPage));
  var page = Math.max(0, Math.min(total - 1, s.page || 0));
  var ghost = disabledArrowRects(env, page, total, PAD, y + listH, W - PAD * 2, pagerH);
  for (var gi = 0; gi < ghost.length; gi++) {
    (function(g) {
      kids.push(ui.canvas({ key: 'ghost_' + g.icon, x: g.x, y: g.y, w: g.w, h: g.h, z: 31, origin: 'widget',
        deps: [g.icon, g.x, g.y, g.w, g.h], transition: _UI_CUT,
        draw: function(ctx) {
          // Opaque white under it: a 0.3 ink blended into a clear texture
          // rounds one level off the same ink blended onto the page.
          ctx.setColor(THEME.bg);
          ctx.fillRect(g.x, g.y, g.w, g.h);
          ctx.setColor(THEME.ink);
          ctx.setAlpha(0.3);
          drawIcon(ctx, g.icon, g.x, g.y, g.w, g.h);
          ctx.setAlpha(1);
        } }).enter({ opacity: 1, scale: 1 }));
    })(ghost[gi]);
  }
  return ui.zstack({ key: 'contacts' }, kids);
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
// -> [{icon, x, y, w, h}] for the arrows to ghost.
function disabledArrowRects(env, page, total, x, y, w, h) {
  if (total <= 1) return [];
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
  var out = [];
  if (page <= 0) out.push({ icon: 'chevron_left', x: x, y: arrowY, w: arrowW, h: arrowH });
  if (page >= total - 1) out.push({ icon: 'chevron_right', x: x + w - arrowW, y: arrowY, w: arrowW, h: arrowH });
  return out;
}

function renderAdd(ctx, env, s, W, H, y) {
  var fields = ['Name', 'Phone', 'Email'];
  var keys = ['name', 'phone', 'email'];
  var buf = s.addBuf;
  // Round 4: the header says "New contact"; each field gets a caps section
  // label (the only capitals) one GAP above its box.
  var boxH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP);
  var fieldH = FONT.label + GAP + boxH + GAP * 3;
  for (var i = 0; i < fields.length; i++) {
    var fy = y + i * fieldH;
    var boxY = sectionLabel(ctx, env, fields[i], fy);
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

  var saveY = y + fields.length * fieldH;
  var saveW = W - PAD * 2;
  var saveH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
  drawButton(ctx, env, _syncing ? 'Saving...' : 'Save',
    PAD, saveY, saveW, saveH, 'save',
    { filled: !!buf.name.trim(), size: FONT.body });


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
