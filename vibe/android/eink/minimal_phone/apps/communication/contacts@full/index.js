var _syncing = false;
var _syncError = null;

function syncPhoneContacts(env, callback) {
  if (_syncing) return;
  _syncing = true;
  _syncError = null;

  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [], function(err, resolver) {
    if (err || !resolver) { _syncing = false; _syncError = err || 'No resolver'; callback([]); return; }

    var uri = null;
    env.jni.getStaticField('android/provider/ContactsContract$CommonDataKinds$Phone', 'CONTENT_URI', 'Landroid/net/Uri;', function(err2, uriHandle) {
      if (err2 || !uriHandle) { _syncing = false; _syncError = 'No contacts URI'; env.jni.release(resolver); callback([]); return; }
      uri = uriHandle;

      env.jni.newArray('java/lang/String', ['display_name', 'data1', 'data4'], function(err3, projection) {
        if (err3) { _syncing = false; env.jni.release(resolver); env.jni.release(uri); callback([]); return; }

        env.jni.call(resolver, 'query',
          '(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;',
          [uri, projection, null, null, 'display_name ASC'], function(err4, cursor) {
            env.jni.release(projection);
            env.jni.release(uri);
            if (err4 || !cursor) { _syncing = false; env.jni.release(resolver); callback([]); return; }

            readCursor(env, cursor, resolver, callback);
          });
      });
    });
  });
}

function readCursor(env, cursor, resolver, callback) {
  var contacts = [];
  var seen = {};

  function readNext() {
    env.jni.call(cursor, 'moveToNext', '()Z', [], function(err, hasNext) {
      if (err || !hasNext) {
        env.jni.call(cursor, 'close', '()V', [], function() {});
        env.jni.release(cursor);
        env.jni.release(resolver);
        _syncing = false;
        callback(contacts);
        return;
      }

      env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [0], function(e1, name) {
        env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [1], function(e2, phone) {
          if (name && phone) {
            var key = name + '|' + phone;
            if (!seen[key]) {
              seen[key] = true;
              contacts.push({ name: name, phone: phone, email: '', source: 'phone' });
            }
          }
          if (contacts.length >= 500) {
            env.jni.call(cursor, 'close', '()V', [], function() {});
            env.jni.release(cursor);
            env.jni.release(resolver);
            _syncing = false;
            callback(contacts);
            return;
          }
          readNext();
        });
      });
    });
  }

  readNext();
}

module.exports = {
  name: 'app.contacts',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.contacts) s.contacts = [];
    initState(env, { selected: -1, scrollY: 0, searchBuf: '', mode: 'list', synced: false });
    if (!s.addBuf) s.addBuf = { name: '', phone: '', email: '', field: 0 };

    if (!s.synced) {
      syncPhoneContacts(env, function(phoneContacts) {
        mergeContacts(s, phoneContacts);
        s.synced = true;
      });
    }
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      if (s.mode === 'detail' || s.mode === 'add') { s.mode = 'list'; s.selected = -1; return; }
    }
    if (handleBack(env)) return;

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

  destroy(env) {
    env.cancelTimers();
  }
};

function mergeContacts(s, phoneContacts) {
  var existing = {};
  for (var i = 0; i < s.contacts.length; i++) {
    existing[s.contacts[i].name + '|' + s.contacts[i].phone] = true;
  }
  for (var i = 0; i < phoneContacts.length; i++) {
    var c = phoneContacts[i];
    if (!existing[c.name + '|' + c.phone]) {
      s.contacts.push(c);
    }
  }
}

function renderList(ctx, env, s, W, H, y) {
  if (env.input.key === 'Backspace' && s.mode === 'list') {
    s.searchBuf = s.searchBuf.slice(0, -1);
  } else if (env.input.text && s.mode === 'list') {
    s.searchBuf += env.input.text;
  }

  ctx.setFont(FONT.body);
  var searchBoxH = 48;
  var addBtnW = 48;
  var syncBtnW = 48;
  var fieldW = W - PAD * 2 - addBtnW - syncBtnW - GAP * 2;
  drawTextField(ctx, env, s.searchBuf, PAD, y, fieldW, searchBoxH, 'search', { focused: true, placeholder: 'Search...' });

  ctx.setFont(FONT.title);
  drawIconButton(ctx, env, 'plus', PAD + fieldW + GAP, y, addBtnW, searchBoxH, 'add_new');
  if (env.input.hit === 'add_new') {
    s.mode = 'add';
    s.addBuf = { name: '', phone: '', email: '', field: 0 };
    return;
  }

  // Sync button
  drawButton(ctx, env, _syncing ? '...' : 'Sync', PAD + fieldW + GAP + addBtnW + GAP, y, syncBtnW, searchBoxH, 'sync_btn');
  if (env.input.hit === 'sync_btn' && !_syncing) {
    syncPhoneContacts(env, function(phoneContacts) {
      mergeContacts(s, phoneContacts);
      s.synced = true;
    });
  }

  y += searchBoxH + GAP;

  if (_syncing) {
    ctx.setFont(FONT.small);
    ctx.fillText('Syncing contacts...', PAD, y);
    y += FONT.small + GAP;
    env.timer(300);
  }

  var query = s.searchBuf.toLowerCase();
  var filtered = [];
  for (var i = 0; i < s.contacts.length; i++) {
    if (!query || s.contacts[i].name.toLowerCase().indexOf(query) >= 0) {
      filtered.push({ idx: i, c: s.contacts[i] });
    }
  }
  filtered.sort(function(a, b) { return a.c.name < b.c.name ? -1 : 1; });

  ctx.setFont(FONT.body);
  var nameMetrics = ctx.measureText('Mg');
  ctx.setFont(FONT.label);
  var phoneMetrics = ctx.measureText('Mg');
  var avSize = nameMetrics.height + phoneMetrics.height + GAP;
  var rowH = avSize + GAP * 2;

  if (filtered.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx, s.contacts.length === 0 ? 'No contacts yet' : 'No matches', y + 60, W);
    return;
  }

  scrollList(ctx, env, {
    items: filtered, y: y, h: H - y, rowH: rowH,
    renderItem: function(i, ix, iy, iw) {
      var c = filtered[i].c;
      var contactId = 'contact:' + filtered[i].idx;
      var rowPressed = env.input.pressed === contactId;

      if (rowPressed) {
        ctx.fillRect(0, iy, W, rowH);
        ctx.setColor('#FFFFFF');
      }

      ctx.setFont(FONT.heading);
      var initial = c.name.charAt(0);
      var im = ctx.measureText(initial);
      ctx.fillText(initial, ix + Math.floor(avSize / 2) - Math.floor(im.width / 2), iy + GAP + Math.floor((avSize - im.height) / 2));

      var textX = ix + avSize + GAP * 2;
      ctx.setFont(FONT.body);
      var nameM = ctx.measureText(c.name);
      var nameLabel = c.name + (c.source === 'phone' ? ' *' : '');
      ctx.fillText(nameLabel, textX, iy + Math.floor(rowH / 2) - nameM.height);
      ctx.setFont(FONT.label);
      ctx.fillText(c.phone, textX, iy + Math.floor(rowH / 2) + GAP);

      if (rowPressed) ctx.setColor('#000000');
      ctx.fillRect(textX, iy + rowH - RULE, W - textX - PAD, RULE);
      env.hitZone(0, iy, W, rowH, contactId);
    }
  });

  if (env.input.hit && env.input.hit.indexOf('contact:') === 0) {
    s.selected = parseInt(env.input.hit.slice(8));
    s.mode = 'detail';
  }
}

