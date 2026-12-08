const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Snapshot children must paint pixels; only retained parents can own cards.
const homeScope = { module: { exports: {} }, require: () => ({}), MONTH_ABBR: [],
  isEmbedded: env => !!env.embedded };
vm.runInNewContext(fs.readFileSync('os/apps/system/home_launcher@full+scroll__columns~int/index.js', 'utf8'), homeScope);
const home = homeScope.module.exports;
const layerEnv = { ui: {}, layers: { card() {}, paint() {} }, _ctx: {} };
assert.equal(home._treeMode(layerEnv), true);
assert.equal(home._treeMode({ ...layerEnv, embedded: true }), false);
assert.equal(home._treeMode({ ...layerEnv, embedded: true, retained: true }), true);

// Exercise real digest drawing, with font cells taller than the nominal size.
// The old row budget clipped the overflow caption at compact home heights.
for (const scale of [1, 1.3, 2]) {
  const FONT = { label: 16 * scale, small: 16 * scale, body: 18 * scale };
  const GAP = 8 * scale, RULE = 3 * scale;
  let font = FONT.body, bottomDrawn = 0, agenda, tasks;
  const ctx = {
    setColor() {}, setFont(size) { font = size; },
    measureText(text) { return { width: text.length * font / 2, height: font * 1.3 }; },
    fillText(text, x, y) { bottomDrawn = Math.max(bottomDrawn, y + font * 1.3); }
  };
  const scope = { module: { exports: {} }, require: () => ({}), VIBE_ROOT: '/test',
    FONT, GAP, RULE, PAD: 20 * scale, THEME: { ink: '#000' },
    uiTouchSize: () => 46 * scale, uiSize: () => 20 * scale,
    hasJni: () => true, readSharedSettings: () => ({ clockFormat: '24h' }),
    pad2: x => String(x).padStart(2, '0'), truncateText: (ctx, text) => text,
    drawCheckbox() {},
    sectionLabel(ctx, env, text, y) { return y + FONT.label + GAP; },
    drawRule(ctx, env, y) { return y + RULE; }
  };
  vm.runInNewContext(fs.readFileSync('os/apps/productivity/digest@full/index.js', 'utf8'), scope);
  scope.todayAgenda = () => agenda;
  scope.readTasks = () => tasks;
  scope._permState = 'granted';
  for (const eventCount of [1, 2, 8]) for (const taskCount of [1, 2, 12]) {
    agenda = { all: [], left: Array.from({ length: eventCount }, () => ({ title: 'Event', start: 0 })) };
    agenda.all = agenda.left;
    tasks = Array.from({ length: taskCount }, () => ({ text: 'Task' }));
    for (const height of [220, 240, 280, 420]) {
      bottomDrawn = 0;
      scope.module.exports._drawBody(ctx, { w: 600 * scale, hitZone() {} }, new Date(), 0, height * scale);
      assert.ok(bottomDrawn <= height * scale, `clipped: scale=${scale} events=${eventCount} tasks=${taskCount} height=${height} bottom=${bottomDrawn}`);
    }
  }
}
console.log('home snapshot mode and digest overflow layout: PASS');
