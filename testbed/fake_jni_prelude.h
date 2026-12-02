#ifndef FAKE_JNI_PRELUDE_H
#define FAKE_JNI_PRELUDE_H

/* Used by the QuickJS engine's --fakes (engine/runtime.c): the host runner,
 * the Kindle runner, host smoke and the on-device vibe-testbed. */
/* JS prelude installing globalThis.__tbMakeJni — a fixture-backed fake of
 * env.jni. The runner calls it per env build, so
 * provider/permission widgets (calendar, contacts, ...) render hermetically
 * against globalThis.__tbFakes. Fixture shape:
 *   { perm: {"<permString>"|"*": "granted"},
 *     content: { calendars:[{col:val,...}], instances:[...], events:[...] },
 *     location: {lat, lng, acc} | [fix, ...],   (see __tbMakeLocation below)
 *     statics: {"com/vibe/os/Cls.method": value},  callStaticSync returns
 *     launcherApps: [{label, pkg}],                LauncherApps.getActivityList
 *     sync: {"method": value} }                    callSync returns
 * Rows are column-keyed objects; query() reassembles them in the column order
 * the provider requested, so it's provider-agnostic.
 *
 * A uri is either a 'content://...' string or the {cls, field} form _content.js
 * accepts, which the real bridge resolves through a static field. The fake has
 * no JVM to resolve it in, so it names the table after the last segment of the
 * class -- ContactsContract$CommonDataKinds$Phone -> "phone". Without that,
 * every provider that addresses its table the documented way (contacts, sms,
 * calllog) queries `null` and reads back an empty result that looks exactly
 * like a device with no data on it. A bare authority (content://sms) names
 * the table itself. */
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
"    var m = uri.match(/content:\\/\\/([^/]+)(?:\\/([a-zA-Z_]+))?/);\n"
"    return m ? (m[2] || m[1]) : null;\n"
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
"    callStatic: function(cls, name){ var cb = arguments[arguments.length-1];\n"
"      if (name === 'myUserHandle' && F.launcherApps) { cb(null, 1); return; }\n"
"      noop.apply(null, arguments); },\n"
"    callStaticSync: function(cls, name){ var t = F.statics || {}, k = cls + '.' + name; return k in t ? t[k] : null; },\n"
"    callSync: function(h, name){ var t = F.sync || {}; return name in t ? t[name] : 0; },\n"
"    call: function(handle, method, sig, args, cb){\n"
"      if (method === 'checkSelfPermission') { cb(null, permResult(args && args[0])); return; }\n"
/* LauncherApps.getActivityList chain (lib/_android.js listApps): handles are
 * tagged objects, labels/packages come back as strings like the real bridge. */
"      var la = F.launcherApps, h = handle || {};\n"
"      if (la && typeof cb === 'function') {\n"
"        if (method === 'getSystemService' && args && args[0] === 'launcherapps') { cb(null, {_la: 1}); return; }\n"
"        if (h._la && method === 'getActivityList') { cb(null, {_list: 1}); return; }\n"
"        if (h._list && method === 'size') { cb(null, la.length); return; }\n"
"        if (h._list && method === 'get') { cb(null, {_app: args[0]}); return; }\n"
"        if (h._app != null && method === 'getComponentName') { cb(null, {_cn: h._app}); return; }\n"
"        if (h._app != null && method === 'getLabel') { cb(null, la[h._app].label); return; }\n"
"        if (h._cn != null && method === 'getPackageName') { cb(null, la[h._cn].pkg); return; }\n"
"      }\n"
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
"};\n"
/* globalThis.__tbMakeLocation: a fake env.location (the shape iOS has, which
 * data/providers/location prefers over env.jni) from fixture `location`:
 * one fix {lat, lng, acc, age} or a track [fix, ...] that advances one fix
 * per get()/request() and then stays on the last. No `location`: no fake. */
"globalThis.__tbMakeLocation = function(env){\n"
"  var F = globalThis.__tbFakes || {};\n"
"  if (!F.location) return undefined;\n"
"  var track = Array.isArray(F.location) ? F.location : [F.location];\n"
"  var i = 0;\n"
"  function next(){\n"
"    var f = track[Math.min(i, track.length - 1)]; i++;\n"
"    return { lat: f.lat, lng: f.lng != null ? f.lng : f.lon, acc: f.acc != null ? f.acc : 10,\n"
"             age: f.age || 0, time: Date.now() - (f.age || 0), src: 'fake', provider: 'fake' };\n"
"  }\n"
"  return {\n"
"    get: function(){ return { data: next() }; },\n"
"    request: function(){ return Promise.resolve(next()); }\n"
"  };\n"
"};\n";

#endif /* FAKE_JNI_PRELUDE_H */
