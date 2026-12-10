// Structured control flow for raised functions: block graph -> JS loops, if/else and labeled blocks.
//
//   import { structureFunction } from './structure.mjs';
//   const r = structureFunction(blocks, entry);   // null = keep the `for(;;) switch(pc)` form
//   const w = splitWebs(blocks, entry, names);     // optional: one JS variable per value web (or null)
//   const a = aliasBuiltins(lines);                // Math.imul(...) -> $imul(...) + `$imul = Math.imul`
//   node structure.mjs --selftest [N]             // random CFGs: structured run == switch run
//
// blocks: Map(id -> { code: string[], term }), entry: block id. term is one of
//   { k: 'goto', to, mat }                    unconditional edge; mat = statements on the edge
//   { k: 'if', cond, t: {to, mat}, f: {to, mat} }
//   { k: 'stop' }                             code already ends in return / throw / $fb(...)
// Result: { code: string[] (statement lines, unindented nesting by 2), vars: string[] (extra lets) }.
//
// Algorithm: Ramsey, "Beyond Relooper" (ICFP 2022). Over the dominator tree, a loop header (target of a
// back edge) wraps its subtree in `L<h>: for (;;)`; a merge node (>= 2 forward in-edges) is placed right
// after a labeled block `B<m>: { ... }` that every edge into it leaves with `break B<m>`; any other
// successor is inlined at its only predecessor. Back edges become `continue L<h>`. Every path of the
// raw output ends in an explicit jump, so a tidy pass can then strip jumps that only fall through, drop
// unreferenced labels, hoist else-arms after a then-arm that jumps, and turn `for (;;)` into `while` /
// `do-while` when the exit test is first / last.
//
// Irreducible graphs: a retreating edge whose target does not dominate its source marks an irreducible
// cycle. Its strongly connected component collapses into one node whose body is
// `R<n>: for (;;) switch ($pc) { case <block>: ... }` over that component's blocks only; edges entering
// it set `$pc`, edges leaving it set `$pc` to the exit and break, and the node dispatches on `$pc`
// afterwards. The rest of the function stays structured.

