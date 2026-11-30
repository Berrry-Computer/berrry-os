// A small JS tokenizer plus the static scans the exporter needs. Comments are
// dropped (so a require() or env.http mentioned in a comment is not a
// dependency); string and template literals are kept as tokens. Regex literals
// are recognised by the previous token, the usual heuristic.

const REGEX_PREV_KW = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'instanceof', 'yield', 'await']);

export function tokenize(src) {
  const toks = [];
  let i = 0, line = 1;
  const n = src.length;
  const prevSig = () => toks[toks.length - 1];
  const regexAllowed = () => {
    const p = prevSig();
    if (!p) return true;
    if (p.t === 'str' || p.t === 'tpl' || p.t === 'num' || p.t === 're') return false;
    if (p.t === 'id') return REGEX_PREV_KW.has(p.v);
    return !(p.v === ')' || p.v === ']' || p.v === '}');
  };
  const readString = (q) => {
    let out = '';
    i++;
    while (i < n && src[i] !== q) {
      if (src[i] === '\\') {
        const c = src[i + 1];
        const map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
        if (c === 'u' && src[i + 2] === '{') {
          const e = src.indexOf('}', i);
          out += String.fromCodePoint(parseInt(src.slice(i + 3, e), 16)); i = e + 1; continue;
        }
        if (c === 'u') { out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)); i += 6; continue; }
        if (c === 'x') { out += String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16)); i += 4; continue; }
        if (c === '\n') { line++; i += 2; continue; }
        out += map[c] !== undefined ? map[c] : c; i += 2; continue;
      }
      if (src[i] === '\n') line++;
      out += src[i++];
    }
    i++;
    return out;
  };
  // Template: static parts are kept; ${...} expressions are skipped with a
  // brace counter that knows about nested strings/templates.
  const readTemplate = () => {
    const parts = [];
    let cur = '';
    let hasExpr = false;
    i++;
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') { cur += src[i + 1]; i += 2; continue; }
      if (src[i] === '$' && src[i + 1] === '{') {
        hasExpr = true; parts.push(cur); cur = '';
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = src[i];
          if (c === '{') depth++;
          else if (c === '}') depth--;
          else if (c === "'" || c === '"') { readString(c); continue; }
          else if (c === '`') { readTemplate(); continue; }
          else if (c === '\n') line++;
          i++;
        }
        continue;
      }
      if (src[i] === '\n') line++;
      cur += src[i++];
    }
    i++;
    parts.push(cur);
    return { parts, hasExpr };
  };
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === '﻿' || c === ' ') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      for (let k = i; k < end; k++) if (src[k] === '\n') line++;
      i = end; continue;
    }
    if (c === "'" || c === '"') { const l = line; toks.push({ t: 'str', v: readString(c), line: l }); continue; }
    if (c === '`') {
      const l = line; const r = readTemplate();
      toks.push(r.hasExpr ? { t: 'tpl', v: r.parts.join('${}'), parts: r.parts, line: l } : { t: 'str', v: r.parts[0], line: l });
      continue;
    }
    if (c === '/' && regexAllowed()) {
      let j = i + 1, inClass = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) break;
        j++;
      }
      if (src[j] === '/') {
        j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        toks.push({ t: 're', v: src.slice(i, j), line });
        i = j; continue;
      }
    }
    if (/[A-Za-z_$]/.test(c) || c > '\u007f') {
      let j = i + 1;
      while (j < n && (/[A-Za-z0-9_$]/.test(src[j]) || src[j] > '\u007f')) j++;
      toks.push({ t: 'id', v: src.slice(i, j), line }); i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1]))) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(src[j])) j++;
      toks.push({ t: 'num', v: src.slice(i, j), line }); i = j; continue;
    }
    toks.push({ t: 'p', v: c, line }); i++;
  }
  return toks;
}

