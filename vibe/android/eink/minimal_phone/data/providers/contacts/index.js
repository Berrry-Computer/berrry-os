// Contacts ContentProvider
//
// Reads from ContactsContract.CommonDataKinds.Phone (one row per phone
// number; we dedupe + group by raw_contact_id). Writes go through
// RawContacts + Data inserts the way the Android docs describe.
//
// Usage:
//   var contacts = require('./contacts');
//   contacts.list(env, {limit, search})
//     -> Promise<[{rawId, name, phone, normalized}]>
//   contacts.getByPhone(env, number)
//     -> Promise<{rawId, name, phone, normalized} | null>
//   contacts.add(env, {name, phone, email})
//     -> Promise<rawId>
//   contacts.remove(env, rawId)
//     -> Promise<rowsAffected>

var content = require('./_content.js');

var PHONE_URI = {
  cls: 'android/provider/ContactsContract$CommonDataKinds$Phone',
  field: 'CONTENT_URI'
};

var COLUMNS = ['raw_contact_id', 'display_name', 'data1', 'data4'];

// ContactsContract data MIME types
var MIME_NAME  = 'vnd.android.cursor.item/name';
var MIME_PHONE = 'vnd.android.cursor.item/phone_v2';
var MIME_EMAIL = 'vnd.android.cursor.item/email_v2';

// Write URIs are plain content:// strings — the provider authority is
// 'com.android.contacts' and the paths match the documented Contracts.
var RAW_CONTACTS_URI = 'content://com.android.contacts/raw_contacts';
var DATA_URI         = 'content://com.android.contacts/data';

function list(env, opts) {
  opts = opts || {};
  var limit = opts.limit || 500;
  var selection = null;
  var args = null;

  if (opts.search) {
    selection = 'display_name LIKE ?';
    args = ['%' + opts.search + '%'];
  }

  return content.query(env, PHONE_URI, COLUMNS, selection, args,
                       'display_name ASC')
    .then(function(rows) {
      var out = [];
      var seen = {};
      for (var i = 0; i < rows.length && out.length < limit; i++) {
        var r = rows[i];
        var rawId = parseInt(r[0], 10);
        var name  = r[1];
        var phone = r[2];
        if (!name || !phone) continue;
        var key = (rawId || name) + '|' + phone;
        if (seen[key]) continue;
        seen[key] = true;
        out.push({
          rawId: isNaN(rawId) ? null : rawId,
          name: name,
          phone: phone,
          normalized: r[3] || ''
        });
      }
      return out;
    });
}

function getByPhone(env, number) {
  return content.query(env, PHONE_URI, COLUMNS,
    'data1 = ? OR data4 = ?', [number, number], null)
    .then(function(rows) {
      if (rows.length === 0) return null;
      var r = rows[0];
      var rawId = parseInt(r[0], 10);
      return {
        rawId: isNaN(rawId) ? null : rawId,
        name: r[1],
        phone: r[2],
        normalized: r[3] || ''
      };
    });
}

// Parse 'content://com.android.contacts/raw_contacts/42' -> 42.
function tailId(uri) {
  if (!uri) return null;
  var m = String(uri).match(/\/(\d+)(?:\?|$)/);
  return m ? parseInt(m[1], 10) : null;
}

// Insert a new contact. Two phases — create the raw_contact shell, then
// one Data row per piece (name/phone/email). All rows share raw_contact_id.
//
// account_type=null + account_name=null = "local-only" account, which is
// what stock Contacts shows under "Phone only contacts". On phones with no
// Google sign-in that's the only account anyway.
function add(env, c) {
  if (!c || (!c.name && !c.phone && !c.email)) {
    return Promise.reject('contacts.add: name/phone/email all empty');
  }
  return content.insert(env, RAW_CONTACTS_URI, {
    account_type: null, account_name: null
  }).then(function(rawUri) {
    var rawId = tailId(rawUri);
    if (rawId == null) {
      return Promise.reject('contacts.add: no raw_contact id back');
    }
    var rows = [];
    if (c.name) rows.push({
      raw_contact_id: rawId,
      mimetype: MIME_NAME,
      data1: c.name
    });
    if (c.phone) rows.push({
      raw_contact_id: rawId,
      mimetype: MIME_PHONE,
      data1: c.phone
    });
    if (c.email) rows.push({
      raw_contact_id: rawId,
      mimetype: MIME_EMAIL,
      data1: c.email
    });
    return Promise.all(rows.map(function(v) {
      return content.insert(env, DATA_URI, v);
    })).then(function() { return rawId; });
  });
}

// Delete by raw_contact_id. Cascading: the provider drops associated
// Data rows automatically.
function remove(env, rawId) {
  if (!rawId) return Promise.reject('contacts.remove: bad rawId');
  return content.delete(env, RAW_CONTACTS_URI,
    '_id = ?', [String(rawId)]);
}

module.exports = {
  list: list,
  getByPhone: getByPhone,
  add: add,
  remove: remove
};