const raw = (s) => ({ t: 'raw', s });
const JUMP_RAW = /(?:^|[;{}]\s*)(?:return|throw)\b[^;]*;\s*$|^\$fb\(/;

/** list of the out-edges of a term (the objects themselves: mutating one redirects the edge) */
function edgesOf(term) {
  if (term.k === 'goto') return [term.e];
  if (term.k === 'if') return [term.t, term.f];
  if (term.k === 'multi') return term.cases.map((c) => c.e);
  return [];
}

export function structureFunction(blocks, entry, opts = {}) {
  // ---- internal graph: nodes Map(id -> {stmts, term, members?})
  const nodes = new Map();
  for (const [id, b] of blocks) {
    const t = b.term;
    if (!t) return null;
    let term;
    if (t.k === 'goto') term = { k: 'goto', e: { to: t.to, mat: t.mat || [] } };
    else if (t.k === 'if') term = { k: 'if', cond: t.cond, t: { to: t.t.to, mat: t.t.mat || [] }, f: { to: t.f.to, mat: t.f.mat || [] } };
    else if (t.k === 'stop') {
      const last = b.code[b.code.length - 1];
      if (!last || !JUMP_RAW.test(last.trim())) return null;   // would fall into the next case under the switch
      term = { k: 'stop' };
    } else return null;
    for (const e of edgesOf(term)) if (!blocks.has(e.to)) return null;
    nodes.set(id, { id, stmts: b.code.map(raw), term });
  }
  if (!nodes.has(entry)) return null;
  let entryPc;          // $pc at function entry when the entry block sits in a switch region
  let nextId = Math.max(...nodes.keys()) + 1;
  let regions = 0;

  const succ = (n) => edgesOf(nodes.get(n).term).map((e) => e.to);
  const analyse = () => {
    // reachable nodes in reverse postorder (iterative DFS)
    const seen = new Set([entry]), post = [], stack = [[entry, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1], ss = succ(top[0]);
      if (top[1] < ss.length) { const s = ss[top[1]++]; if (!seen.has(s)) { seen.add(s); stack.push([s, 0]); } }
      else { post.push(top[0]); stack.pop(); }
    }
    const order = post.reverse(), rpo = new Map(order.map((n, i) => [n, i]));
    const preds = new Map(order.map((n) => [n, []]));
    for (const n of order) for (const s of succ(n)) preds.get(s).push(n);
    // dominators: Cooper, Harvey, Kennedy
    const idom = new Map([[entry, entry]]);
    const inter = (a, b) => { while (a !== b) { while (rpo.get(a) > rpo.get(b)) a = idom.get(a); while (rpo.get(b) > rpo.get(a)) b = idom.get(b); } return a; };
    for (let changed = true; changed;) {
      changed = false;
      for (const n of order) {
        if (n === entry) continue;
        let d;
        for (const p of preds.get(n)) if (idom.has(p)) d = d === undefined ? p : inter(p, d);
        if (idom.get(n) !== d) { idom.set(n, d); changed = true; }
      }
    }
    const dominates = (a, b) => { for (;;) { if (a === b) return true; if (b === entry) return false; b = idom.get(b); } };
    return { order, rpo, preds, idom, dominates };
  };

  // ---- collapse irreducible strongly connected components
  let A;
  for (let guard = 0; ; guard++) {
    if (guard > 1000) return null;
    A = analyse();
    for (const n of [...nodes.keys()]) if (!A.rpo.has(n)) nodes.delete(n);   // unreachable
    let bad = null;
    for (const u of A.order) for (const v of succ(u)) if (A.rpo.get(v) <= A.rpo.get(u) && !A.dominates(v, u)) bad = bad || u;
    if (bad === null) break;
    const scc = sccOf(bad, A.order, succ);
    collapse(scc);
  }

  function collapse(scc) {
    const rid = nextId++;
    regions++;
    const members = [];
    for (const n of scc) { const N = nodes.get(n); if (N.members) members.push(...N.members); else members.push(N); }
    const ids = new Set(members.map((m) => m.id));
    // edges into a flattened inner region go straight to the member again
    for (const m of members) for (const e of edgesOf(m.term)) if (e.enter !== undefined && scc.has(e.to)) { e.to = e.enter; delete e.enter; }
    // exits, keyed by the $pc value that selects them
    const exits = new Map();
    for (const m of members) for (const e of edgesOf(m.term)) if (!ids.has(e.to)) { const key = e.enter ?? e.to; if (!exits.has(key)) exits.set(key, { to: e.to, enter: e.enter }); }
    for (const n of scc) nodes.delete(n);
    // edges from outside into the component enter through $pc
    for (const N of nodes.values()) for (const e of edgesOf(N.term)) {
      if (ids.has(e.to)) { e.enter = e.to; e.to = rid; } else if (scc.has(e.to)) e.to = rid;
    }
    if (scc.has(entry)) { if (ids.has(entry)) entryPc = entry; entry = rid; }
    const ex = [...exits];
    const term = !ex.length ? { k: 'stop' }
      : ex.length === 1 ? { k: 'goto', e: { to: ex[0][1].to, mat: [], enter: ex[0][1].enter } }
        : { k: 'multi', disc: '$pc', cases: ex.map(([key, x]) => ({ v: key, e: { to: x.to, mat: [], enter: x.enter, pcSet: x.enter !== undefined } })) };
    const R = { id: rid, members, ids, multi: ex.length > 1, term };
    R.stmts = null;  // built at emission (needs the region label only)
    nodes.set(rid, R);
  }

  const regionStmts = (R) => {
    const label = 'R' + R.id;
    const br = (e) => {
      const pre = e.mat.map(raw);
      if (R.ids.has(e.to)) return [...pre, raw(`$pc = ${e.to};`), { t: 'continue', label }];
      return [...pre, ...(R.multi || e.enter !== undefined ? [raw(`$pc = ${e.enter ?? e.to};`)] : []), { t: 'break', label }];
    };
    const cases = R.members.map((m) => {
      const body = [...m.stmts];
      const t = m.term;
      if (t.k === 'goto') body.push(...br(t.e));
      else if (t.k === 'if') body.push({ t: 'if', cond: t.cond, then: br(t.t), else: br(t.f) });
      else if (t.k === 'multi') body.push({ t: 'switch', disc: t.disc, cases: t.cases.map((c) => ({ v: c.v, body: br(c.e) })) });
      return { v: m.id, body };
    });
    return [{ t: 'loop', kind: 'for', label, body: [{ t: 'switch', disc: '$pc', cases }] }];
  };

  // ---- Ramsey's structuring over the (now reducible) graph
  const { order, rpo, idom } = A;
  const kids = new Map(order.map((n) => [n, []]));
  for (const n of order) if (n !== entry) kids.get(idom.get(n)).push(n);
  const fwdIn = new Map(order.map((n) => [n, 0]));
  const headers = new Set();
  for (const u of order) for (const v of succ(u)) { if (rpo.get(v) > rpo.get(u)) fwdIn.set(v, fwdIn.get(v) + 1); else headers.add(v); }
  const isMerge = (n) => fwdIn.get(n) >= 2;
  const stmtsOf = (N) => (N.members ? regionStmts(N) : N.stmts);

  const doBranch = (from, e) => {
    const pre = e.mat.map(raw);
    if (e.enter !== undefined && !e.pcSet) pre.push(raw(`$pc = ${e.enter};`));
    if (rpo.get(e.to) <= rpo.get(from)) return [...pre, { t: 'continue', label: 'L' + e.to }];
    if (isMerge(e.to)) return [...pre, { t: 'break', label: 'B' + e.to }];
    return [...pre, ...doTree(e.to)];
  };
  const nodeWithin = (x, ys) => {
    if (ys.length) { const [y, ...rest] = ys; return [{ t: 'block', label: 'B' + y, body: nodeWithin(x, rest) }, ...doTree(y)]; }
    const N = nodes.get(x), out = [...stmtsOf(N)], t = N.term;
    if (t.k === 'goto') out.push(...doBranch(x, t.e));
    else if (t.k === 'if') out.push({ t: 'if', cond: t.cond, then: doBranch(x, t.t), else: doBranch(x, t.f) });
    else if (t.k === 'multi') out.push({ t: 'switch', disc: t.disc, cases: t.cases.map((c) => ({ v: c.v, body: doBranch(x, c.e) })) });
    return out;
  };
  function doTree(x) {
    const ms = kids.get(x).filter(isMerge).sort((a, b) => rpo.get(b) - rpo.get(a));
    const code = nodeWithin(x, ms);
    return headers.has(x) ? [{ t: 'loop', kind: 'for', label: 'L' + x, body: code }] : code;
  }

  let ast = doTree(entry);
  if (opts.tidy !== false) {
    let prev = '';
    for (let k = 0; k < 12; k++) { ast = tidy(ast); const s = print(ast).join('\n'); if (s === prev) break; prev = s; }
  }
  return { code: print(ast), vars: regions ? [`$pc = ${entryPc ?? 0}`] : [], regions, loops: headers.size + regions };
}

/** the strongly connected component (of the reachable graph) holding node u */
function sccOf(u, order, succ) {
  const index = new Map(), low = new Map(), on = new Set(), st = [];
  let i = 0, found = null;
  const visit = (v) => {
    index.set(v, i); low.set(v, i); i++; st.push(v); on.add(v);
    for (const w of succ(v)) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const comp = new Set();
      for (;;) { const w = st.pop(); on.delete(w); comp.add(w); if (w === v) break; }
      if (comp.has(u)) found = comp;
    }
  };
  for (const v of order) if (!index.has(v)) visit(v);
  return found;
}