// Index of the ")" matching the "(" at toks[open].
function matchParen(toks, open) {
  let d = 0;
  for (let k = open; k < toks.length; k++) {
    const v = toks[k].t === 'p' ? toks[k].v : '';
    if (v === '(' || v === '[' || v === '{') d++;
    else if (v === ')' || v === ']' || v === '}') { d--; if (d === 0) return k; }
  }
  return toks.length - 1;
}

// Tokens of the first argument of the call whose "(" is at toks[open].
function firstArg(toks, open, close) {
  let d = 0;
  const out = [];
  for (let k = open + 1; k < close; k++) {
    const v = toks[k].t === 'p' ? toks[k].v : '';
    if (v === '(' || v === '[' || v === '{') d++;
    else if (v === ')' || v === ']' || v === '}') d--;
    else if (v === ',' && d === 0) break;
    out.push(toks[k]);
  }
  return out;
}

function text(toks) {
  return toks.map((t) => (t.t === 'str' ? JSON.stringify(t.v) : t.t === 'tpl' ? '`' + t.v + '`' : t.v)).join(' ').replace(/ ?([.()[\],]) ?/g, '$1');
}

// File-level string constants: `var|let|const NAME = 'x'` or a '+' chain of
// strings and known names (VIBE_ROOT, VIBE_DATA, earlier constants).
function collectConsts(toks) {
  const consts = { VIBE_ROOT: '$VIBE_ROOT', VIBE_DATA: '$VIBE_ROOT/data' };
  const arrays = {};
  Object.defineProperty(consts, '__arrays', { value: arrays, enumerable: false });
  for (let k = 0; k + 3 < toks.length; k++) {
    const t = toks[k];
    if (!(t.t === 'id' && (t.v === 'var' || t.v === 'let' || t.v === 'const'))) continue;
    let j = k + 1;
    while (j + 2 < toks.length && toks[j].t === 'id' && toks[j + 1].v === '=') {
      const name = toks[j].v;
      let m = j + 2, val = '', ok = true, expectVal = true;
      for (; m < toks.length; m++) {
        const u = toks[m];
        if (u.t === 'p' && (u.v === ';' || u.v === ',')) break;
        if (expectVal) {
          if (u.t === 'str') val += u.v;
          else if (u.t === 'id' && consts[u.v] !== undefined) val += consts[u.v];
          else { ok = false; break; }
          expectVal = false;
        } else if (u.t === 'p' && u.v === '+') expectVal = true;
        else { ok = false; break; }
      }
      if (ok && !expectVal && val) consts[name] = val;
      // NAME = ['a', 'b', ...]: an array of string literals
      if (!ok && toks[j + 2].v === '[') {
        const close = matchParen(toks, j + 2);
        const inner = toks.slice(j + 3, close);
        if (inner.length && inner.every((u) => u.t === 'str' || (u.t === 'p' && u.v === ','))) {
          arrays[name] = inner.filter((u) => u.t === 'str').map((u) => u.v);
        }
      }
      // skip to the next declarator in the same statement
      let d = 0;
      for (; m < toks.length; m++) {
        const v = toks[m].t === 'p' ? toks[m].v : '';
        if (v === '(' || v === '[' || v === '{') d++;
        else if (v === ')' || v === ']' || v === '}') d--;
        if (d === 0 && (v === ',' || v === ';')) break;
        if (d < 0) break;
      }
      if (toks[m] && toks[m].v === ',') { j = m + 1; continue; }
      break;
    }
  }
  return consts;
}

// The value of an argument when it is a literal or a '+' chain of literals
// and known constants; else null.
function argValue(arg, consts) {
  if (!arg.length) return null;
  let val = '', expectVal = true;
  for (const u of arg) {
    if (expectVal) {
      if (u.t === 'str') val += u.v;
      else if (u.t === 'id' && consts[u.v] !== undefined) val += consts[u.v];
      else return null;
      expectVal = false;
    } else if (u.t === 'p' && u.v === '+') expectVal = true;
    else return null;
  }
  return expectVal ? null : val;
}

