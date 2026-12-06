// _phonebook.js -- phone number -> contact name, for the screens that show a
// number (sms list and thread, compose, the call screen). The contact list is
// loaded once per JS context and shared by all of them; a number matches a
// contact when the digits are equal or the last 10 agree (so +1 415... and
// 415... are the same person). Numbers under 6 digits (short codes) never match.
//
//   digitsOf(s)          -> '4155550123'
//   load(env[, done])    start the one load (no-op once started); done() runs
//                         when the list arrives (not if it already had)
//   list()               -> [{name, phone, ...}] | null (not loaded yet)
//   nameFor(number)      -> name | null

var contactsProvider = require('./contacts');

var _contacts = null;
var _loading = false;
var _waiting = [];

function digitsOf(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

function load(env, done) {
  if (_contacts || !contactsProvider.available(env)) return;
  // the same function once (callers pass a module-level one)
  if (done && _waiting.indexOf(done) < 0) _waiting.push(done);
  if (_loading) return;
  _loading = true;
  // Names are a nicety: never raise the permission dialog for them.
  function finish(c) {
    _contacts = c || []; _loading = false;
    var w = _waiting; _waiting = [];
    for (var i = 0; i < w.length; i++) { try { w[i](); } catch (e) {} }
  }
  contactsProvider.checkAccess(env, function(granted) {
    if (!granted) { _loading = false; return; }
    contactsProvider.list(env, { limit: 1000 }).then(finish)['catch'](function() { finish([]); });
  });
}

function list() { return _contacts; }

function nameFor(number) {
  if (!_contacts || !_contacts.length) return null;
  var d = digitsOf(number);
  if (d.length < 6) return null;
  var tail = d.slice(-10);
  for (var i = 0; i < _contacts.length; i++) {
    var p = digitsOf(_contacts[i].phone);
    if (p.length >= 6 && (p === d || p.slice(-10) === tail)) return _contacts[i].name;
  }
  return null;
}

module.exports = { digitsOf: digitsOf, load: load, list: list, nameFor: nameFor };
