const assert = require('node:assert/strict');
const location = require('../../../vibe/android/eink/minimal_phone/data/providers/location');
(async () => {
  const fix = {lat:0, lng:0, acc:5000, time:123, age:20, provider:'corelocation'};
  let requests = 0;
  const env = {location:{get:() => ({data:fix}), request:async () => { requests++; return {...fix, fresh:true}; }, providers:() => ['corelocation']}};
  assert.deepEqual(await location.get(env), fix);
  assert.deepEqual(await location.providers(env), ['corelocation']);
  assert.equal((await location.getFresh(env)).fresh, true);
  await assert.rejects(location.getFresh(env, {src:'gps'}), /source selection/);
  assert.equal(requests, 1);
  env.location.get = () => ({error:'permission denied'});
  await assert.rejects(location.get(env), /permission denied/);
  env.location.request = async () => { throw 'request timed out'; };
  await assert.rejects(location.getFresh(env), /timed out/);
  console.log('PASS: portable location provider, zero coordinates, approximate accuracy, permission and request errors');
})().catch(error => { console.error(error); process.exitCode = 1; });
