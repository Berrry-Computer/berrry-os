'use strict';
// `git` as a just-bash command (tools/just-bash/jb-shell.js commandDirs) on
// isomorphic-git (MIT, NOTICE.md; bundled by tools/baremetal/claude/git/
// build.sh into ../git/isomorphic-git.cjs). Pure JS: the repo is read and
// written through the host's fs, the network goes through its fetch.
//
//   init  clone [--depth N] [-b BR] URL [DIR]  status [-s]  add PATHS|.|-A
//   rm PATHS  commit [-a] -m MSG  log [-n N] [--oneline]  diff [--cached] [PATHS]
//   branch [NAME]  checkout BR  fetch [REMOTE]  pull [--ff-only]  push [REMOTE] [BR]
//   remote [-v] | remote add NAME URL  config [--get] KEY [VALUE]  rev-parse HEAD
//   global: -C DIR (-c k=v is accepted and ignored)
//
// Auth for HTTPS (fetch/pull/push/clone of a private repo): the token in
// $GIT_TOKEN, $GH_TOKEN or $GITHUB_TOKEN, else `git config berrry.token`,
// sent as x-access-token:<token>. Author: `user.name`/`user.email` from
// the repo config, $GIT_AUTHOR_NAME/$GIT_AUTHOR_EMAIL, else a default.
// FAT32: init/clone set core.filemode false and core.symlinks false.
// Not here: merge commits (pull is fast-forward only), rebase, stash,
// submodules, ssh remotes.
const path = require('path');
const fs = require('fs');

function loadGit() {
  for (const p of [path.join(__dirname, '../git/isomorphic-git.cjs'),
    path.join(__dirname, '../../../../build/baremetal-git/isomorphic-git.cjs')]) {
    if (fs.existsSync(p)) return require(p);
  }
  throw new Error('isomorphic-git bundle not found (tools/baremetal/claude/git/build.sh)');
}

class Usage extends Error {}

function opts(args, spec) {
  // spec: { flag: 'bool' | 'value' }, short and long names alike
  const o = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { o._.push(...args.slice(i + 1)); break; }
    let k = a, v;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { k = a.slice(0, eq); v = a.slice(eq + 1); }
    if (spec[k] === 'bool') o[k] = true;
    else if (spec[k] === 'value') o[k] = v !== undefined ? v : args[++i];
    else if (/^-n?\d+$/.test(a) && spec['-n']) o['-n'] = a.replace(/^-n?/, '');
    else if (/^-[a-zA-Z]{2,}$/.test(a) && [...a.slice(1)].every((c) => spec['-' + c])) {
      // -am "msg": bool flags, the last one may take the value
      const cs = [...a.slice(1)];
      cs.forEach((c, j) => { if (spec['-' + c] === 'value') { if (j === cs.length - 1) o['-' + c] = args[++i]; else throw new Usage(`bad option ${a}`); } else o['-' + c] = true; });
    } else if (a.startsWith('-') && a !== '-') throw new Usage(`unknown option ${a}`);
    else o._.push(a);
  }
  return o;
}

// ---- line diff (Myers, O(ND)) -> unified hunks ----
function diffLines(a, b) {
  const n = a.length, m = b.length, max = n + m, off = max + 1;
  const v = new Int32Array(2 * max + 3), trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
    if (d > 20000) return null;
  }
  const ops = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d], k = x - y;
    const pk = (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) ? k + 1 : k - 1;
    const px = vv[off + pk], py = px - pk;
    while (x > px && y > py) { ops.push([' ', a[--x]]); y--; }
    if (d > 0) { if (x === px) ops.push(['+', b[--y]]); else ops.push(['-', a[--x]]); }
  }
  return ops.reverse();
}

