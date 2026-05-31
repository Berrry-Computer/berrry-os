// Shared ContentResolver wrapper for content:// URIs.
//
// query(env, uriOrSpec, columns, selection, args, sort) → Promise<rows>
//   uriOrSpec: 'content://sms' or {cls,field} for ContentUri statics
//     - {cls: 'android/provider/ContactsContract$CommonDataKinds$Phone',
//        field: 'CONTENT_URI'} reads a static URI field
//   columns:   array of column names (selects)
//   selection: SQL-style where clause or null
//   args:      bind args for ? placeholders or null
//   sort:      ORDER BY clause or null
//   returns:   array of row arrays (one entry per column)
//
// Status: STUB — methods reject. Implementation pending.
// Existing contacts/sms/calllog providers require() this file so they at
// least load cleanly; they will reject at call time until the real impl
// lands. Tracked: "implement _content.js ContentResolver wrapper".

function query(env, uriOrSpec, columns, selection, args, sort) {
  return Promise.reject(
    '_content.query: not implemented yet — see ' +
    'data/providers/_content.js'
  );
}

module.exports = {
  query: query
};