// Like argValue, plus `NAME[i]` over a constant array of strings: every
// element. Returns an array of values, or null.
function argValues(arg, consts) {
  const v = argValue(arg, consts);
  if (v !== null) return [v];
  const arrays = consts.__arrays || {};
  if (arg.length >= 3 && arg[0].t === 'id' && arrays[arg[0].v] && arg[1].v === '[' && arg[arg.length - 1].v === ']') return arrays[arg[0].v].slice();
  return null;
}

// Calls whose first argument names a widget spec.
const SPEC_CALLS = [
  ['env', 'render'], ['env', 'navigate'], ['env', 'renderIcon'], ['ui', 'widget'], ['env', 'close'],
];
const FS_OPS = new Set(['read', 'readAbs', 'readHead', 'readTail', 'readBytes', 'readDir', 'readDirStat', 'stat', 'write', 'writeBytes', 'unlink']);

// env API members -> the capability key they need.
export const API_CAPS = {
  http: 'network', jni: 'androidJni', web: 'webview', midi: 'midiSynth',
  audio: 'audio', pcm: 'audio', sound: 'audio', microphone: 'audioCapture', camera: 'camera',
  light: 'flashlight', location: 'gps', contacts: 'contactsProvider', calendar: 'calendarProvider',
  messages: 'messageHandoff', vibrate: 'haptics', haptics: 'haptics', share: 'share', openUrl: 'openUrl',
  apps: 'appList', alarms: 'alarms', keepalive: 'bg', network: 'networkStatus', clipboard: 'clipboard',
  wine: 'wine', documents: 'documents',
  termStart: 'pty', termWrite: 'pty', termExecute: 'pty', termGetLines: 'terminal', termAlive: 'pty',
  termPaste: 'pty', termKey: 'pty', termCtrl: 'pty', termResize: 'pty', termKill: 'pty', termScroll: 'terminal',
  termConsumeOpenUrl: 'terminal',
};
// Bare-name requires of layer-4 libs and providers -> capability.
export const MODULE_CAPS = {
  _mic: 'audioCapture', _camera: 'camera', _light: 'flashlight', _tone: 'audio', _player: 'audio',
  _volume: 'volumeStatus', _connectivity: 'networkStatus', _android: 'androidJni', _calls: 'telephony',
  _wine: 'wine', location: 'gps', contacts: 'contactsProvider', calendar: 'calendarProvider', sms: 'sms',
  calllog: 'telephony', calls: 'telephony',
};

