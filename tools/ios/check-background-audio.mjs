#!/usr/bin/env node
// Verify native playback telemetry from the simulator background-audio UI test.
//
// Usage: node tools/ios/check-background-audio.mjs TEST_LOG SIMULATOR_UDID
// Only the UUID-scoped debug fixture report is read.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const fail = (message) => { console.error(message); process.exit(1); };
const check = (ok, report) => { if (!ok) fail('AssertionError: ' + JSON.stringify(report)); };

const log = readFileSync(process.argv[2], 'utf8');
const runs = [...log.matchAll(/AUDIO_BACKGROUND_RUN=([A-F0-9-]{36})/g)].map((m) => m[1]);
if (runs.length !== 1 || !log.includes('** TEST SUCCEEDED **'))
  fail('Expected one completed background-audio UI test');
const container = execFileSync('xcrun', [
  'simctl', 'get_app_container', process.argv[3], 'com.berrry.os', 'data',
], { encoding: 'utf8' }).trim();
const report = JSON.parse(readFileSync(join(container, 'Documents', 'TestRuns', runs[0], 'audio-background.json'), 'utf8'));
check(report.applicationState === 'background', report);
check(report.backgroundSeconds >= 6, report);
check(report.backgroundTransitions >= 1, report);
check(report.queueOwned && report.playing, report);
check(report.position > 0 && report.duration > 0, report);
check(report.error === null, report);
console.log(JSON.stringify({ run: runs[0], ...report }, null, 2));