// ---------------------------------------------------------------- tidy
const neg = (c) => {
  if (c.startsWith('!(') && c.endsWith(')')) {
    let d = 0, ok = true;
    for (const ch of c.slice(2, -1)) { if (ch === '(') d++; else if (ch === ')' && --d < 0) { ok = false; break; } }
    if (ok && d === 0) return c.slice(2, -1);
  }
  return `!(${c})`;
};

/** number of break/continue statements naming label inside list */
function refs(list, label) {
  let n = 0;
  const walk = (l) => {
    for (const s of l) {
      if ((s.t === 'break' || s.t === 'continue') && s.label === label) n++;
      else if (s.t === 'if') { walk(s.then); walk(s.else || []); }
      else if (s.t === 'block' || s.t === 'loop') walk(s.body);
      else if (s.t === 'switch') for (const c of s.cases) walk(c.body);
    }
  };
  walk(list);
  return n;
}
const refsOf = (list, label, kind) => {
  let n = 0;
  const walk = (l) => { for (const s of l) { if (s.t === kind && s.label === label) n++; else if (s.t === 'if') { walk(s.then); walk(s.else || []); } else if (s.t === 'block' || s.t === 'loop') walk(s.body); else if (s.t === 'switch') for (const c of s.cases) walk(c.body); } };
  walk(list);
  return n;
};

