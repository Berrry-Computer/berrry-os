// _wine_registry.js -- the guest's registry (the reg_* host imports), ported
// from wine-assembly lib/storage.js at the pinned site version.
//
//   var Reg = require('_wine_registry');
//   var reg = Reg.create({ exports: () => e, mem: () => u8, data: {...} });
//   imports.reg_open_key = reg.imports.reg_open_key; ...
//   reg.data   -> { 'HKCU\\Software\\X': { values: { name: {type, data} } } }
//
// Same rules as the web: paths and value names are case-insensitive and keep
// the spelling they were created with; handles are 0xBEEF0000 + n; the
// predefined roots (HKCR, HKCU, HKLM, HKU, HKCC, HKDD) always exist. String
// arguments named *WA are wasm addresses, *GA guest addresses. A registry
// starts from the web's default keys (lib/_wine_registry_seed.js, generated;
// its device keys are not ported). The data object is plain JSON, and own()
// is the part worth persisting per program (Heroes II and Diablo write their settings here on first run and
// read them back on the next).
'use strict';

var SEED = require('_wine_registry_seed');

var ROOT_NAMES = {
  0x80000000: 'HKCR', 0x80000001: 'HKCU', 0x80000002: 'HKLM',
  0x80000003: 'HKU', 0x80000005: 'HKCC', 0x80000006: 'HKDD',
};
var ROOTS = {};
Object.keys(ROOT_NAMES).forEach(function (k) { ROOTS[ROOT_NAMES[k].toLowerCase()] = 1; });

// The web's default keys (lib/_wine_registry_seed.js) under the program's
// own: a key the program's data spells in any case wins over the seed.
function seeded(own) {
  var data = {}, mine = {}, k;
  for (k in own) mine[k.toLowerCase()] = 1;
  for (k in SEED) if (!mine[k.toLowerCase()]) data[k] = JSON.parse(JSON.stringify(SEED[k]));
  for (k in own) data[k] = own[k];
  return data;
}

