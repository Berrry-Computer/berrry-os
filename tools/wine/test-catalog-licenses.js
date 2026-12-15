// The store catalog (lib/_wine_licenses.js, docs/berrry-wine.md "Store
// catalog"): every catalog id classified, counts by licence, and what
// lib/_wine_apps.js lists, opens and fetches in each mode.
//   node tools/wine/test-catalog-licenses.js     exit 1 on an unclassified id
'use strict';
const path = require('path');
const Module = require('module');
const LIB = path.join(__dirname, '../../os/lib');
const orig = Module._resolveFilename;
Module._resolveFilename = function (r, ...a) {
  return /^_wine_(catalog|licenses)$/.test(r) ? path.join(LIB, r + '.js') : orig.call(this, r, ...a);
};
global.isNetError = () => false; global.netErrorText = () => '';
const Catalog = require(path.join(LIB, '_wine_catalog.js'));
const Lic = require(path.join(LIB, '_wine_licenses.js'));
const Apps = require(path.join(LIB, '_wine_apps.js'));

let bad = 0;
const by = {};
for (const a of Catalog.apps) {
  const l = Lic.table[a.id];
  if (!l) { console.log('unclassified: ' + a.id + ' (' + a.label + ')'); bad++; }
  const k = l ? l.license : 'unknown';
  (by[k] = by[k] || []).push(a.id);
}
for (const id of Object.keys(Lic.table)) if (!Catalog.apps.some(a => a.id === id)) console.log('not in the catalog: ' + id);
const kept = Catalog.apps.filter(a => Lic.storeOk(a.id)).map(a => a.id);
console.log('catalog ' + Catalog.apps.length + ' (site v' + Catalog.version + '): store keeps ' + kept.length + ' [' + kept.join(' ') + ']');
for (const k of Object.keys(by)) console.log('  ' + k + ' ' + by[k].length + ': ' + by[k].join(' '));

const check = (ok, what) => { if (!ok) { console.log('FAIL ' + what); bad++; } };
Apps.configure({ params: { catalog: 'store' } });
check(Apps.mode() === 'store', 'params.catalog=store');
check(Apps.apps.length === kept.length && Apps.list().length === kept.length, 'store list');
check(!Apps.app('sol') && !Apps.app('quake2_demo') && !!Apps.app('empipe'), 'store app(id)');
const job = Apps.download({ fs: {} }, Catalog.apps.find(a => a.id === 'sol'), () => {});
check(job.err && !job.queue.length, 'store download refused');
Apps.configure({ system: { wineCatalog: 'store' } });
check(Apps.mode() === 'store', 'system.wineCatalog=store');
Apps.configure({ system: { wineCatalog: 'store' }, params: { catalog: 'full' } });
check(Apps.mode() === 'full' && Apps.apps.length === Catalog.apps.length && !!Apps.app('sol'), 'params.catalog=full wins');
Apps.configure({});
check(Apps.mode() === 'full', 'default full');
console.log(bad ? bad + ' problem(s)' : 'ok');
process.exit(bad ? 1 : 0);
