// Contacts ContentProvider
// Usage: var contacts = require('./contacts');
//        contacts.list(env).then(function(list) { ... })

var content = require('./_content.js');

var PHONE_URI = {
  cls: 'android/provider/ContactsContract$CommonDataKinds$Phone',
  field: 'CONTENT_URI'
};

var COLUMNS = ['display_name', 'data1', 'data4'];

// list(env, opts) → Promise<[{name, phone, normalized}]>
// opts.limit — max contacts (default 500)
// opts.search — filter by name (LIKE %search%)
function list(env, opts) {
  opts = opts || {};
  var limit = opts.limit || 500;
  var selection = null;
  var args = null;

  if (opts.search) {
    selection = 'display_name LIKE ?';
    args = ['%' + opts.search + '%'];
  }

  return content.query(env, PHONE_URI, COLUMNS, selection, args, 'display_name ASC')
    .then(function(rows) {
      var contacts = [];
      var seen = {};
      for (var i = 0; i < rows.length && contacts.length < limit; i++) {
        var name = rows[i][0];
        var phone = rows[i][1];
        if (!name || !phone) continue;
        var key = name + '|' + phone;
        if (seen[key]) continue;
        seen[key] = true;
        contacts.push({ name: name, phone: phone, normalized: rows[i][2] || '' });
      }
      return contacts;
    });
}

// getByPhone(env, number) → Promise<{name, phone} | null>
function getByPhone(env, number) {
  return content.query(env, PHONE_URI, COLUMNS,
    'data1 = ? OR data4 = ?', [number, number], null)
    .then(function(rows) {
      if (rows.length === 0) return null;
      return { name: rows[0][0], phone: rows[0][1], normalized: rows[0][2] || '' };
    });
}

module.exports = {
  list: list,
  getByPhone: getByPhone
};
