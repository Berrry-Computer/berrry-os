// tools/conform/lib/collect.mjs -- turn one C run's raw streams into the
// out-dir files hosts/web/conform/README.md pins (the web runner writes the same
// files directly).
//
//   node collect.mjs <out/c/case>
// reads  work/zones.jsonl work/scene.jsonl work/files.jsonl
//        work/timeline-state.json work/apidump.log log.txt
// writes zones.json scene.json state.json api.json errors.json
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// One record per line: diffable and greppable, still one JSON value.
export function writeRecords(p, records) {
  writeFileSync(p, records.length ? '[\n' + records.map((r) => JSON.stringify(r)).join(',\n') + '\n]\n' : '[]\n');
}

// T5: what counts as a JS error in a log (both hosts write these shapes).
export function logErrors(text) {
  const out = [];
  for (const line of text.split('\n')) {
    let m;
    if ((m = /^JS exception: (.*)$/.exec(line))) out.push(m[1]);
    else if ((m = /(require missing.*|cannot find module.*|Cannot find module.*)$/.exec(line))) out.push(m[1]);
    else if ((m = /^widget error: (.*)$/.exec(line))) out.push(m[1]);
  }
  return out;
}

export function apiFromLog(text) {
  const line = text.split('\n').find((l) => l.includes('APIDUMP {'));
  return line ? JSON.parse(line.slice(line.indexOf('{'))) : null;
}

function collect(dir) {
  const work = join(dir, 'work');
  writeRecords(join(dir, 'zones.json'), readJsonl(join(work, 'zones.jsonl')));
  writeRecords(join(dir, 'scene.json'), readJsonl(join(work, 'scene.jsonl')));

  const st = existsSync(join(work, 'timeline-state.json'))
    ? JSON.parse(readFileSync(join(work, 'timeline-state.json'), 'utf8'))
    : { state: null, children: {}, cacheShared: {}, route: null };
  const written = new Set();
  for (const r of readJsonl(join(work, 'files.jsonl'))) if (r.op === 'write' && r.path) written.add(r.arg);   // a refused path wrote nothing
  st.files = { written: [...written].sort() };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(st, null, 1) + '\n');

  const log = existsSync(join(dir, 'log.txt')) ? readFileSync(join(dir, 'log.txt'), 'utf8') : '';
  writeFileSync(join(dir, 'errors.json'), JSON.stringify(logErrors(log), null, 1) + '\n');

  const api = existsSync(join(work, 'apidump.log')) ? apiFromLog(readFileSync(join(work, 'apidump.log'), 'utf8')) : null;
  if (api) writeFileSync(join(dir, 'api.json'), JSON.stringify(api, null, 1) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2]) collect(process.argv[2]);