/** control never reaches the statement after list */
function endsJump(list) {
  const s = list[list.length - 1];
  if (!s) return false;
  if (s.t === 'break' || s.t === 'continue') return true;
  if (s.t === 'raw') return JUMP_RAW.test(s.s.trim());
  if (s.t === 'if') return !!(s.else && s.else.length) && endsJump(s.then) && endsJump(s.else);
  if (s.t === 'block') return refs(s.body, s.label) === 0 && endsJump(s.body);
  if (s.t === 'loop') return s.kind === 'for' && refsOf(s.body, s.label, 'break') === 0;
  if (s.t === 'switch') return s.cases.every((c) => endsJump(c.body));   // printed with a throwing default
  return false;
}

/** remove a `kind label` that is the last thing executed on a path falling off list */
function stripTail(list, kind, label) {
  const last = list[list.length - 1];
  if (!last) return;
  if (last.t === kind && last.label === label) { list.pop(); return; }
  if (last.t === 'if') { stripTail(last.then, kind, label); stripTail(last.else, kind, label); }
  else if (last.t === 'block') stripTail(last.body, kind, label);
}

function tidy(list) {
  const out = [];
  for (const s0 of list) {
    let s = s0;
    if (s.t === 'if') {
      s.then = tidy(s.then); s.else = tidy(s.else || []);
      if (!s.then.length && s.else.length) { s.cond = neg(s.cond); [s.then, s.else] = [s.else, []]; }
      if (!s.then.length && !s.else.length) continue;      // conditions are pure comparisons
      if (s.else.length && endsJump(s.then)) { out.push({ ...s, else: [] }, ...s.else); if (endsJump(s.else)) break; continue; }
      if (s.else.length && endsJump(s.else)) { out.push({ t: 'if', cond: neg(s.cond), then: s.else, else: [] }, ...s.then); if (endsJump(s.then)) break; continue; }
    } else if (s.t === 'block') {
      s.body = tidy(s.body);
      stripTail(s.body, 'break', s.label);
      // B: { A; if (c) { X; break B } Y }  ->  B: { A; if (c) { X } else { Y } }
      const k = s.body.findIndex((x) => { if (x.t !== 'if' || (x.else && x.else.length)) return false; const l = x.then[x.then.length - 1]; return l && l.t === 'break' && l.label === s.label; });
      if (k >= 0) s.body = [...s.body.slice(0, k), { t: 'if', cond: s.body[k].cond, then: s.body[k].then.slice(0, -1), else: s.body.slice(k + 1) }];
      if (!refs(s.body, s.label)) { const inner = s.body; out.push(...inner); if (endsJump(inner)) break; continue; }
    } else if (s.t === 'loop') {
      s.body = tidy(s.body);
      if (s.kind === 'for') stripTail(s.body, 'continue', s.label);
      const r = loopShape(s);
      if (r) { out.push(...r); if (endsJump(r)) break; continue; }
    } else if (s.t === 'switch') {
      for (const c of s.cases) c.body = tidy(c.body);
    }
    out.push(s);
    if (endsJump([s])) break;      // what follows a jump is dead
  }
  return out;
}