export function scanSource(src) {
  const toks = tokenize(src);
  const consts = collectConsts(toks);
  const out = {
    requires: [],        // {ids:[...], line, dynamic:bool, expr}
    specCalls: [],       // {fn, spec|null, expr, line}
    specMentions: [],    // spec-looking literals anywhere: {spec, line}
    fsCalls: [],         // {op, path|null, expr, line}
    mono: false, monoMention: false, keyboard: false,
    capChecks: [],       // {key, how, line}
    apis: [],            // {api, cap, line}
  };
  const is = (k, t, v) => toks[k] && toks[k].t === t && (v === undefined || toks[k].v === v);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === 'str') {
      if (/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+@[a-z]+[a-z0-9+_~-]*(?:\([^()]*\))?$/i.test(t.v)) out.specMentions.push({ spec: t.v, line: t.line });
      if (t.v === 'mono') out.monoMention = true;
      continue;
    }
    if (t.t !== 'id') continue;
    const prevDot = k > 0 && is(k - 1, 'p', '.');
    // require(...)
    if (t.v === 'require' && !prevDot && is(k + 1, 'p', '(')) {
      const close = matchParen(toks, k + 1);
      const inner = toks.slice(k + 2, close);
      const ids = inner.filter((u) => u.t === 'str' && u.v).map((u) => u.v);
      const lit = argValue(inner, consts);
      out.requires.push({ ids: lit ? [lit] : ids, line: t.line, dynamic: !lit, expr: text(inner) });
      continue;
    }
    // env.render / env.navigate / ui.widget ...
    for (const [obj, fn] of SPEC_CALLS) {
      if (t.v === obj && is(k + 1, 'p', '.') && is(k + 2, 'id', fn) && is(k + 3, 'p', '(') && !prevDot) {
        const close = matchParen(toks, k + 3);
        const arg = firstArg(toks, k + 3, close);
        const vals = argValues(arg, consts);
        if (vals) for (const v of vals) out.specCalls.push({ fn: obj + '.' + fn, spec: v, expr: text(arg), line: t.line });
        else out.specCalls.push({ fn: obj + '.' + fn, spec: null, expr: text(arg), line: t.line });
      }
    }
    // env.fs.<op>(...)  /  env.fileExists / env.imagePixels / env.image
    if (t.v === 'env' && is(k + 1, 'p', '.') && is(k + 2, 'id', 'fs') && is(k + 3, 'p', '.') && toks[k + 4] && FS_OPS.has(toks[k + 4].v) && is(k + 5, 'p', '(')) {
      const close = matchParen(toks, k + 5);
      const arg = firstArg(toks, k + 5, close);
      const vals = argValues(arg, consts);
      if (vals) for (const v of vals) out.fsCalls.push({ op: toks[k + 4].v, path: v, expr: text(arg), line: t.line });
      else out.fsCalls.push({ op: toks[k + 4].v, path: null, expr: text(arg), line: t.line });
    }
    if (t.v === 'env' && is(k + 1, 'p', '.') && toks[k + 2] && ['fileExists', 'imagePixels', 'image', 'imageInfo', 'imageLuma'].includes(toks[k + 2].v) && is(k + 3, 'p', '(')) {
      const close = matchParen(toks, k + 3);
      const arg = firstArg(toks, k + 3, close);
      out.fsCalls.push({ op: toks[k + 2].v, path: argValue(arg, consts), expr: text(arg), line: t.line });
    }
    // text input: the overlay keyboard (engine/runtime.c) may be shown
    if ((t.v === 'showKeyboard' || t.v === 'drawTextField') && is(k + 1, 'p', '(')) out.keyboard = true;
    // setFont(size, 'mono')
    if (t.v === 'setFont' && is(k + 1, 'p', '(')) {
      const close = matchParen(toks, k + 1);
      if (toks.slice(k + 2, close).some((u) => u.t === 'str' && u.v === 'mono')) out.mono = true;
    }
    // capability checks
    if ((t.v === 'hostSupports' || t.v === 'hasJni') && is(k + 1, 'p', '(')) {
      const close = matchParen(toks, k + 1);
      const strs = toks.slice(k + 2, close).filter((u) => u.t === 'str');
      if (t.v === 'hasJni') out.capChecks.push({ key: 'androidJni', how: 'hasJni', line: t.line });
      for (const s of strs) out.capChecks.push({ key: s.v, how: t.v, line: t.line });
    }
    if (t.v === 'capabilities' || t.v === 'caps') {
      if (is(k + 1, 'p', '.') && is(k + 2, 'id')) out.capChecks.push({ key: toks[k + 2].v, how: t.v + '.x', line: t.line });
      else if (is(k + 1, 'p', '[') && is(k + 2, 'str')) out.capChecks.push({ key: toks[k + 2].v, how: t.v + "['x']", line: t.line });
    }
    // env.<api>
    if (t.v === 'env' && !prevDot && is(k + 1, 'p', '.') && is(k + 2, 'id')) {
      const api = toks[k + 2].v;
      if (api === 'layers' && is(k + 3, 'p', '.') && is(k + 4, 'id', 'gl')) out.apis.push({ api: 'layers.gl', cap: 'appGl', line: t.line });
      else if (Object.prototype.hasOwnProperty.call(API_CAPS, api)) out.apis.push({ api, cap: API_CAPS[api], line: t.line });
    }
    if (t.v === 'layerGL' && is(k + 1, 'p', '(')) out.apis.push({ api: 'layerGL', cap: 'appGl', line: t.line });
  }
  return out;
}
