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
// the JS thread. enumerateContactsWithFetchRequest:usingBlock: needs a
// (CNContact *, BOOL *) block the bridge has no shape for, so list() fetches
// container by container with unifiedContactsMatchingPredicate:, sorts with
// NSSortDescriptor and pulls whole columns with valueForKeyPath: on the array
// (one bridge call per column, not per contact).

var Objc = require('_objc');
var C = require('./_common.js');

var ENTITY_CONTACTS = 0;                // CNEntityTypeContacts
var STYLE_FULL_NAME = 0;                // CNContactFormatterStyleFullName
var ORDER_FAMILY_NAME = 3;              // CNContactSortOrderFamilyName
var LABEL_MAIN = '_$!<Main>!$_';        // CNLabelPhoneNumberMain
var LABEL_HOME = '_$!<Home>!$_';        // CNLabelHome
var KEYS = ['identifier', 'givenName', 'familyName', 'organizationName', 'phoneNumbers', 'emailAddresses'];
var DENIED = 'Contacts permission denied', INVALID = 'Invalid contacts request';

function phoneKey(v) { return C.text(v).replace(/\P{Nd}/gu, ''); }
function fold(s) { return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); }

function create(env) {
  if (!Objc.available(env)) return null;
  var O = env.objc;
  var Store = O.cls('CNContactStore');
  if (!Store) return null;
  var store = Store.call('new');
  var Formatter = O.cls('CNContactFormatter');
  var keys = KEYS.concat([Formatter.call('descriptorForRequiredKeysForStyle:', STYLE_FULL_NAME)]);

  function fail(err, fallback) { throw new Error(Objc.errorText(err) || fallback); }

  // Every unified contact in every container, in the user's sort order.
  function fetchAll() {
    var err = [];
    var containers = store.call('containersMatchingPredicate:error:', null, err);
    if (!containers) fail(err[0], INVALID);
    var all = O.cls('NSMutableArray').call('new');
    var Contact = O.cls('CNContact');
    for (var i = 0, n = containers.call('count'); i < n; i++) {
      var id = containers.call('objectAtIndex:', i).call('identifier');
      err = [];
      var part = store.call('unifiedContactsMatchingPredicate:keysToFetch:error:',
        Contact.call('predicateForContactsInContainerWithIdentifier:', id), keys, err);
      if (!part) fail(err[0], INVALID);
      all.call('addObjectsFromArray:', part);
    }
    var order = O.cls('CNContactsUserDefaults').call('sharedDefaults').call('sortOrder');
    var by = order === ORDER_FAMILY_NAME ? ['familyName', 'givenName'] : ['givenName', 'familyName'];
    var SD = O.cls('NSSortDescriptor');
    return all.call('sortedArrayUsingDescriptors:', by.map(function (k) {
      return SD.call('sortDescriptorWithKey:ascending:selector:', k, true, 'localizedCaseInsensitiveCompare:');
    }));
  }

  function column(arr, path) { return arr.call('valueForKeyPath:', path).toJS(); }

  function rows(arg, lookup) {
    var options = !lookup && arg && typeof arg === 'object' ? arg : {};
    var search = C.text(options.search), needle = search ? fold(search) : '';
    var limit = typeof options.limit === 'number' ? Math.trunc(options.limit) : 500;
    limit = Math.max(1, Math.min(limit || 0, 10000));
    var number = C.text(arg), normalized = phoneKey(number);
    var contacts = fetchAll();
    var ids = column(contacts, 'identifier'), orgs = column(contacts, 'organizationName');
    var phones = column(contacts, 'phoneNumbers.value.stringValue');
    var emails = column(contacts, 'emailAddresses.value');
    var out = [], done = {};
    for (var i = 0; i < ids.length; i++) {
      if (done[ids[i]]) continue;      // linked into more than one container
      done[ids[i]] = true;
      var nums = phones[i] || [], mail = (emails[i] || [])[0] || '';
      var name = Formatter.call('stringFromContact:style:', contacts.call('objectAtIndex:', i), STYLE_FULL_NAME)
        || orgs[i] || nums[0] || mail || 'Unnamed contact';
      if (needle && fold(name).indexOf(needle) < 0) continue;
      var seen = {};
      var list = nums.length ? nums : [''];
      for (var j = 0; j < list.length; j++) {
        var phone = list[j] || '';
        if (seen['#' + phone]) continue;
        seen['#' + phone] = true;
        if (lookup && phone !== number && (!normalized || phoneKey(phone) !== normalized)) continue;
        if (lookup && !phone) continue;
        out.push({ rawId: ids[i], name: name, phone: phone, normalized: phoneKey(phone), email: mail });
        if (lookup || out.length >= limit) return lookup ? out[0] : out;
      }
    }
    return lookup ? null : out;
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