function unified(name, oldText, newText, oldName, newName) {
  const split = (t) => { if (t == null) return []; const l = t.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };
  const a = split(oldText), b = split(newText);
  let out = `diff --git a/${name} b/${name}\n`;
  if (oldText == null) out += 'new file mode 100644\n';
  if (newText == null) out += 'deleted file mode 100644\n';
  out += `--- ${oldText == null ? '/dev/null' : 'a/' + (oldName || name)}\n+++ ${newText == null ? '/dev/null' : 'b/' + (newName || name)}\n`;
  const ops = diffLines(a, b);
  if (!ops) return out + '(diff too large)\n';
  const C = 3;
  let i = 0, ai = 0, bi = 0;
  const pos = ops.map((op) => { const p = [ai, bi]; if (op[0] !== '+') ai++; if (op[0] !== '-') bi++; return p; });
  while (i < ops.length) {
    while (i < ops.length && ops[i][0] === ' ') i++;
    if (i >= ops.length) break;
    let s = Math.max(0, i - C), e = i;
    for (;;) {
      while (e < ops.length && ops[e][0] !== ' ') e++;
      let j = e; while (j < ops.length && ops[j][0] === ' ' && j - e < 2 * C) j++;
      if (j < ops.length && ops[j][0] !== ' ') { e = j; continue; }
      e = Math.min(ops.length, e + C); break;
    }
    const h = ops.slice(s, e);
    const oc = h.filter((o) => o[0] !== '+').length, nc = h.filter((o) => o[0] !== '-').length;
    const [as, bs] = pos[s];
    out += `@@ -${oc ? as + 1 : as},${oc} +${nc ? bs + 1 : bs},${nc} @@\n` + h.map((o) => o[0] + o[1]).join('\n') + '\n';
    i = e;
  }
  return out;
}

