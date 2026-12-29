// objc/contacts.js -- env.contacts over env.objc: a JS port of
// hosts/ios/ContactsProvider.m (+ the contacts.status glue in
// NativeServices.m), same API and results, so providers/contacts could use it
// in place of env.contacts.
//
//   var CT = require('objc/contacts').get(env)   null without env.objc
//   CT.status()                 'unknown' | 'denied' | 'granted', no dialog
//   CT.list({search, limit})    Promise<[{rawId, name, phone, normalized, email}]>
//   CT.getByPhone(number)       Promise<row | null>
//   CT.add({name, phone, email})  Promise<identifier>
//   CT.remove(id | {rawId})     Promise<1>
//   Failures reject with a string, like the native provider.
//
// Every request first asks the store for access (requestAccessForEntityType:
// completionHandler:, a vB@ block; the dialog shows only once), then runs on
// the JS thread. list() and getByPhone() walk the store the way native does:
// enumerateContactsWithFetchRequest:error:usingBlock: with sortOrder
// CNContactSortOrderUserDefault, through a "v@^B" block, which the bridge runs
// synchronously because CNContactStore calls it on the calling (JS) thread;
// returning true sets *stop. The name filter is the same -[NSString
// rangeOfString:options:] call (case and diacritic insensitive) on an
// NSString handle (callRaw).

var Objc = require('_objc');
var C = require('./_common.js');

var ENTITY_CONTACTS = 0;                // CNEntityTypeContacts
var STYLE_FULL_NAME = 0;                // CNContactFormatterStyleFullName
var ORDER_USER_DEFAULT = 1;             // CNContactSortOrderUserDefault
var SEARCH_OPTS = 1 | 128;              // NSCaseInsensitiveSearch | NSDiacriticInsensitiveSearch
var KEYS = ['identifier', 'givenName', 'familyName', 'organizationName', 'phoneNumbers', 'emailAddresses'];
var DENIED = 'Contacts permission denied', INVALID = 'Invalid contacts request';

function phoneKey(v) { return C.text(v).replace(/\P{Nd}/gu, ''); }

function create(env) {
  if (!Objc.available(env)) return null;
  var O = env.objc;
  var Store = O.cls('CNContactStore');
  if (!Store) return null;
  var store = Store.call('new');
  var Formatter = O.cls('CNContactFormatter'), NSString = O.cls('NSString');
  var LABEL_MAIN = Objc.constant(env, 'CNLabelPhoneNumberMain', '_$!<Main>!$_');
  var LABEL_HOME = Objc.constant(env, 'CNLabelHome', '_$!<Home>!$_');
  // The key names are what CNContactIdentifierKey etc. hold.
  var keys = KEYS.concat([Formatter.call('descriptorForRequiredKeysForStyle:', STYLE_FULL_NAME)]);

  function fail(err, fallback) { throw new Error(Objc.errorText(err) || fallback); }

  // ContactsProvider.m perform: list / getByPhone, line by line.
  function rows(arg, lookup) {
    var options = !lookup && arg && typeof arg === 'object' ? arg : {};
    var search = C.text(options.search);
    var limit = typeof options.limit === 'number' ? Math.trunc(options.limit) : 500;
    limit = Math.max(1, Math.min(limit || 0, 10000));
    var number = C.text(arg), normalized = phoneKey(number);
    var request = O.cls('CNContactFetchRequest').call('alloc').call('initWithKeysToFetch:', keys);
    request.call('setSortOrder:', ORDER_USER_DEFAULT);
    var out = [], err = [];
    var ok = store.call('enumerateContactsWithFetchRequest:error:usingBlock:', request, err, O.block('v@^B', function (contact) {
      var nums = null, mail;
      function phones() { return nums || (nums = contact.call('valueForKeyPath:', 'phoneNumbers.value.stringValue').toJS() || []); }
      function email() {
        if (mail === undefined) mail = (contact.call('valueForKeyPath:', 'emailAddresses.value').toJS() || [])[0] || '';
        return mail;
      }
      var name = Formatter.call('stringFromContact:style:', contact, STYLE_FULL_NAME);
      if (!name) name = contact.call('organizationName');
      if (!name) name = phones()[0];
      if (!name) name = email();
      if (!name) name = 'Unnamed contact';
      if (search && !NSString.callRaw('stringWithString:', name).call('rangeOfString:options:', search, SEARCH_OPTS).length)
        return false;
      var list = phones().length ? phones() : [''], seen = {}, id = null;
      for (var j = 0; j < list.length; j++) {
        var phone = list[j] || '';
        if (seen['#' + phone]) continue;
        seen['#' + phone] = true;
        if (lookup && phone !== number && (!normalized || phoneKey(phone) !== normalized)) continue;
        if (lookup && !phone) continue;
        out.push({ rawId: id || (id = contact.call('identifier')), name: name, phone: phone,
                   normalized: phoneKey(phone), email: email() });
        if (lookup || out.length >= limit) return true;
      }
      return false;
    }));
    if (!ok) fail(err[0], INVALID);
    return lookup ? (out[0] || null) : out;
  }

  function save(fill) {
    var req = O.cls('CNSaveRequest').call('new');
    var result = fill(req);
    var err = [];
    if (!store.call('executeSaveRequest:error:', req, err)) fail(err[0], INVALID);
    return result();
  }

  function add(fields) {
    fields = fields && typeof fields === 'object' ? fields : {};
    var name = C.text(fields.name), phone = C.text(fields.phone), email = C.text(fields.email);
    if (!name && !phone && !email) throw new Error(INVALID);
    var contact = O.cls('CNMutableContact').call('new');
    contact.call('setGivenName:', name);
    var Labeled = O.cls('CNLabeledValue');
    if (phone) contact.call('setPhoneNumbers:', [Labeled.call('labeledValueWithLabel:value:', LABEL_MAIN,
      O.cls('CNPhoneNumber').call('phoneNumberWithStringValue:', phone))]);
    if (email) contact.call('setEmailAddresses:', [Labeled.call('labeledValueWithLabel:value:', LABEL_HOME, email)]);
    return save(function (req) {
      req.call('addContact:toContainerWithIdentifier:', contact, null);
      return function () { return contact.call('identifier'); };
    });
  }

  function remove(arg) {
    var id = arg && typeof arg === 'object' ? C.text(C.has(arg, 'rawId') ? arg.rawId : arg.contactId) : C.text(arg);
    if (!id) throw new Error(INVALID);
    var err = [];
    var existing = store.call('unifiedContactWithIdentifier:keysToFetch:error:', id, keys, err);
    if (!existing) fail(err[0], INVALID);
    return save(function (req) {
      req.call('deleteContact:', existing.call('mutableCopy'));
      return function () { return 1; };
    });
  }

  function request(fn) {
    return C.access(env, store, 'requestAccessForEntityType:completionHandler:', [ENTITY_CONTACTS], DENIED, fn);
  }

  return {
    status: function () {
      var s = Store.call('authorizationStatusForEntityType:', ENTITY_CONTACTS);
      return s === 0 ? 'unknown' : (s === 1 || s === 2) ? 'denied' : 'granted';
    },
    list: function (opts) { return request(function () { return rows(opts, false); }); },
    getByPhone: function (number) { return request(function () { return rows(number, true); }); },
    add: function (fields) { return request(function () { return add(fields); }); },
    remove: function (arg) { return request(function () { return remove(arg); }); }
  };
}

var inst = null;
function get(env) { return inst || (inst = create(env)); }

module.exports = { available: Objc.available, create: create, get: get };
