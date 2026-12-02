// Source rewrites that let a Bun-built Claude Code bundle parse on an engine
// without `using` declarations (Explicit Resource Management). System
// JavaScriptCore on iOS 18 / macOS 14 rejects them; Bun's JSC accepts them.
//
//   {A; using x = E; B}        ->  {A; const x = E; try {B} finally {__ccDispose(x)}}
//   {A; await using x = E; B}  ->  {A; const x = E; try {B} finally {await __ccDisposeAsync(x)}}
//
// Minified code only, so a token-level scanner suffices: from the declaration
// it walks forward, skipping strings, templates, comments and regex literals,
// to the brace that closes the enclosing block. Sites are rewritten from last
// to first so earlier offsets stay valid and nested declarations in one block
// wrap correctly.
(function (root) {
  'use strict';
  var USING_RE = /([;{}])((?:await )?)using ([A-Za-z_$][\w$]*)=/g;

  // Index after the closing quote of the string starting at i.
  function skipString(s, i) {
    var q = s[i]; i++;
    while (i < s.length) {
      var c = s[i];
      if (c === '\\') { i += 2; continue; }
      if (c === q) return i + 1;
      i++;
    }
    return i;
  }
  // Index after the closing backtick; ${...} bodies are scanned as code.
  function skipTemplate(s, i) {
    i++;
    while (i < s.length) {
      var c = s[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') return i + 1;
      if (c === '$' && s[i + 1] === '{') { i = scanBalanced(s, i + 2, '}') + 1; continue; }
      i++;
    }
    return i;
  }
  function skipRegex(s, i) {
    i++;
    var inClass = false;
    while (i < s.length) {
      var c = s[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) { i++; while (/[a-z]/.test(s[i] || '')) i++; return i; }
      else if (c === '\n') return i;
      i++;
    }
    return i;
  }
  var KW_BEFORE_REGEX = /(?:^|[^\w$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;
  // A '/' starts a regex when the previous significant token cannot end an
  // expression.
  function slashIsRegex(s, i) {
    var j = i - 1;
    while (j >= 0 && /\s/.test(s[j])) j--;
    if (j < 0) return true;
    var p = s[j];
    if (/[\w$]/.test(p)) return KW_BEFORE_REGEX.test(s.slice(Math.max(0, j - 11), j + 1));
    if (p === ')' || p === ']' || p === '}' || p === '"' || p === "'" || p === '`') return false;
    return true;
  }
  // Scan from i to the unmatched `close` at depth 0; returns its index.
  function scanBalanced(s, i, close) {
    var depth = 0;
    while (i < s.length) {
      var c = s[i];
      if (c === '"' || c === "'") { i = skipString(s, i); continue; }
      if (c === '`') { i = skipTemplate(s, i); continue; }
      if (c === '/') {
        var n = s[i + 1];
        if (n === '/') { var e = s.indexOf('\n', i); i = e < 0 ? s.length : e; continue; }
        if (n === '*') { var e2 = s.indexOf('*/', i + 2); i = e2 < 0 ? s.length : e2 + 2; continue; }
        if (slashIsRegex(s, i)) { i = skipRegex(s, i); continue; }
        i++; continue;
      }
      if (c === '{' || c === '(' || c === '[') depth++;
      else if (c === '}' || c === ')' || c === ']') {
        if (depth === 0) { if (c === close) return i; throw new Error('transform: unbalanced ' + c + ' at ' + i); }
        depth--;
      }
      i++;
    }
    throw new Error('transform: no closing ' + close);
  }
  // End of the initializer expression: the ';' at depth 0.
  function scanStatementEnd(s, i) {
    var depth = 0;
    while (i < s.length) {
      var c = s[i];
      if (c === '"' || c === "'") { i = skipString(s, i); continue; }
      if (c === '`') { i = skipTemplate(s, i); continue; }
      if (c === '/' && slashIsRegex(s, i)) { i = skipRegex(s, i); continue; }
      if (c === '{' || c === '(' || c === '[') depth++;
      else if (c === '}' || c === ')' || c === ']') { if (depth === 0) return i; depth--; }
      else if (c === ';' && depth === 0) return i;
      i++;
    }
    return i;
  }

  function lowerUsing(src) {
    var sites = [], m;
    USING_RE.lastIndex = 0;
    while ((m = USING_RE.exec(src))) sites.push({ at: m.index + 1, isAwait: !!m[2], name: m[3], len: m[0].length - 1 });
    for (var k = sites.length - 1; k >= 0; k--) {
      var st = sites[k];
      var initStart = st.at + st.len;
      var semi = scanStatementEnd(src, initStart);
      var blockEnd = scanBalanced(src, semi + 1, '}');
      var init = src.slice(initStart, semi);
      var rest = src.slice(semi + 1, blockEnd);
      var fin = st.isAwait ? 'await __ccDisposeAsync(' + st.name + ')' : '__ccDispose(' + st.name + ')';
      src = src.slice(0, st.at) + 'const ' + st.name + '=' + init + ';try{' + rest + '}finally{' + fin + '}' + src.slice(blockEnd);
    }
    return { src: src, count: sites.length };
  }

  root.__ccDispose = function (v) {
    if (v != null) { var f = v[Symbol.dispose || '@@dispose']; if (typeof f === 'function') f.call(v); }
  };
  root.__ccDisposeAsync = async function (v) {
    if (v == null) return;
    var f = v[Symbol.asyncDispose || '@@asyncDispose'] || v[Symbol.dispose || '@@dispose'];
    if (typeof f === 'function') await f.call(v);
  };
  // ES module source -> a CommonJS body, for the `node` command's .mjs (JSC
  // as embedded here has no module loader we can feed). Statement level, at
  // line starts or after a ';': static import/export forms, import.meta, dynamic import().
  // Exports become getters defined first, so they stay live. Code that uses
  // await outside a function runs inside an async function (top-level
  // await); a rejection there is an uncaught error. Not handled: import
  // attributes, `export default function f` binding f, import/export text
  // inside template literals at a line start, ESM-only cyclic imports.
  function esmToCjs(src, filename) {
    var head = [], n = 0;
    function fromModule(spec) { return 'require(' + spec + ')'; }
    function bindings(list, mod) {
      return list.split(',').map(function (part) {
        part = part.trim();
        if (!part) return null;
        var m = /^([\w$]+|"[^"]*"|'[^']*')(?:\s+as\s+([\w$]+))?$/.exec(part);
        if (!m) throw new SyntaxError('cannot lower import { ' + part + ' } in ' + filename);
        var key = m[1].replace(/^['"]|['"]$/g, ''), local = m[2] || key;
        return local + ' = ' + (key === 'default' ? '__esmDefault(' + mod + ')' : mod + '[' + JSON.stringify(key) + ']');
      }).filter(Boolean);
    }
    function exportGetter(name, expr) {
      head.push('Object.defineProperty(exports, ' + JSON.stringify(name) + ', { enumerable: true, configurable: true, get: function () { return ' + expr + '; } });');
    }
    src = src.replace(/(^[ \t]*|;[ \t]*)import\s+([\w$]+\s*,\s*)?(\*\s*as\s+[\w$]+|\{[\s\S]*?\}|[\w$]+)?\s*(?:from\s*)?(['"][^'"\n]+['"])\s*(?:(?:with|assert)\s*\{[^}]*\})?\s*;?/gm,
      function (all, indent, def, rest, spec) {
        var mod = '__esm' + (n++), out = ['const ' + mod + ' = ' + fromModule(spec)];
        if (def) out.push(def.replace(/[\s,]/g, '') + ' = __esmDefault(' + mod + ')');
        if (rest) {
          if (rest[0] === '*') out.push(rest.replace(/^\*\s*as\s+/, '') + ' = ' + mod);
          else if (rest[0] === '{') out = out.concat(bindings(rest.slice(1, -1), mod));
          else out.push(rest + ' = __esmDefault(' + mod + ')');
        }
        return indent + (out.length > 1 ? out[0] + ', ' + out.slice(1).join(', ') : out[0]) + ';';
      });
    src = src.replace(/(^[ \t]*|;[ \t]*)export\s*\*\s*(?:as\s+([\w$]+)\s*)?from\s*(['"][^'"\n]+['"])\s*;?/gm, function (all, indent, as, spec) {
      var mod = '__esm' + (n++);
      if (as) { exportGetter(as, mod); return indent + 'const ' + mod + ' = ' + fromModule(spec) + ';'; }
      return indent + 'const ' + mod + ' = ' + fromModule(spec) + '; Object.keys(' + mod + ').forEach(function (k) { if (k !== "default" && !(k in exports)) Object.defineProperty(exports, k, { enumerable: true, get: function () { return ' + mod + '[k]; } }); });';
    });
    src = src.replace(/(^[ \t]*|;[ \t]*)export\s*\{([\s\S]*?)\}\s*(?:from\s*(['"][^'"\n]+['"]))?\s*;?/gm, function (all, indent, list, spec) {
      var mod = spec ? '__esm' + (n++) : null;
      list.split(',').forEach(function (part) {
        part = part.trim();
        if (!part) return;
        var m = /^([\w$]+)(?:\s+as\s+([\w$]+|"[^"]*"|'[^']*'))?$/.exec(part);
        if (!m) throw new SyntaxError('cannot lower export { ' + part + ' } in ' + filename);
        var name = (m[2] || m[1]).replace(/^['"]|['"]$/g, '');
        exportGetter(name, mod ? (m[1] === 'default' ? '__esmDefault(' + mod + ')' : mod + '.' + m[1]) : m[1]);
      });
      return mod ? indent + 'const ' + mod + ' = ' + fromModule(spec) + ';' : indent;
    });
    src = src.replace(/(^[ \t]*|;[ \t]*)export\s+default\s+/gm, '$1exports.default = ');
    src = src.replace(/(^[ \t]*|;[ \t]*)export\s+((?:async\s+)?function\s*\*?\s*([\w$]+)|class\s+([\w$]+)|(?:const|let|var)\s+([\w$]+))/gm,
      function (all, indent, decl, fn, cls, v) { var name = fn || cls || v; exportGetter(name, name); return indent + decl; });
    src = src.replace(/(^[ \t]*|;[ \t]*)export\s+(?:const|let|var)\s+\{/gm, function () {
      throw new SyntaxError('cannot lower a destructuring export in ' + filename);
    });
    src = src.replace(/\bimport\.meta\.url\b/g, 'require("url").pathToFileURL(__filename).href')
             .replace(/\bimport\.meta\.filename\b/g, '__filename')
             .replace(/\bimport\.meta\.dirname\b/g, '__dirname')
             .replace(/\bimport\.meta\.resolve\(/g, '__esmResolve(')
             .replace(/\bimport\.meta\b/g, '({ url: require("url").pathToFileURL(__filename).href, filename: __filename, dirname: __dirname })')
             .replace(/(^|[^.\w$])import\s*\(/g, '$1__esmImport(');
    var prelude = '"use strict"; Object.defineProperty(exports, "__esModule", { value: true });' +
      'var __esmDefault = function (m) { return m && m.__esModule ? m["default"] : m; };' +
      'var __esmImport = function (s) { return new Promise(function (ok) { ok(require(String(s))); }); };' +
      'var __esmResolve = function (s) { return require("url").pathToFileURL(require.resolve(s)).href; };';
    // The export getters sit in the scope of the declarations they read.
    if (/\bawait\b/.test(src)) {
      return prelude + '(async function () {' + head.join('') + '\n' + src + '\n})().catch(function (e) { globalThis.__hostUncaught(e); });';
    }
    return prelude + head.join('') + src;
  }

  root.__ccTransform = { lowerUsing: lowerUsing, esmToCjs: esmToCjs };
})(globalThis);