function renderDetail(ctx, env, s, W, H, y) {
  var c = s.contacts[s.selected];
  if (!c) { s.mode = 'list'; return; }

  y += GAP * 2;

  var avSize = 80;
  ctx.setFont(FONT.hero);
  var im = ctx.measureText(c.name.charAt(0));
  ctx.fillText(c.name.charAt(0), Math.floor(W / 2) - Math.floor(im.width / 2), y + Math.floor((avSize - im.height) / 2));
  y += avSize + GAP * 2;

  ctx.setFont(FONT.heading);
  centerText(ctx, c.name, y, W);
  y += FONT.heading + GAP;

  if (c.source === 'phone') {
    ctx.setFont(FONT.small);
    centerText(ctx, '(synced from phone)', y, W);
    y += FONT.small + GAP;
  }
  y += GAP * 2;

  // Phone
  ctx.setFont(FONT.label);
  ctx.fillText('PHONE', PAD, y);
  y += FONT.label + GAP;
  ctx.setFont(FONT.section);
  ctx.fillText(c.phone, PAD, y);
  y += FONT.section + GAP * 2;

  if (c.email) {
    ctx.setFont(FONT.label);
    ctx.fillText('EMAIL', PAD, y);
    y += FONT.label + GAP;
    ctx.setFont(FONT.section);
    ctx.fillText(c.email, PAD, y);
    y += FONT.section + GAP * 2;
  }

  // Action buttons
  y += GAP;
  var btnW = Math.floor((W - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'Call', PAD, y, btnW, 52, 'call_btn', { filled: true });
  drawButton(ctx, env, 'SMS', PAD + btnW + GAP, y, btnW, 52, 'sms_btn');

  if (env.input.hit === 'call_btn') {
    var uri = 'tel:' + c.phone.replace(/[^0-9+]/g, '');
    env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', [uri], function(err, uriHandle) {
      if (err || !uriHandle) return;
      env.jni.newObject('android/content/Intent', '(Ljava/lang/String;Landroid/net/Uri;)V', ['android.intent.action.CALL', uriHandle], function(err2, intent) {
        if (err2 || !intent) return;
        var activity = env.jni.getActivity();
        env.jni.call(activity, 'startActivity', '(Landroid/content/Intent;)V', [intent], function() {});
      });
    });
  }

  if (env.input.hit === 'sms_btn') {
    env.navigate('app.sms@full()');
  }

  // Delete
  var delY = H - PAD * 3;
  ctx.setFont(FONT.small);
  drawButton(ctx, env, 'DELETE', Math.floor(W / 2) - 80, delY, 160, 48, 'delete');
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

  if (env.input.key === 'Tab') {
    buf.field = (buf.field + 1) % 3;
  } else if (env.input.key === 'Backspace') {
    var k = keys[buf.field];
    buf[k] = buf[k].slice(0, -1);
  } else if (env.input.key === 'Enter' && buf.name.trim()) {
    s.contacts.push({ name: buf.name.trim(), phone: buf.phone.trim(), email: buf.email.trim(), source: 'manual' });
    s.mode = 'list';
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
    drawTextField(ctx, env, buf[keys[i]] || '', PAD, boxY, W - PAD * 2, boxH, 'field:' + i, { focused: buf.field === i });
  }

  if (env.input.hit && env.input.hit.indexOf('field:') === 0) {
    buf.field = parseInt(env.input.hit.slice(6));
  }

  var saveY = y + fields.length * fieldH + GAP * 2;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, 'SAVE', Math.floor((W - 140) / 2), saveY, 140, 48, 'save', { filled: !!buf.name.trim() });

  if (env.input.hit === 'save' && buf.name.trim()) {
    s.contacts.push({ name: buf.name.trim(), phone: buf.phone.trim(), email: buf.email.trim(), source: 'manual' });
    s.mode = 'list';
  }
}
