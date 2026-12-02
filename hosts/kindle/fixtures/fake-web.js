// test-only: a fake env.web for the host runner (browser A/B)
var __fw = {
  _url: '', _tabs: [{ id: 1, url: '', title: '' }], _act: 1, _n: 1,
  ready: function () { return true; }, loading: function () { return false; },
  url: function () { return this._url; }, title: function () { return this._url ? 'Example Domain' : ''; },
  load: function (u) { this._url = u; for (var i = 0; i < this._tabs.length; i++) if (this._tabs[i].id === this._act) { this._tabs[i].url = u; this._tabs[i].title = 'Example Domain'; } },
  show: function () {}, hide: function () {}, setRect: function () {}, setViewHeight: function () {},
  setChromeRects: function () {}, consumeChromeAction: function () { return 0; },
  back: function () {}, forward: function () {}, scrollBy: function () {},
  deleteSurrounding: function () {}, commitText: function () {}, sendKey: function () {}
};
__fw.tabs = {
  list: function () { return __fw._tabs; }, active: function () { return __fw._act; },
  create: function (u) { var id = ++__fw._n; __fw._tabs.push({ id: id, url: u || '', title: '' }); return id; },
  switch: function (id) { __fw._act = id; }, close: function (id) { __fw._tabs = __fw._tabs.filter(function (t) { return t.id !== id; }); }
};
Object.defineProperty(Object.prototype, 'web', { configurable: true,
  get: function () { return this && this.spec !== undefined && this.state !== undefined ? __fw : undefined; } });
var __hs = hostSupports;
hostSupports = function (env, key) { return key === 'webview' ? true : __hs(env, key); };
