#ifndef FAKE_JNI_PRELUDE_H
#define FAKE_JNI_PRELUDE_H

/* Shared by BOTH runtimes: the Android offscreen testbed (app/testbed, JSC) and
 * the QuickJS engine (engine/runtime.c; Kindle, host smoke and iOS). It lives
 * in a header rather than in either .c because the two runtimes have to fake
 * env.jni identically -- the moment they drift, a gate that passes under one
 * engine stops saying anything about the same widget under the other, which is
 * the only reason for running it in both. */
/* JS prelude installing globalThis.__tbMakeJni — a fixture-backed fake of
 * env.jni. The testbed_stubs jni_bridge_register() calls it per env build, so
 * provider/permission widgets (calendar, contacts, ...) render hermetically
 * against globalThis.__tbFakes. Fixture shape:
 *   { perm: {"<permString>"|"*": "granted"},
 *     content: { calendars:[{col:val,...}], instances:[...], events:[...] } }
 * Rows are column-keyed objects; query() reassembles them in the column order
 * the provider requested, so it's provider-agnostic.
 *
 * A uri is either a 'content://...' string or the {cls, field} form _content.js
 * accepts, which the real bridge resolves through a static field. The fake has
 * no JVM to resolve it in, so it names the table after the last segment of the
 * class -- ContactsContract$CommonDataKinds$Phone -> "phone". Without that,
 * every provider that addresses its table the documented way (contacts, sms,
 * calllog) queries `null` and reads back an empty result that looks exactly
 * like a device with no data on it. */
static const char* FAKE_JNI_PRELUDE =
"globalThis.__tbMakeJni = function(env){\n"
"  var F = globalThis.__tbFakes || {};\n"
"  function tableFor(uri){\n"
"    if (uri && typeof uri === 'object' && uri.cls){\n"
"      return String(uri.cls).split(/[$/]/).pop().toLowerCase();\n"
"    }\n"
"    uri = String(uri||'');\n"
"    if (/calendars/.test(uri)) return 'calendars';\n"
"    if (/instances/.test(uri)) return 'instances';\n"
"    if (/events/.test(uri))    return 'events';\n"
"    var m = uri.match(/content:\\/\\/[^/]+\\/([a-zA-Z_]+)/);\n"
"    return m ? m[1] : null;\n"
"  }\n"
"  function rowsFor(uri, columns){\n"
"    var key = tableFor(uri);\n"
"    var rows = (F.content && F.content[key]) || [];\n"
"    columns = columns || [];\n"
"    return rows.map(function(o){\n"
"      return columns.map(function(c){ return (o && c in o) ? String(o[c]) : null; });\n"
"    });\n"
"  }\n"
"  function permResult(perm){\n"
"    var p = F.perm || {};\n"
"    var v = (p[perm] != null) ? p[perm] : p['*'];\n"
"    return (v === 'granted' || v === 0 || v === true) ? 0 : -1;\n"
"  }\n"
"  var noop = function(){ var cb = arguments[arguments.length-1]; if (typeof cb==='function') cb(null, null); };\n"
"  return {\n"
"    getActivity: function(){ return 1; },\n"
"    release: function(){},\n"
"    getService: function(name, cb){ cb(null, 1); },\n"
"    findClass: function(n, cb){ cb(null, 1); },\n"
"    newObject: function(){ var cb=arguments[arguments.length-1]; cb(null, 1); },\n"
"    newArray: function(){ var cb=arguments[arguments.length-1]; cb(null, 1); },\n"
"    setElement: function(){ var cb=arguments[arguments.length-1]; cb(null); },\n"
"    getField: noop, getStaticField: noop,\n"
"    getArrayLength: function(){ return 0; },\n"
"    callStatic: noop, callStaticSync: function(){ return null; },\n"
"    callSync: function(){ return 0; },\n"
"    call: function(handle, method, sig, args, cb){\n"
"      if (method === 'checkSelfPermission') { cb(null, permResult(args && args[0])); return; }\n"
"      if (typeof cb === 'function') cb(null, null);\n"
"    },\n"
"    content: {\n"
"      query: function(uri, columns, sel, args, sort, cb){ cb(null, rowsFor(uri, columns)); },\n"
"      insert: function(uri, values, cb){ cb(null, 'content://fake/1'); },\n"
"      update: function(uri, values, sel, args, cb){ cb(null, 1); },\n"
"      'delete': function(uri, sel, args, cb){ cb(null, 1); },\n"
"      observe: function(uri, cb){ return -1; },\n"
"      unobserve: function(){}\n"
"    }\n"
"  };\n"
"};\n";

#endif /* FAKE_JNI_PRELUDE_H */