/** for(;;) whose exit test comes first / last -> while / do-while, exit code hoisted after the loop */
function loopShape(s) {
  if (s.kind !== 'for') return null;
  const L = s.label, b = s.body;
  const exitIf = (x) => x && x.t === 'if' && !(x.else && x.else.length) && endsJump(x.then) && refs(x.then, L) === 0;
  // while: if (k) { X } rest  ->  while (!k) { rest } X
  if (b.length > 1 && exitIf(b[0]) && refsOf(b.slice(1), L, 'break') === 0) {
    return [{ t: 'loop', kind: 'while', label: L, cond: neg(b[0].cond), body: b.slice(1) }, ...b[0].then];
  }
  // while: if (c) { X; continue L } Y  ->  while (c) { X } Y   (X never falls into Y)
  if (b.length > 1 && b[0].t === 'if' && !(b[0].else && b[0].else.length) && endsJump(b[0].then) && refsOf(b[0].then, L, 'break') === 0
      && refs(b.slice(1), L) === 0 && endsJump(b.slice(1))) {
    const body = [...b[0].then];
    stripTail(body, 'continue', L);
    return [{ t: 'loop', kind: 'while', label: L, cond: b[0].cond, body }, ...b.slice(1)];
  }
  // do-while: A; if (c) continue L; X  ->  do { A } while (c); X
  const k = b.findIndex((x) => x.t === 'if' && !(x.else && x.else.length) && x.then.length === 1 && x.then[0].t === 'continue' && x.then[0].label === L);
  if (k > 0 && refs(b.slice(0, k), L) === 0 && refs(b.slice(k + 1), L) === 0 && endsJump(b.slice(k + 1))) {
    return [{ t: 'loop', kind: 'do', label: L, cond: b[k].cond, body: b.slice(0, k) }, ...b.slice(k + 1)];
  }
  // do-while: A; if (k) { X }  ->  do { A } while (!k); X
  const last = b[b.length - 1];
  if (b.length > 1 && exitIf(last) && refs(b.slice(0, -1), L) === 0) {
    return [{ t: 'loop', kind: 'do', label: L, cond: neg(last.cond), body: b.slice(0, -1) }, ...last.then];
  }
  return null;
}

// ---------------------------------------------------------------- print
function print(list, ind = '') {
  const L = [];
  const lab = (s, body) => (refs(body, s.label) ? `${s.label}: ` : '');
  for (const s of list) {
    if (s.t === 'raw') L.push(ind + s.s.trim());
    else if (s.t === 'break' || s.t === 'continue') L.push(`${ind}${s.t} ${s.label};`);
    else if (s.t === 'block') { L.push(`${ind}${lab(s, s.body)}{`, ...print(s.body, ind + '  '), `${ind}}`); }
    else if (s.t === 'loop') {
      const head = s.kind === 'for' ? 'for (;;) {' : s.kind === 'while' ? `while (${s.cond}) {` : 'do {';
      L.push(`${ind}${lab(s, s.body)}${head}`, ...print(s.body, ind + '  '), s.kind === 'do' ? `${ind}} while (${s.cond});` : `${ind}}`);
    } else if (s.t === 'if') {
      let cur = s, first = true;
      for (;;) {
        L.push(`${ind}${first ? '' : '} else '}if (${cur.cond}) {`, ...print(cur.then, ind + '  '));
        first = false;
        const el = cur.else || [];
        if (el.length === 1 && el[0].t === 'if') { cur = el[0]; continue; }
        if (el.length) L.push(`${ind}} else {`, ...print(el, ind + '  '));
        L.push(`${ind}}`);
        break;
      }
    } else if (s.t === 'switch') {
      L.push(`${ind}switch (${s.disc}) {`);
      for (const c of s.cases) L.push(`${ind}  case ${c.v}: {`, ...print(c.body, ind + '    '), `${ind}  }`);
      L.push(`${ind}  default: throw new Error("bad pc");`, `${ind}}`);
    }
  }
  return L;
}

// ---------------------------------------------------------------- value webs (SSA-ish register names)
// A register the raiser reuses for unrelated values (x6 = loop index, later x6 = a product) becomes one
// variable per web: the union of the definitions that reach a common use. A web holding the function's
// entry value keeps the register's name (it may be a parameter read from G). Works on the block graph
// before structuring, over statement strings: `NAME = expr;` defines NAME, every other mention is a use.
// Anything else touching a candidate name (compound assignment, ++, an assignment not at statement
// start) gives up for the whole function (null), and the caller keeps the register names.

