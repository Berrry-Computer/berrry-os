const assert = require('node:assert/strict');
const createDetector = require('../os/lib/_shake_detector');

function run(hz, motion, duration = 2400) {
  const detect = createDetector();
  let hits = 0;
  for (let ms = 0; ms < duration; ms += 1000 / hz) {
    const v = ms < 500 ? [0, 0, 1] : motion((ms - 500) / 1000);
    if (detect(...v.map(g => g * 9.81), ms)) hits++;
  }
  return hits;
}
for (const hz of [16, 50]) {
  assert.equal(run(hz, () => [0, 0, 1]), 0, 'rest');
  assert.equal(run(hz, t => [0, 0, 1 + 1.5 * Math.sin(t * 2 * Math.PI * 1.8)]), 0, 'walking');
  assert.equal(run(hz, t => [t > 1 && t < 1.2 ? 4 : 0, 0, 1]), 0, 'single bump');
  assert.equal(run(hz, t => [Math.sin(t), 0, Math.cos(t)]), 0, 'rotation');
  for (let axis = 0; axis < 3; axis++) {
    const shake = t => {
      const v = [0, 0, 1];
      v[axis] += 2 * Math.sin(t * 2 * Math.PI * 3.5);
      return v;
    };
    assert.equal(run(hz, shake), 1, 'shake and cooldown');
    assert.equal(run(hz, shake, 6000), 2, 'rearms after cooldown');
  }
}
console.log('shake: PASS (16/50 Hz, rest, walking, bump, rotation, three axes, cooldown)');