function create(opts) {
  var data = seeded(opts.data || {}), handles = {}, next = 1;
  function e() { return opts.exports(); }
  function u8() { return opts.mem(); }
  function g2w(ga) { return e().guest_to_wasm(ga >>> 0) >>> 0; }
  function gs32(ga, v) { e().guest_write32(ga >>> 0, v >>> 0); }
  function gl32(ga) { return e().guest_read32(ga >>> 0) >>> 0; }
  // A NUL-terminated string at wasm address wa (UTF-16 when wide), at most max chars.
  function readWA(wa, wide, max) {
    if (!wa) return '';
    var m = u8(), s = '', n = max || 1024, p = wa >>> 0;
    for (var i = 0; i < n; i++) {
      var c = wide ? m[p + 2 * i] | (m[p + 2 * i + 1] << 8) : m[p + i];
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s;
  }
  // str + NUL into guest memory at ga, `count` chars at most (NUL included).
  function writeGA(ga, str, count, wide) {
    var n = Math.min(str.length, count - 1);
    for (var i = 0; i <= n; i++) {
      var c = i < n ? str.charCodeAt(i) : 0;
      if (wide) { e().guest_write8(ga + 2 * i, c & 0xff); e().guest_write8(ga + 2 * i + 1, (c >> 8) & 0xff); }
      else e().guest_write8(ga + i, c & 0xff);
    }
  }

  function keyPath(hKey, sub) {
    var base = ROOT_NAMES[hKey >>> 0] || handles[hKey >>> 0];
    if (!base) return null;
    return sub ? base + '\\' + sub.replace(/^\\+|\\+$/g, '') : base;
  }
  function storeKey(path) {
    var want = path.toLowerCase();
    for (var k in data) if (k.toLowerCase() === want) return k;
    return null;
  }
  function exists(path) {
    var want = path.toLowerCase();
    if (ROOTS[want]) return true;
    for (var k in data) { var l = k.toLowerCase(); if (l === want || l.indexOf(want + '\\') === 0) return true; }
    return false;
  }
  // A new key keeps every parent component's stored spelling.
  function canon(path) {
    var parts = path.split('\\'), out = [];
    for (var i = 0; i < parts.length; i++) {
      var pre = out.concat(parts[i]).join('\\').toLowerCase(), hit = null;
      for (var k in data) {
        var segs = k.split('\\');
        if (segs.length > i && segs.slice(0, i + 1).join('\\').toLowerCase() === pre) { hit = segs[i]; break; }
      }
      out.push(hit || parts[i]);
    }
    return out.join('\\');
  }
  function get(path) { var k = storeKey(path); return k ? data[k] : { values: {} }; }
  function put(path, obj) { data[storeKey(path) || canon(path)] = obj; if (opts.onChange) opts.onChange(); }
  function valueName(entry, name) {
    if (entry.values[name] !== undefined) return name;
    var l = name.toLowerCase();
    for (var k in entry.values) if (k.toLowerCase() === l) return k;
    return name;
  }
  function alloc(path) { var h = (0xBEEF0000 + (next++)) | 0; handles[h >>> 0] = path; return h; }
  function children(path) {
    var pre = (path + '\\').toLowerCase(), seen = {}, out = [];
    for (var k in data) {
      if (k.toLowerCase().indexOf(pre) !== 0) continue;
      var c = k.slice(pre.length).split('\\')[0];
      if (c && !seen[c.toLowerCase()]) { seen[c.toLowerCase()] = 1; out.push(c); }
    }
    return out.sort();
  }

  // OLE class emulation (the web's lib/storage.js classEmulation): a CLSID
  // with HKCR\CLSID\{x}\TreatAs (or AutoTreatAs) names its stand-in. GUIDs
  // are at wasm addresses.
  function guidAt(wa) {
    var m = u8(), p = wa >>> 0, h = function (i, n) {
      for (var s = ''; n--;) s = ('0' + m[p + i + n].toString(16)).slice(-2) + s;
      return s;
    }, tail = '';
    for (var i = 8; i < 16; i++) tail += ('0' + m[p + i].toString(16)).slice(-2);
    return '{' + h(0, 4) + '-' + h(4, 2) + '-' + h(6, 2) + '-' + tail.slice(0, 4) + '-' + tail.slice(4) + '}';
  }
  function putGuid(wa, g) {
    var x = g.replace(/[{}-]/g, ''), m = u8(), p = wa >>> 0, b = function (i) { return parseInt(x.substr(i, 2), 16); };
    for (var i = 0; i < 4; i++) m[p + i] = b(6 - 2 * i);
    m[p + 4] = b(10); m[p + 5] = b(8); m[p + 6] = b(14); m[p + 7] = b(12);
    for (i = 8; i < 16; i++) m[p + i] = b(2 * i);
  }
  function emulation(clsid, sub) {
    var k = storeKey('HKCR\\CLSID\\' + clsid + '\\' + (sub || 'TreatAs'));
    var v = k && data[k].values && data[k].values[valueName(data[k], '')];
    if (!v) return { hr: 1, clsid: clsid };
    var g = v.type === 1 && typeof v.data === 'string' ? v.data.replace(/\0.*$/, '') : '';
    return /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i.test(g)
      ? { hr: 0, clsid: g.toLowerCase() } : { hr: 0x800401F3 }; // CO_E_CLASSSTRING
  }

  var imports = {
    // mode 0 CoTreatAsClass, 1 CoGetTreatAsClass, 2 activation (follow the
    // chain; 1 = S_FALSE, no emulation, activate the class as asked).
    com_treat_as_class: function (oldWA, newWA, mode) {
      if (!oldWA || !newWA || mode < 0 || mode > 2) return 0x80070057 | 0;
      var old = guidAt(oldWA), path = 'HKCR\\CLSID\\' + old;
      if (mode) {
        var f = emulation(old), seen = {};
        seen[old] = 1;
        while (mode === 2 && f.hr === 0) {
          if (seen[f.clsid] || Object.keys(seen).length > 32) return 0x800401F3 | 0;
          seen[f.clsid] = 1;
          var nx = emulation(f.clsid);
          if (nx.hr === 1) break;
          f = nx;
        }
        if (f.hr !== 0 && f.hr !== 1) return f.hr | 0;
        putGuid(newWA, f.clsid);
        return f.hr;
      }
      if (!exists(path)) return 0x80040154 | 0; // REGDB_E_CLASSNOTREG
      var target = guidAt(newWA);
      if (target === old) { var a = emulation(old, 'AutoTreatAs'); if (a.hr > 1) return a.hr | 0; target = a.hr === 0 ? a.clsid : null; }
      if (target === '{00000000-0000-0000-0000-000000000000}') target = null;
      var tk = storeKey(path + '\\TreatAs');
      if (target === null) {
        for (var k in data) { var l = k.toLowerCase(), pre = (path + '\\TreatAs').toLowerCase(); if (l === pre || l.indexOf(pre + '\\') === 0) delete data[k]; }
        if (opts.onChange) opts.onChange();
      } else {
        var entry = tk ? data[tk] : { values: {} };
        entry.values[''] = { type: 1, data: target };
        put(path + '\\TreatAs', entry);
      }
      return 0;
    },
    reg_open_key: function (hKey, subWA, wide) {
      var path = keyPath(hKey, readWA(subWA, wide));
      return path !== null && exists(path) ? alloc(path) : 0;
    },
    reg_create_key: function (hKey, subWA, phkGA, wide, dispGA) {
      var path = keyPath(hKey, readWA(subWA, wide));
      if (path === null) return 6;                      // ERROR_INVALID_HANDLE
      var created = !storeKey(path) && !ROOTS[path.toLowerCase()];
      if (created) put(path, { values: {} });
      var h = alloc(path);
      if (phkGA) gs32(phkGA, h);
      if (dispGA) gs32(dispGA, created ? 1 : 2);        // REG_CREATED_NEW_KEY / OPENED_EXISTING
      return 0;
    },
    reg_query_value: function (hKey, nameWA, typeGA, dataGA, cbGA, wide) {
      var path = handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0];
      if (!path) return 6;
      var entry = get(path), val = entry.values[valueName(entry, nameWA ? readWA(nameWA, wide) : '')];
      if (!val) return 2;                               // ERROR_FILE_NOT_FOUND
      if (typeGA) gs32(typeGA, val.type || 1);
      var bin = val.type === 3 && Array.isArray(val.data) ? val.data : null;
      var str = String(val.data == null ? '' : val.data);
      var need = bin ? bin.length : val.type === 4 ? 4 : (str.length + 1) * (wide ? 2 : 1);
      if (!dataGA) { if (cbGA) gs32(cbGA, need); return 0; }
      if (!cbGA) return 0;
      if (gl32(cbGA) < need) { gs32(cbGA, need); return 234; }   // ERROR_MORE_DATA
      if (bin) for (var i = 0; i < bin.length; i++) e().guest_write8(dataGA + i, bin[i]);
      else if (val.type === 4) gs32(dataGA, val.data | 0);
      else writeGA(dataGA, str, str.length + 1, wide);
      gs32(cbGA, need);
      return 0;
    },
    reg_set_value: function (hKey, nameWA, type, dataGA, cb, wide) {
      var path = handles[hKey >>> 0];
      if (!path) return 6;
      var entry = get(path), name = valueName(entry, nameWA ? readWA(nameWA, wide) : '');
      if (type === 4) entry.values[name] = { type: 4, data: gl32(dataGA) | 0 };
      else if (type === 3) {
        var b = [], m = u8(), n = Math.max(0, cb | 0);
        for (var i = 0; i < n; i++) b.push(m[g2w(dataGA + i)]);
        entry.values[name] = { type: 3, data: b };
      } else entry.values[name] = { type: type || 1, data: readWA(g2w(dataGA), wide, wide ? cb / 2 : cb) };
      put(path, entry);
      return 0;
    },
    reg_enum_key: function (hKey, idx, nameGA, cch, wide) {
      var path = handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0];
      if (!path) return 6;
      var kids = children(path);
      if (idx >= kids.length) return 259;               // ERROR_NO_MORE_ITEMS
      var name = kids[idx];
      if (cch <= name.length) return 234;
      writeGA(nameGA, name, name.length + 1, wide);
      return 0;
    },
    reg_enum_value: function (hKey, idx, nameGA, nameLenGA, typeGA, dataGA, dataLenGA, wide) {
      var path = handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0];
      if (!path) return 6;
      var entry = get(path), names = Object.keys(entry.values).sort(function (a, b) { return a.localeCompare(b); });
      if (idx >= names.length) return 259;
      var name = names[idx], val = entry.values[name];
      var cap = nameLenGA ? gl32(nameLenGA) : 0;
      if (nameLenGA) gs32(nameLenGA, name.length);
      if (nameGA) { if (cap <= name.length) return 234; writeGA(nameGA, name, cap, wide); }
      if (typeGA) gs32(typeGA, val.type || 1);
      var dw = val.type === 4, str = String(val.data == null ? '' : val.data);
      var need = dw ? 4 : (str.length + 1) * (wide ? 2 : 1), dcap = dataLenGA ? gl32(dataLenGA) : 0;
      if (dataLenGA) gs32(dataLenGA, need);
      if (dataGA) {
        if (dcap < need) return 234;
        if (dw) gs32(dataGA, val.data | 0); else writeGA(dataGA, str, str.length + 1, wide);
      }
      return 0;
    },
    reg_query_info: function (hKey, subCountGA, maxSubGA, valCountGA, maxNameGA, maxDataGA, wide) {
      var path = handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0];
      if (!path) return 6;
      var kids = children(path), vals = get(path).values, names = Object.keys(vals);
      var maxSub = 0, maxName = 0, maxData = 0;
      kids.forEach(function (k) { maxSub = Math.max(maxSub, k.length); });
      names.forEach(function (n) {
        var v = vals[n];
        maxName = Math.max(maxName, n.length);
        maxData = Math.max(maxData, v.type === 4 ? 4 : (String(v.data == null ? '' : v.data).length + 1) * (wide ? 2 : 1));
      });
      if (subCountGA) gs32(subCountGA, kids.length);
      if (maxSubGA) gs32(maxSubGA, maxSub);
      if (valCountGA) gs32(valCountGA, names.length);
      if (maxNameGA) gs32(maxNameGA, maxName);
      if (maxDataGA) gs32(maxDataGA, maxData);
      return 0;
    },
    reg_delete_key: function (hKey, subWA, mode) {
      var parent = handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0];
      if (!parent) return 6;
      var sub = subWA ? readWA(subWA, mode & 1) : '', path = sub ? parent + '\\' + sub : parent;
      var keep = !!(mode & 2) && !sub, pre = path.toLowerCase(), n = 0;
      if (keep && !exists(path)) return 2;
      Object.keys(data).forEach(function (k) {
        var l = k.toLowerCase();
        if ((!keep && l === pre) || l.indexOf(pre + '\\') === 0) { delete data[k]; n++; }
      });
      if (keep) { put(path, { values: {} }); n++; }
      else if (n && opts.onChange) opts.onChange();
      return n ? 0 : 2;
    },
    reg_delete_value: function (hKey, nameWA, wide) {
      var path = handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0];
      if (!path) return 6;
      var entry = get(path), name = valueName(entry, nameWA ? readWA(nameWA, wide) : '');
      if (entry.values[name] === undefined) return 2;
      delete entry.values[name];
      put(path, entry);
      return 0;
    },
    reg_flush_key: function (hKey) { return handles[hKey >>> 0] || ROOT_NAMES[hKey >>> 0] ? 0 : 6; },
    reg_close_key: function (hKey) {
      if (!handles[hKey >>> 0] && !ROOT_NAMES[hKey >>> 0]) return 6;
      delete handles[hKey >>> 0];
      return 0;
    },
  };
  // What to persist: every key except a seed key nobody changed.
  function own() {
    var out = {};
    for (var k in data) if (!SEED[k] || JSON.stringify(data[k]) !== JSON.stringify(SEED[k])) out[k] = data[k];
    return out;
  }
  return { imports: imports, data: data, own: own };
}

module.exports = { create: create };