/** identifiers outside string literals, not after `.`: [{name, i}] */
function idents(s) {
  const out = [];
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') { i++; while (i < s.length && s[i] !== c) i += s[i] === '\\' ? 2 : 1; i++; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1; while (j < s.length && /[\w$]/.test(s[j])) j++;
      let p = i - 1; while (p >= 0 && s[p] === ' ') p--;
      if (s[p] !== '.') out.push({ name: s.slice(i, j), i });
      i = j; continue;
    }
    if (/[0-9]/.test(c)) { let j = i + 1; while (j < s.length && /[\w.]/.test(s[j])) j++; i = j; continue; }
    i++;
  }
  return out;
}

/** top-level `;`-separated parts of a statement string: [{from, to}] */
function parts(s) {
  const out = [];
  let d = 0, from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === '`') { i++; while (i < s.length && s[i] !== c) i += s[i] === '\\' ? 2 : 1; continue; }
    if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--;
    else if (c === ';' && d === 0) { out.push({ from, to: i + 1 }); from = i + 1; }
  }
  if (s.slice(from).trim()) out.push({ from, to: s.length });
  return out;
}

export function splitWebs(blocks, entry, names) {
  const cand = new Set(names);
  // program points: per block its code strings, the condition, then one pseudo-node per out-edge (its mat)
  const nodes = [];           // {texts: [{get, set}], succ: []}
  const nodeOf = new Map();
  for (const [id, b] of blocks) {
    const n = { texts: [], succ: [] };
    b.code.forEach((_, k) => n.texts.push({ get: () => b.code[k], set: (v) => { b.code[k] = v; } }));
    if (b.term && b.term.k === 'if') n.texts.push({ get: () => b.term.cond, set: (v) => { b.term.cond = v; }, cond: true });
    nodeOf.set(id, nodes.length); nodes.push(n);
  }
  for (const [id, b] of blocks) {
    const t = b.term; if (!t) return null;
    const es = t.k === 'goto' ? [t] : t.k === 'if' ? [t.t, t.f] : [];
    for (const e of es) {
      if (!nodeOf.has(e.to)) return null;
      const m = { texts: (e.mat || []).map((_, k) => ({ get: () => e.mat[k], set: (v) => { e.mat[k] = v; } })), succ: [] };
      if (!e.mat) e.mat = [];
      nodes[nodeOf.get(id)].succ.push(nodes.length); m.succ.push(nodeOf.get(e.to)); nodes.push(m);
    }
  }
  // occurrences: per node, ordered list of {var, def, text, pos}
  const defs = [];            // def id -> {v, node, k}
  const entryDef = new Map(); // var -> def id
  for (const v of cand) { entryDef.set(v, defs.length); defs.push({ v, entry: true }); }
  const occ = nodes.map(() => []);
  for (let n = 0; n < nodes.length; n++) {
    for (const [ti, T] of nodes[n].texts.entries()) {
      const s = T.get();
      const ids = idents(s).filter((x) => cand.has(x.name));
      if (!ids.length) continue;
      for (const x of ids) {
        const after = s.slice(x.i + x.name.length);
        if (/^\s*(\+\+|--|[-+*/%&|^]=|<<=|>>>?=|\*\*=)/.test(after) || /(\+\+|--)\s*$/.test(s.slice(0, x.i))) return null;
      }
      for (const P of parts(s)) {
        const inPart = ids.filter((x) => x.i >= P.from && x.i < P.to);
        const head = /^\s*([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(s.slice(P.from, P.to));
        let defX = null;
        if (head && cand.has(head[1]) && !T.cond) defX = inPart.find((x) => x.i === P.from + head[0].indexOf(head[1]));
        for (const x of inPart) {
          if (x === defX) continue;
          if (/^\s*=(?!=)/.test(s.slice(x.i + x.name.length))) return null;   // assignment inside an expression
          occ[n].push({ v: x.name, use: true, ti, pos: x.i });
        }
        if (defX) { occ[n].push({ v: defX.name, def: defs.length, ti, pos: defX.i }); defs.push({ v: defX.name }); }
      }
    }
  }
  // reaching definitions per variable (sets of def ids), forward to a fixpoint
  const preds = nodes.map(() => []);
  nodes.forEach((n, i) => n.succ.forEach((s) => preds[s].push(i)));
  const parent = defs.map((_, i) => i);
  const find = (a) => { while (parent[a] !== a) a = parent[a] = parent[parent[a]]; return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  const useWeb = new Map();   // occurrence -> a def id of its web
  const en = nodeOf.get(entry);
  for (const v of cand) {
    const IN = nodes.map(() => null), OUT = nodes.map(() => null);
    const gen = occ.map((o) => { let last = null; for (const x of o) if (x.v === v && x.def !== undefined) last = x.def; return last; });
    const work = [en];
    IN[en] = new Set([entryDef.get(v)]);
    while (work.length) {
      const n = work.pop();
      const out = gen[n] !== null ? new Set([gen[n]]) : new Set(IN[n]);
      if (OUT[n] && OUT[n].size === out.size) continue;
      OUT[n] = out;
      for (const s of nodes[n].succ) {
        const cur = IN[s] || new Set(); const before = cur.size;
        for (const d of out) cur.add(d);
        if (!IN[s] || cur.size !== before) { IN[s] = cur; work.push(s); }
      }
    }
    for (let n = 0; n < nodes.length; n++) {
      if (!IN[n]) continue;
      let live = IN[n];
      for (const x of occ[n]) {
        if (x.v !== v) continue;
        if (x.use) { const ds = [...live]; for (const d of ds) union(ds[0], d); useWeb.set(x, ds[0]); }
        else live = new Set([x.def]);
      }
    }
  }
  // names
  const webName = new Map(), counter = new Map();
  for (const v of cand) webName.set(find(entryDef.get(v)), v);
  const nameOf = (d) => {
    const r = find(d);
    if (!webName.has(r)) { const v = defs[d].v, k = (counter.get(v) || 0) + 1; counter.set(v, k); webName.set(r, `${v}_${k}`); }
    return webName.get(r);
  };
  // rewrite, right to left within each text
  for (let n = 0; n < nodes.length; n++) {
    const byText = new Map();
    for (const x of occ[n]) {
      const d = x.use ? useWeb.get(x) : x.def;
      if (d === undefined) continue;          // unreachable node
      if (!byText.has(x.ti)) byText.set(x.ti, []);
      byText.get(x.ti).push({ pos: x.pos, len: x.v.length, to: nameOf(d) });
    }
    for (const [ti, reps] of byText) {
      let s = nodes[n].texts[ti].get();
      for (const r of reps.sort((a, b) => b.pos - a.pos)) s = s.slice(0, r.pos) + r.to + s.slice(r.pos + r.len);
      nodes[n].texts[ti].set(s);
    }
  }
  const added = [...new Set([...webName.values()].filter((x) => !cand.has(x)))];
  return { added, webs: webName.size };
}

/** hoist `Math.f(` calls into locals: lines rewritten + declarations to add */
export function aliasBuiltins(lines) {
  const used = new Set();
  const re = /(?<![\w$.])Math\.(\w+)\(/g;
  const out = lines.map((l) => {
    if (l.includes('"') || l.includes("'")) return l;   // leave lines with string literals alone
    return l.replace(re, (_, f) => { used.add(f); return `$${f}(`; });
  });
  return { lines: out, decls: [...used].map((f) => `$${f} = Math.${f}`) };
}

// ---------------------------------------------------------------- self test: random CFGs
// Each block logs its id; branch conditions are pure functions of the log so far (as raised conditions are
// pure); a structured run must log exactly what the
// reference `for(;;) switch(pc)` run logs (for 40 draws per graph). Irreducible graphs are common at
// random, so this also checks the switch-region fallback.
function selftest(N = 3000) {
  let seed = 12345;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) | 0) >>> 0) / 4294967296;
  let regionsSeen = 0, loops = 0, webs = 0;
  for (let g = 0; g < N; g++) {
    const n = 2 + Math.floor(rnd() * (+process.env.SELFTEST_MAXN || 12));
    const blocks = new Map();
    for (let b = 0; b < n; b++) {
      const r = rnd(), code = [`T.push(${b}); if (T.length > 60) return;`];
      const pick = () => Math.floor(rnd() * n), v = () => 'a' + Math.floor(rnd() * 4);
      for (let k = Math.floor(rnd() * 4); k > 0; k--) {
        const q = rnd();
        code.push(q < 0.4 ? `${v()} = (${v()} * 3 + ${v()} + ${b}) | 0;` : q < 0.7 ? `${v()} = ${Math.floor(rnd() * 9)};` : `T.push(${v()});`);
      }
      let term;
      if (r < 0.12) { code.push(`T.push(${v()}); return;`); term = { k: 'stop' }; }
      else if (r < 0.45) term = { k: 'goto', to: pick(), mat: rnd() < 0.3 ? [`T.push(-${b + 1});`, `${v()} = ${v()} + 1;`] : [] };
      else term = { k: 'if', cond: `D(T.length * 31 + ${b} + (${v()} & 3)) < 0.5`, t: { to: pick(), mat: rnd() < 0.3 ? [`T.push(-100);`, `${v()} = 5;`] : [] }, f: { to: pick(), mat: [] } };
      blocks.set(b, { code, term });
    }
    // reference: the switch form raise.mjs emits
    const pre = 'let a0 = P[0], a1 = P[1], a2, a3;\n';
    const clone = new Map([...blocks].map(([k, B]) => [k, JSON.parse(JSON.stringify(B))]));
    let ref = pre + 'let pc = 0; for (;;) switch (pc) {\n';
    const go = (e) => `${(e.mat || []).join(' ')} pc = ${e.to}; continue;`;
    for (const [b, B] of blocks) {
      const t = B.term;
      ref += `case ${b}: ${B.code.join(' ')} ` + (t.k === 'goto' ? go(t) : t.k === 'if' ? `if (${t.cond}) { ${go(t.t)} } ${go(t.f)}` : '') + '\n';
    }
    ref += 'default: throw new Error("bad pc"); }';
    const S = structureFunction(blocks, 0);
    if (!S) throw new Error('graph ' + g + ': structureFunction gave up');
    regionsSeen += S.regions ? 1 : 0;
    const src = pre + (S.vars.length ? `let ${S.vars.join(', ')};\n` : '') + S.code.join('\n');
    const W = splitWebs(clone, 0, ['a0', 'a1', 'a2', 'a3']);
    if (!W) throw new Error('graph ' + g + ': splitWebs gave up');
    webs += W.added.length;
    const S2 = structureFunction(clone, 0);
    const src2 = pre + `let ${[...S2.vars, ...W.added, '$unused'].join(', ')};\n` + S2.code.join('\n');
    if (/while|do \{/.test(src)) loops++;
    const run = (body) => {
      const D = (k) => ((Math.imul(k ^ (g * 2654435761), 2246822519) ^ (k >>> 13)) >>> 0) % 1000 / 1000;
      const T = [];
      new Function('T', 'D', 'P', body)(T, D, [3, 4]);
      return T.join(',');
    };
    const a = run(ref);
    let b;
    try { b = run(src); } catch (e) { b = 'THROW ' + e.message; }
    if (a !== b) { console.error(ref + '\n----\n' + src); throw new Error(`graph ${g}: ${a} != ${b}`); }
    let c;
    try { c = run(src2); } catch (e) { c = 'THROW ' + e.message; }
    if (a !== c) { console.error(ref + '\n----\n' + src2); throw new Error(`graph ${g} (webs): ${a} != ${c}`); }
  }
  console.log(`selftest ok: ${N} graphs, ${regionsSeen} with switch regions, ${loops} with while/do-while, ${webs} extra webs`);
}

if (process.argv[1] && process.argv[1].endsWith('structure.mjs') && process.argv.includes('--selftest')) {
  selftest(+process.argv[process.argv.indexOf('--selftest') + 1] || 3000);
}