module.exports = async function git(args, io) {
  const ig = loadGit();
  const G = ig.git, http = ig.http;
  const say = (s) => io.stdout.write(s);
  const err = (s) => io.stderr.write(s);
  let cwd = io.cwd;
  const env = io.env || {};
  // global options before the subcommand: -C DIR, -c k=v (ignored)
  args = args.slice();
  while (args[0] === '-C' || args[0] === '-c') {
    if (args[0] === '-C') cwd = path.resolve(cwd, args[1] || '.');
    args.splice(0, 2);
  }

  async function findRoot(from) {
    try { return await G.findRoot({ fs, filepath: from }); } catch (_) { return null; }
  }
  async function repo() {
    const dir = await findRoot(cwd);
    if (!dir) { const e = new Error('not a git repository (or any of the parent directories): .git'); e.code = 128; throw e; }
    return dir;
  }
  const rel = (dir, p) => path.relative(dir, path.resolve(cwd, p)).split(path.sep).join('/') || '.';
  async function cfg(dir, key) { try { return await G.getConfig({ fs, dir, path: key }); } catch (_) { return undefined; } }
  async function author(dir) {
    return {
      name: env.GIT_AUTHOR_NAME || await cfg(dir, 'user.name') || 'Berrry OS (baremetal)',
      email: env.GIT_AUTHOR_EMAIL || await cfg(dir, 'user.email') || 'baremetal@berrry.app',
    };
  }
  const tokenFor = async (dir) => env.GIT_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN || (dir && await cfg(dir, 'berrry.token'));
  const net = (dir) => ({
    http, onAuth: async () => { const t = await tokenFor(dir); return t ? { username: 'x-access-token', password: t } : { cancel: true }; },
    onProgress: undefined,
  });
  async function fatConfig(dir) {
    await G.setConfig({ fs, dir, path: 'core.filemode', value: false });
    await G.setConfig({ fs, dir, path: 'core.symlinks', value: false });
  }
  async function blobText(dir, ref, filepath) {
    try {
      const oid = await G.resolveRef({ fs, dir, ref });
      const r = await G.readBlob({ fs, dir, oid, filepath });
      return Buffer.from(r.blob).toString('utf8');
    } catch (_) { return null; }
  }
  async function indexText(dir, filepath) {
    // the staged blob: walk STAGE
    let text = null;
    await G.walk({ fs, dir, trees: [G.STAGE()], map: async (fp, [e]) => {
      if (fp === '.') return true;
      if (!filepath.startsWith(fp)) return null;
      if (fp === filepath && e) { const r = await G.readBlob({ fs, dir, oid: await e.oid() }); text = Buffer.from(r.blob).toString('utf8'); }
      return true;
    } });
    return text;
  }
  const workText = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch (_) { return null; } };

  const sub = args[0];
  const rest = args.slice(1);
  const t0 = Date.now();
  try {
    switch (sub) {
      case undefined: case 'help': case '--help': case '-h':
        say('usage: git <init|clone|status|add|rm|commit|log|diff|branch|checkout|fetch|pull|push|remote|config|rev-parse> ...\n(isomorphic-git; see tools/baremetal/claude/bin/git.js)\n');
        return sub ? 0 : 1;
      case 'version': case '--version':
        say(`git version 2.0.0 (isomorphic-git ${G.version()})\n`); return 0;

      case 'init': {
        const o = opts(rest, { '-b': 'value', '--initial-branch': 'value', '-q': 'bool', '--quiet': 'bool' });
        const dir = path.resolve(cwd, o._[0] || '.');
        fs.mkdirSync(dir, { recursive: true });
        await G.init({ fs, dir, defaultBranch: o['-b'] || o['--initial-branch'] || 'main' });
        await fatConfig(dir);
        if (!o['-q'] && !o['--quiet']) say(`Initialized empty Git repository in ${dir}/.git/\n`);
        return 0;
      }

      case 'clone': {
        const o = opts(rest, { '--depth': 'value', '-b': 'value', '--branch': 'value', '--single-branch': 'bool', '-q': 'bool', '--quiet': 'bool', '--no-tags': 'bool' });
        const url = o._[0];
        if (!url) throw new Usage('clone: URL required');
        const name = o._[1] || url.replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop();
        const dir = path.resolve(cwd, name);
        if (fs.existsSync(dir) && fs.readdirSync(dir).length) { err(`fatal: destination path '${name}' already exists and is not an empty directory.\n`); return 128; }
        if (!o['-q'] && !o['--quiet']) err(`Cloning into '${name}'...\n`);
        const made = !fs.existsSync(dir);
        try {
          await G.clone({ fs, dir, url, ...net(null), ref: o['-b'] || o['--branch'], singleBranch: true,
            depth: o['--depth'] ? Number(o['--depth']) : undefined, noTags: !!o['--no-tags'] });
        } catch (e) {
          if (made) try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
          throw e;
        }
        await fatConfig(dir);
        if (env.GIT_TIMING) err(`[clone ${Date.now() - t0} ms]\n`);
        return 0;
      }

      case 'status': {
        const o = opts(rest, { '-s': 'bool', '--short': 'bool', '--porcelain': 'bool', '-b': 'bool' });
        const dir = await repo();
        const short = o['-s'] || o['--short'] || o['--porcelain'];
        const m = await G.statusMatrix({ fs, dir, filepaths: o._.length ? o._.map((p) => rel(dir, p)) : undefined });
        const staged = [], unstaged = [], untracked = [];
        // statusMatrix: HEAD 0/1; WORKDIR 0 gone, 1 = HEAD, 2 differs;
        // STAGE 0 gone, 1 = HEAD, 2 = WORKDIR, 3 differs from both.
        for (const [f, h, w, s] of m) {
          if (h === 0 && s === 0) { if (w) { untracked.push(f); if (short) say(`?? ${f}\n`); } continue; }
          const x = h === 0 ? 'A' : s === 0 ? 'D' : s === 3 || (s === 2 && w === 2) ? 'M' : ' ';
          const y = s === 0 ? ' ' : w === 0 ? 'D' : s === 3 || (s === 1 && w === 2) ? 'M' : ' ';
          if (x === ' ' && y === ' ') continue;
          if (short) say(`${x}${y} ${f}\n`);
          if (x !== ' ') staged.push([x, f]);
          if (y !== ' ') unstaged.push([y, f]);
        }
        if (!short) {
          const branch = await G.currentBranch({ fs, dir }) || '(detached HEAD)';
          say(`On branch ${branch}\n`);
          const word = { A: 'new file', M: 'modified', D: 'deleted' };
          if (staged.length) say('Changes to be committed:\n' + staged.map(([k, f]) => `\t${word[k]}:   ${f}\n`).join('') + '\n');
          if (unstaged.length) say('Changes not staged for commit:\n' + unstaged.map(([k, f]) => `\t${word[k]}:   ${f}\n`).join('') + '\n');
          if (untracked.length) say('Untracked files:\n' + untracked.map((f) => `\t${f}\n`).join('') + '\n');
          if (!staged.length && !unstaged.length && !untracked.length) say('nothing to commit, working tree clean\n');
        }
        return 0;
      }

      case 'add': {
        const o = opts(rest, { '-A': 'bool', '--all': 'bool', '-u': 'bool', '-f': 'bool', '-v': 'bool' });
        const dir = await repo();
        const all = o['-A'] || o['--all'] || o['-u'];
        const pats = o._.length ? o._.map((p) => rel(dir, p)) : all ? ['.'] : null;
        if (!pats) throw new Usage('Nothing specified, nothing added.');
        const under = (f) => pats.some((p) => p === '.' || f === p || f.startsWith(p + '/'));
        const m = await G.statusMatrix({ fs, dir });
        for (const [f, h, w, s] of m) {
          if (!under(f)) continue;
          if (w === 0) { if (s !== 0) await G.remove({ fs, dir, filepath: f }); }
          else if (w !== s || (h === 0 && s === 0)) { if (o['-u'] && h === 0 && s === 0) continue; await G.add({ fs, dir, filepath: f }); }
        }
        return 0;
      }

      case 'rm': {
        const o = opts(rest, { '--cached': 'bool', '-r': 'bool', '-f': 'bool', '-q': 'bool' });
        const dir = await repo();
        for (const p of o._) {
          const f = rel(dir, p);
          await G.remove({ fs, dir, filepath: f });
          if (!o['--cached']) { try { fs.rmSync(path.join(dir, f), { recursive: !!o['-r'], force: true }); } catch (_) {} }
          if (!o['-q']) say(`rm '${f}'\n`);
        }
        return 0;
      }

      case 'commit': {
        const o = opts(rest, { '-m': 'value', '--message': 'value', '-a': 'bool', '--all': 'bool', '-q': 'bool', '--allow-empty': 'bool' });
        const dir = await repo();
        const message = o['-m'] || o['--message'];
        if (!message) throw new Usage('commit: -m MSG required (no editor here)');
        if (o['-a'] || o['--all']) {
          for (const [f, h, w, s] of await G.statusMatrix({ fs, dir })) {
            if (h === 0 && s === 0) continue;
            if (w === 0 && s !== 0) await G.remove({ fs, dir, filepath: f });
            else if (w !== s) await G.add({ fs, dir, filepath: f });
          }
        }
        if (!o['--allow-empty']) {
          const changed = (await G.statusMatrix({ fs, dir })).some(([, h, , s]) => (h === 1 && s !== 1) || (h === 0 && s !== 0));
          if (!changed) { say('nothing to commit, working tree clean\n'); return 1; }
        }
        const who = await author(dir);
        const oid = await G.commit({ fs, dir, message, author: who });
        const branch = await G.currentBranch({ fs, dir }) || 'HEAD';
        if (!o['-q']) say(`[${branch} ${oid.slice(0, 7)}] ${message.split('\n')[0]}\n`);
        return 0;
      }

      case 'log': {
        const o = opts(rest, { '-n': 'value', '--max-count': 'value', '--oneline': 'bool', '--format': 'value', '--pretty': 'value' });
        const dir = await repo();
        const depth = Number(o['-n'] || o['--max-count']) || undefined;
        let log;
        try { log = await G.log({ fs, dir, depth, ref: o._[0] || 'HEAD' }); } catch (e) {
          if (e && e.code === 'NotFoundError') { err('fatal: your current branch does not have any commits yet\n'); return 128; }
          throw e;
        }
        const oneline = o['--oneline'] || o['--format'] === 'oneline' || o['--pretty'] === 'oneline';
        for (const { oid, commit: c } of log) {
          if (oneline) { say(`${oid.slice(0, 7)} ${c.message.split('\n')[0]}\n`); continue; }
          const d = new Date(c.author.timestamp * 1000);
          say(`commit ${oid}\nAuthor: ${c.author.name} <${c.author.email}>\nDate:   ${d.toUTCString()}\n\n` +
            c.message.replace(/\n+$/, '').split('\n').map((l) => '    ' + l).join('\n') + '\n\n');
        }
        return 0;
      }

      case 'diff': {
        const o = opts(rest, { '--cached': 'bool', '--staged': 'bool', '--stat': 'bool', '--name-only': 'bool' });
        const dir = await repo();
        const cached = o['--cached'] || o['--staged'];
        const pats = o._.map((p) => rel(dir, p));
        const under = (f) => !pats.length || pats.some((p) => p === '.' || f === p || f.startsWith(p + '/'));
        for (const [f, h, w, s] of await G.statusMatrix({ fs, dir })) {
          if (!under(f)) continue;
          let a, b;
          if (cached) {
            if ((h === 1 && s === 1) || (h === 0 && s === 0)) continue;
            a = h ? await blobText(dir, 'HEAD', f) : null;
            b = s ? await indexText(dir, f) : null;
          } else {
            if (s === 0 || s === 2 || (s === 1 && w === 1)) continue; // untracked or same as index
            a = s === 1 ? await blobText(dir, 'HEAD', f) : await indexText(dir, f);
            b = w ? workText(dir, f) : null;
          }
          if (a === b) continue;
          if (o['--name-only']) { say(f + '\n'); continue; }
          say(unified(f, a, b));
        }
        return 0;
      }

      case 'branch': {
        const o = opts(rest, { '-a': 'bool', '-d': 'bool', '-D': 'bool', '--show-current': 'bool' });
        const dir = await repo();
        const cur = await G.currentBranch({ fs, dir });
        if (o['--show-current']) { if (cur) say(cur + '\n'); return 0; }
        if (o['-d'] || o['-D']) { for (const b of o._) await G.deleteBranch({ fs, dir, ref: b }); return 0; }
        if (o._[0]) { await G.branch({ fs, dir, ref: o._[0] }); return 0; }
        for (const b of await G.listBranches({ fs, dir })) say(`${b === cur ? '*' : ' '} ${b}\n`);
        if (o['-a']) for (const r of await G.listRemotes({ fs, dir })) for (const b of await G.listBranches({ fs, dir, remote: r.remote })) say(`  remotes/${r.remote}/${b}\n`);
        return 0;
      }

      case 'checkout': case 'switch': {
        const o = opts(rest, { '-b': 'value', '-c': 'value', '-f': 'bool', '--': 'bool' });
        const dir = await repo();
        const nb = o['-b'] || o['-c'];
        if (nb) { await G.branch({ fs, dir, ref: nb, checkout: true }); err(`Switched to a new branch '${nb}'\n`); return 0; }
        const ref = o._[0];
        if (!ref) throw new Usage('checkout: branch required');
        await G.checkout({ fs, dir, ref, force: !!o['-f'] });
        err(`Switched to branch '${ref}'\n`);
        return 0;
      }

      case 'fetch': {
        const o = opts(rest, { '--depth': 'value', '-q': 'bool', '--tags': 'bool' });
        const dir = await repo();
        const r = await G.fetch({ fs, dir, ...net(dir), remote: o._[0] || 'origin', ref: o._[1],
          depth: o['--depth'] ? Number(o['--depth']) : undefined, singleBranch: !!o._[1], tags: !!o['--tags'] });
        if (!o['-q']) err(`fetched ${r.fetchHead ? r.fetchHead.slice(0, 7) : '(nothing)'}${env.GIT_TIMING ? ` in ${Date.now() - t0} ms` : ''}\n`);
        return 0;
      }

      case 'pull': {
        const o = opts(rest, { '--ff-only': 'bool', '-q': 'bool', '--rebase': 'bool' });
        if (o['--rebase']) throw new Usage('pull --rebase: not supported (fast-forward only)');
        const dir = await repo();
        const ref = o._[1] || await G.currentBranch({ fs, dir });
        const before = await G.resolveRef({ fs, dir, ref: 'HEAD' }).catch(() => null);
        await G.pull({ fs, dir, ...net(dir), remote: o._[0] || 'origin', ref, fastForwardOnly: true, singleBranch: true, author: await author(dir) });
        const after = await G.resolveRef({ fs, dir, ref: 'HEAD' });
        if (!o['-q']) say(before === after ? 'Already up to date.\n' : `Updating ${String(before).slice(0, 7)}..${after.slice(0, 7)}\nFast-forward\n`);
        return 0;
      }

      case 'push': {
        const o = opts(rest, { '-f': 'bool', '--force': 'bool', '-u': 'bool', '--set-upstream': 'bool', '-q': 'bool' });
        const dir = await repo();
        const remote = o._[0] || 'origin';
        let ref = o._[1] || await G.currentBranch({ fs, dir }), remoteRef;
        if (ref && ref.includes(':')) [ref, remoteRef] = ref.split(':');
        if (!(await tokenFor(dir))) err('git: no token ($GIT_TOKEN, $GH_TOKEN, $GITHUB_TOKEN or `git config berrry.token`)\n');
        const r = await G.push({ fs, dir, ...net(dir), remote, ref, remoteRef, force: !!(o['-f'] || o['--force']) });
        if (!r.ok) { err(`push failed: ${JSON.stringify(r.refs)}\n`); return 1; }
        if (o['-u'] || o['--set-upstream']) {
          await G.setConfig({ fs, dir, path: `branch.${ref}.remote`, value: remote });
          await G.setConfig({ fs, dir, path: `branch.${ref}.merge`, value: `refs/heads/${remoteRef || ref}` });
        }
        if (!o['-q']) err(`To ${await cfg(dir, `remote.${remote}.url`)}\n   ${ref} -> ${remoteRef || ref}\n`);
        return 0;
      }

      case 'remote': {
        const dir = await repo();
        if (rest[0] === 'add') { await G.addRemote({ fs, dir, remote: rest[1], url: rest[2] }); return 0; }
        if (rest[0] === 'remove' || rest[0] === 'rm') { await G.deleteRemote({ fs, dir, remote: rest[1] }); return 0; }
        if (rest[0] === 'get-url') { say((await cfg(dir, `remote.${rest[1] || 'origin'}.url`) || '') + '\n'); return 0; }
        const v = rest[0] === '-v';
        for (const r of await G.listRemotes({ fs, dir })) say(v ? `${r.remote}\t${r.url} (fetch)\n${r.remote}\t${r.url} (push)\n` : `${r.remote}\n`);
        return 0;
      }

      case 'config': {
        const o = opts(rest, { '--get': 'bool', '--global': 'bool', '--local': 'bool', '--unset': 'bool', '-l': 'bool', '--list': 'bool' });
        const dir = await repo();
        if (o['--global']) err('git: no global config here; writing the repo config\n');
        const [key, value] = o._;
        if (o['-l'] || o['--list']) { say(fs.readFileSync(path.join(dir, '.git/config'), 'utf8')); return 0; }
        if (!key) throw new Usage('config: KEY required');
        if (o['--unset']) { await G.setConfig({ fs, dir, path: key, value: undefined }); return 0; }
        if (value === undefined) { const v = await cfg(dir, key); if (v === undefined) return 1; say(/token/i.test(key) ? '(set)\n' : `${v}\n`); return 0; }
        await G.setConfig({ fs, dir, path: key, value });
        return 0;
      }

      case 'rev-parse': {
        const dir = await repo();
        if (rest[0] === '--show-toplevel') { say(dir + '\n'); return 0; }
        if (rest[0] === '--abbrev-ref') { say((await G.currentBranch({ fs, dir }) || 'HEAD') + '\n'); return 0; }
        const short = rest[0] === '--short';
        const oid = await G.resolveRef({ fs, dir, ref: rest[short ? 1 : 0] || 'HEAD' });
        say((short ? oid.slice(0, 7) : oid) + '\n');
        return 0;
      }

      default:
        err(`git: '${sub}' is not a git command here (isomorphic-git; see git help)\n`);
        return 1;
    }
  } catch (e) {
    if (e instanceof Usage) { err(`usage: git ${sub}: ${e.message}\n`); return 129; }
    err(`fatal: ${e && e.message || e}\n`);
    return typeof (e && e.code) === 'number' ? e.code : 128;
  }
};
