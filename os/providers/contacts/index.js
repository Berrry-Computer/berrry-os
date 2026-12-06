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
//
// Access (widget-facing; the store differs per host):
//   contacts.available(env)       -> bool   a contacts store exists
//                                           (Android ContactsContract via
//                                           env.jni, iOS env.contacts; Kindle no)
//   contacts.storeManaged(env)    -> bool   the host store asks for access by
//                                           itself (iOS): skip checkAccess
//   contacts.checkAccess(env, cb) -> cb(granted)   READ+WRITE_CONTACTS
//   contacts.requestAccess(env, cb) -> cb(err)     raise the system dialog

var content = require('./_content.js');
var android = require('./_android.js');

function storeManaged(env) {
  return !!env.contacts;
}

function available(env) {
  return storeManaged(env) || hasJni(env, 'contactsProvider');
}

function checkAccess(env, cb) {
  // iOS: list() would raise the dialog, so ask the store without prompting.
  if (storeManaged(env)) { cb(!env.contacts.status || env.contacts.status() === 'granted'); return; }
  if (!hasJni(env, 'contactsProvider')) { cb(false); return; }
  android.hasContactsPermission(env, env.jni.getActivity(), cb);
}

function requestAccess(env, cb) {
  if (storeManaged(env)) { cb(null); return; }
  if (!hasJni(env, 'contactsProvider')) { cb('unavailable'); return; }
  android.requestContactsPermission(env, env.jni.getActivity(), cb);
}

var PHONE_URI = {
  cls: 'android/provider/ContactsContract$CommonDataKinds$Phone',
  field: 'CONTENT_URI'
};

// Aggregate Contacts URI — used for the "no phone" tail of list().
// Phone.CONTENT_URI only returns rows that have phone numbers (it's a join
// of Data rows with mimetype=phone_v2), so a name-only contact created via
// add() never shows up there. We pick those up with a second query.
var CONTACTS_URI = {
  cls: 'android/provider/ContactsContract$Contacts',
  field: 'CONTENT_URI'
};

var COLUMNS = ['raw_contact_id', 'display_name', 'data1', 'data4'];
var AGG_COLUMNS = ['_id', 'display_name'];

// ContactsContract data MIME types
var MIME_NAME  = 'vnd.android.cursor.item/name';
var MIME_PHONE = 'vnd.android.cursor.item/phone_v2';
var MIME_EMAIL = 'vnd.android.cursor.item/email_v2';

// Write URIs are plain content:// strings — the provider authority is
// 'com.android.contacts' and the paths match the documented Contracts.
var RAW_CONTACTS_URI = 'content://com.android.contacts/raw_contacts';
var DATA_URI         = 'content://com.android.contacts/data';

function list(env, opts) {
  if (env.contacts) return env.contacts.list(opts || {});
  opts = opts || {};
  var limit = opts.limit || 500;
  var phoneSel = null, phoneArgs = null;
  var aggSel = 'has_phone_number = 0';
  var aggArgs = null;

  if (opts.search) {
    phoneSel = 'display_name LIKE ?';
    phoneArgs = ['%' + opts.search + '%'];
    aggSel = '(' + aggSel + ') AND display_name LIKE ?';
    aggArgs = ['%' + opts.search + '%'];
  }

  // Two queries in parallel: contacts WITH phones (one row per number),
  // and aggregated contacts WITHOUT phones (one row per person).
  var phoneP = content.query(env, PHONE_URI, COLUMNS, phoneSel, phoneArgs,
                             'display_name ASC');
  var aggP = content.query(env, CONTACTS_URI, AGG_COLUMNS, aggSel, aggArgs,
                           'display_name ASC');

  return Promise.all([phoneP, aggP]).then(function(both) {
    var phoneRows = both[0], aggRows = both[1];
    if (env.log) env.log('contacts.list: phone=' + phoneRows.length
                          + ' agg=' + aggRows.length);
    var out = [];
    var seenKey = {};

    for (var i = 0; i < phoneRows.length && out.length < limit; i++) {
      var r = phoneRows[i];
      var rawId = parseInt(r[0], 10);
      var name  = r[1];
      var phone = r[2];
      if (!name || !phone) continue;
      var key = (rawId || name) + '|' + phone;
      if (seenKey[key]) continue;
      seenKey[key] = true;
      out.push({
        rawId: isNaN(rawId) ? null : rawId,
        name: name,
        phone: phone,
        normalized: r[3] || ''
      });
    }

    // Phoneless contacts. contactId is the aggregate Contact._ID; no rawId
    // here — delete still works via Contacts.CONTENT_URI lookup-and-delete.
    for (var j = 0; j < aggRows.length && out.length < limit; j++) {
      var ar = aggRows[j];
      var contactId = parseInt(ar[0], 10);
      var nm = ar[1];
      if (!nm) continue;
      out.push({
        rawId: null,
        contactId: isNaN(contactId) ? null : contactId,
        name: nm,
        phone: '',
        normalized: ''
      });
    }

    out.sort(function(a, b) {
      return (a.name || '') < (b.name || '') ? -1 : 1;
    });
    return out;
  });
}

function getByPhone(env, number) {
  if (env.contacts) return env.contacts.getByPhone(number);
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
  if (env.contacts) return env.contacts.add(c);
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

// Delete by raw_contact_id or by aggregate contactId. Delete cascades —
// removing a Contact also removes its RawContacts and their Data rows.
// Accepts either a bare id (from the widget), {rawId}, or {contactId}
// (from the CLI bridge, which always passes an object).
function remove(env, arg) {
  if (env.contacts) return env.contacts.remove(arg);
  var rawId = null, contactId = null;
  if (typeof arg === 'number') {
    rawId = arg;
  } else if (arg && typeof arg === 'object') {
    rawId = arg.rawId != null ? arg.rawId : null;
    contactId = arg.contactId != null ? arg.contactId : null;
  }
  // ContactsContract.RawContacts default-soft-deletes (sets deleted=1
   // and waits for a sync adapter to purge). caller_is_syncadapter=true
  // forces an immediate hard delete and gives us the real rows-affected
  // count back.
  if (rawId != null) {
    return content.delete(env,
      RAW_CONTACTS_URI + '?caller_is_syncadapter=true',
      '_id = ?', [String(rawId)]);
  }
  if (contactId != null) {
    return content.delete(env,
      'content://com.android.contacts/contacts?caller_is_syncadapter=true',
      '_id = ?', [String(contactId)]);
  }
  return Promise.reject('contacts.remove: need rawId or contactId');
}

module.exports = {
  available: available,
  storeManaged: storeManaged,
  checkAccess: checkAccess,
  requestAccess: requestAccess,
  list: list,
  getByPhone: getByPhone,
  add: add,
  remove: remove
};


