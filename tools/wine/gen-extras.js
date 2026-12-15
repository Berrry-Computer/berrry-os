#!/usr/bin/env node
// Store games that are not on the wine-assembly site: free programs taken
// from their own projects' release archives, each with its licence files and
// source archives (docs/berrry-wine.md, "Store games").
//
//   node tools/wine/gen-extras.js                 fetch (or reuse) the archives,
//       check their sha256, stage build/wine-games/site/ and write
//       os/lib/_wine_extras.js (the base URL in it is kept)
//   node tools/wine/gen-extras.js --check         same, but only compare
//   node tools/wine/gen-extras.js --base URL      ask URL for every staged file,
//       compare size and sha256, then record URL as the base (the app offers
//       these programs only once a base is set). --base "" turns them off.
//   python3 -m http.server -b 127.0.0.1 -d build/wine-games/site 8099
//       a local copy to test against: put http://127.0.0.1:8099/ in the app's
//       data dir as wine/extras-base.txt
//
// Nothing here goes to the repo except the generated list: archives and the
// staged site stay under build/ (git-ignored). Needs unzip, tar and, for
// WinBoard's InstallShield package, unshield.
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '../..');
const WORK = path.join(ROOT, 'build/wine-games');
const DL = path.join(WORK, 'dl'), X = path.join(WORK, 'x'), SITE = path.join(WORK, 'site');
const Licenses = require(path.join(ROOT, 'os/lib/_wine_licenses.js'));
const OUT = path.join(ROOT, 'os/lib/_wine_extras.js');
const PART = 4 << 20;   // a bigger file is served as name.part000.. (env.http holds 8 MB on some hosts)

const SVM = 'https://downloads.scummvm.org/frs/';
const SF = 'https://downloads.sourceforge.net/project/';
const TW = 'https://www.muppetlabs.com/~breadbox/pub/software/tworld/';
const SDL = 'https://www.libsdl.org/';
// name (as stored) -> [url, sha256]
const ARCHIVES = {
  'scummvm-0.11.1-win32.zip': [SVM + 'scummvm/0.11.1/scummvm-0.11.1-win32.zip', '4f35e3ba0ad9862b1b5b060d2a87889d4f153b1713b205a844dd07e074b8a0e7'],
  'FOTAQ_Floppy.zip': [SVM + 'extras/Flight%20of%20the%20Amazon%20Queen/FOTAQ_Floppy.zip', '2e59de85f708cdb32bf85c85b394ac091c05f7647e856b71f5b3ae73fde761e0'],
  'BASS-Floppy-1.3.zip': [SVM + 'extras/Beneath%20a%20Steel%20Sky/BASS-Floppy-1.3.zip', 'd0bac1bd61747a67e885fa44b78c78887bf2b15d3dfa2790c483fad651078818'],
  'lure-1.1.zip': [SVM + 'extras/Lure%20of%20the%20Temptress/lure-1.1.zip', 'f3178245a1483da1168c3a11e70b65d33c389f1f5df63d4f3a356886c1890108'],
  'nethack-343-win.zip': ['https://www.nethack.org/download/3.4.3/nethack-343-win.zip', 'c067acbca513961640e0064da21ec41359fda5150533ed53132012d188184ff7'],
  'lmarbles-1.0.8-win32.zip': [SF + 'lgames/lmarbles/lmarbles-1.0.8-win32.zip', '5520b52e17373c75325fbcd058a128c0a8264f5178aa9d721a6d0c824307376f'],
  'SDL-1.2.15-win32.zip': [SDL + 'release/SDL-1.2.15-win32.zip', 'a28bbe38714ef7817b1c1e8082a48f391f15e4043402444b783952fca939edc1'],
  'SDL_mixer-1.2.12-win32.zip': [SDL + 'projects/SDL_mixer/release/SDL_mixer-1.2.12-win32.zip', '33c55da5b875557e897c91109092c5650865ac52665ee887fe6fae0ae7482047'],
  'lw562w.zip': ['https://archive.org/download/lw562w/lw562w.zip', '219f046157191a763da3fc8b12a7d7f1e46b46e2fcc8d6a5edc3667a9d6196b9'],
  'tworld-1.3.2-win32-CCLPs.zip': [TW + 'tworld-1.3.2-win32-CCLPs.zip', '2279211e5a6f4666273673355e93cc38cc6215a6559313a3705874b72fa76b63'],
  'winboard-4_2_7.exe': ['https://ftp.gnu.org/old-gnu/xboard/winboard/winboard-4_2_7.exe', '697c584d21a87c9851a83e763ceff38d03e1916e1b0bda4ae5558dc8c92dd852'],
};
// Source archives, served next to the programs under src/ (GPL 2 section 3:
// the source offered from the same place as the binary) and listed in
// source.html. ScummVM's exe has its libraries linked in: libVorbis and
// libFLAC name their version, libmad is 0.15.1b by constants only 0.15.1 has
// (layer3.c fastsdct), libmpeg2 is 0.4.1 by its two zero checks in
// sequence_display_ext (0.5.0 is younger than this build); libogg and zlib are
// the releases of that time (zlib prints 1.2.3). Its SDL.dll is
// byte for byte the one in SDL-1.2.13-win32.zip.
const XIPH = 'https://downloads.xiph.org/releases/';
const SOURCES = {
  'scummvm-0.11.1.tar.bz2': [SVM + 'scummvm/0.11.1/scummvm-0.11.1.tar.bz2', '0859c2b1e66584b29909dae2c7cc700c408e99fee28a668ca1e06a6df651a58e'],
  'SDL-1.2.13.tar.gz': [SDL + 'release/SDL-1.2.13.tar.gz', '94f99df1d60f296b57f4740650a71b6425da654044ca30f8f0ce34934429e132'],
  'libmad-0.15.1b.tar.gz': [SF + 'mad/libmad/0.15.1b/libmad-0.15.1b.tar.gz', 'bbfac3ed6bfbc2823d3775ebb931087371e142bb0e9bb1bee51a76a6e0078690'],
  'libmpeg2-0.4.1.tar.gz': ['https://code.videolan.org/videolan/libmpeg2/-/archive/0.4.1/libmpeg2-0.4.1.tar.gz', 'c5c1e2f9391ba1c8ece0b6d098f1d93bcede83baec128ae7ae806dccab57105b'],
  'libvorbis-1.2.0.tar.gz': [XIPH + 'vorbis/libvorbis-1.2.0.tar.gz', '6eb7040048e35448fe224fa3fd993eb4e49a905c57893886082f1674d43b0e73'],
  'libogg-1.1.3.tar.gz': [XIPH + 'ogg/libogg-1.1.3.tar.gz', 'bae29e79fbc50bbedf1235852094b71c8c910a1ef0cd42fe4163b7b545630b65'],
  'flac-1.2.0.tar.gz': [XIPH + 'flac/flac-1.2.0.tar.gz', 'e0f8525025addf40e9a4fab88bbb0d34b3d5835676600c6be83a20a8dfbb5e4e'],
  'zlib-1.2.3.tar.gz': ['https://zlib.net/fossils/zlib-1.2.3.tar.gz', '1795c7d067a43174113fdf03447532f373e1c6c57c08d61d9e4e9be5e244b05e'],
  'lmarbles-1.0.8.tar.gz': [SF + 'lgames/lmarbles/lmarbles-1.0.8.tar.gz', '0e5a16a0116d325589b28f3555ced6a0b486f0fd7632cd3d98bee5cddf213e83'],
  'SDL-1.2.15.tar.gz': [SDL + 'release/SDL-1.2.15.tar.gz', 'd6d316a793e5e348155f0dd93b979798933fb98aa1edebcc108829d6474aad00'],
  'SDL_mixer-1.2.12.tar.gz': [SDL + 'projects/SDL_mixer/release/SDL_mixer-1.2.12.tar.gz', '1644308279a975799049e4826af2cfc787cad2abb11aa14562e402521f86992a'],
  'nethack-343-src.tgz': ['https://www.nethack.org/download/3.4.3/nethack-343-src.tgz', 'bb39c3d2a9ee2df4a0c8fdde708fbc63740853a7608d2f4c560b488124866fe4'],
  'liquidwar-5.6.2.tar.gz': ['https://download.savannah.gnu.org/releases/liquidwar/liquidwar-5.6.2.tar.gz', '3378224741920b4b2945622072bdba7ec596784dfb4e4fa667cfe6866009e8d1'],
  'allegro-4.1.12.tar.gz': [SF + 'alleg/allegro-unstable/4.1.12/allegro-4.1.12.tar.gz', '28aae81f27285e8c2f08900ffed1f14d42feab4c805822e21154f13639b1ef11'],
  'tworld-1.3.2-CCLPs.tar.gz': [TW + 'tworld-1.3.2-CCLPs.tar.gz', 'bb867a05e18613260ffad597d8afef8210687495746857a7ad00ef0f2126e12a'],
  'xboard-4.2.7.tar.gz': ['https://ftp.gnu.org/old-gnu/xboard/xboard-4.2.7.tar.gz', '5b21f12e3e99be0c69a3fa5f3d4cb79def24b6a2195ed94efc1b6ab415fb8d3b'],
  'gnuchess-4.0.pl80.tar.gz': ['https://tim-mann.org/gnuchess/gnuchess-4.0.pl80.tar.gz', '751618942bad69194354796ff0ce67b53c88c7465ab6fff6f0a13801b3eb114d'],
};
const SVM_SOURCES = ['scummvm-0.11.1.tar.bz2', 'SDL-1.2.13.tar.gz', 'libmad-0.15.1b.tar.gz', 'libmpeg2-0.4.1.tar.gz',
  'libvorbis-1.2.0.tar.gz', 'libogg-1.1.3.tar.gz', 'flac-1.2.0.tar.gz', 'zlib-1.2.3.tar.gz'];

// id -> catalog entry. files: [archive, path in it (dir/ = everything under
// it), guest path (dir\ for a dir/), except regexp]. notices: licence texts the
// package lacks, [source archive, path in it, guest path]. hold: why it is not
// offered (skipped unless --held, which is for trying it again after an
// emulator change, not for a list to commit).
// ScummVM 0.11.1 is the one release that runs all three adventures here: Lure
// needs 0.11.0 or later, 0.12.0 calls msvcrt puts (which the guest lacks) and
// the exe of 0.13 and later is over the guest's 8 MB. Its SDL.dll (1.2.13)
// needs the DirectX video driver named; with windib it never opens a window. -f:
// in a window its picture is drawn 60 pixels to the left. Steel Sky plays
// AdLib music because its MIDI start-up ends in midiOutGetErrorText, which the
// guest lacks too. The keyboard never reaches ScummVM (buffered DirectInput), so
// a save cannot be named: the autosave runs every minute and -x resumes it (the
// first start has none and plays the intro). Lure has no autosave.
const scummvm = (id, label, emoji, target, data, saves, opt, note, period = 60) => ({ id, label, emoji, noIcon: true, exe: 'C:\\scummvm.exe',
  sources: SVM_SOURCES, partly: 'has no keyboard here, so ' + note,
  args: `-cC:\\scummvm.ini -f${opt} --savepath=C:\\games -pC:\\games\\${target} ${target}`, environment: { SDL_VIDEODRIVER: 'directx' },
  persistFiles: saves.map(s => 'c:\\games\\' + s),
  settings: [['C:\\scummvm.ini', Buffer.from('[scummvm]\r\nautosave_period=' + period + '\r\n')]],
  notices: [['SDL-1.2.13.tar.gz', 'SDL-1.2.13/COPYING', 'C:\\licences\\SDL.txt'],
    ['libvorbis-1.2.0.tar.gz', 'libvorbis-1.2.0/COPYING', 'C:\\licences\\libvorbis.txt'],
    ['libogg-1.1.3.tar.gz', 'libogg-1.1.3/COPYING', 'C:\\licences\\libogg.txt'],
    ['flac-1.2.0.tar.gz', 'flac-1.2.0/COPYING.Xiph', 'C:\\licences\\libFLAC.txt'],
    ['libmad-0.15.1b.tar.gz', 'libmad-0.15.1b/COPYRIGHT', 'C:\\licences\\libmad.txt'],
    ['zlib-1.2.3.tar.gz', 'zlib-1.2.3/README', 'C:\\licences\\zlib.txt']],
  files: [['scummvm-0.11.1-win32.zip', '', 'C:\\'], [...data, `C:\\games\\${target}\\`]] });
// LMarbles 1.0.8 writes its settings as a raw struct (src/cfg.h `Cfg`): these
// are its own defaults (src/cfg.c C_Def) with fscr = 1. Its windowed picture is
// drawn at the place the window was created, so it is shifted when the desktop
// moves the window clear of the icons.
function lmarblesConf() {
  // prf ls s_on s_vol ani trp fscr dim diff, then up down left right undo
  const v = [0, 0, 1, 6, 1, 1, 1, 1, 1, 273, 274, 276, 275, 32], b = Buffer.alloc(12 + 4 * v.length);
  b.write('Michael');
  v.forEach((n, i) => b.writeInt32LE(n, 12 + 4 * i));
  return b;
}

const GAMES = [
  scummvm('scummvm_fotaq', 'Flight of the Amazon Queen', '👑', 'queen', ['FOTAQ_Floppy.zip', 'FOTAQ_Floppy/'], ['queen.*'], ' -x-1',
    'it cannot save by name: it saves by itself every 7 minutes and resumes there', 420),   // a save during the intro (over 6 minutes) resumes in the wrong place,
  scummvm('scummvm_sky', 'Beneath a Steel Sky', '🤖', 'sky', ['BASS-Floppy-1.3.zip', ''], ['sky-vm*'], ' -eadlib -x0', 'it cannot save by name: it saves by itself every minute and resumes there'),
  scummvm('scummvm_lure', 'Lure of the Temptress', '🏰', 'lure', ['lure-1.1.zip', 'lure/'], ['lure.*'], '', 'it cannot save: each start is a new game'),
  { id: 'nethack', sources: ['nethack-343-src.tgz'], label: 'NetHack', emoji: '🗡', exe: 'C:\\NetHackW.exe', environment: { HACKDIR: 'C:\\', NETHACKOPTIONS: 'name:Player,role:Valkyrie,race:human,gender:female,align:neutral,player_selection:prompts,!splash_screen' },
    persistFiles: ['c:\\user-*', 'c:\\*.nethack-saved-game', 'c:\\record', 'c:\\logfile', 'c:\\bon*'],
    files: [['nethack-343-win.zip', '', 'C:\\']] },
  { id: 'lmarbles', sources: ['lmarbles-1.0.8.tar.gz', 'SDL-1.2.15.tar.gz', 'SDL_mixer-1.2.12.tar.gz'], label: 'LMarbles', emoji: '🧩', exe: 'C:\\lmarbles\\lmarbles.exe', loadable: ['sdl_mixer.dll'], environment: { SDL_VIDEODRIVER: 'directx', SDL_VIDEO_WINDOW_POS: '100,20' },
    persistFiles: ['c:\\lmarbles\\lmarbles.prfs', 'c:\\lmarbles\\lgames\\*'],
    settings: [['C:\\lmarbles\\lgames\\lmarbles.conf', lmarblesConf()]],
    notices: [['SDL-1.2.15.tar.gz', 'SDL-1.2.15/COPYING', 'C:\\lmarbles\\COPYING-SDL.txt']],
    files: [['lmarbles-1.0.8-win32.zip', 'lmarbles-1.0.8-win32/', 'C:\\lmarbles\\', /\.dll$/i],
      ['SDL-1.2.15-win32.zip', '', 'C:\\lmarbles\\'],
      ['SDL_mixer-1.2.12-win32.zip', 'SDL_mixer.dll', 'C:\\lmarbles\\SDL_mixer.dll'],
      ['SDL_mixer-1.2.12-win32.zip', 'README.txt', 'C:\\lmarbles\\README-SDL_mixer.txt']] },
  { id: 'liquidwar', sources: ['liquidwar-5.6.2.tar.gz', 'allegro-4.1.12.tar.gz'], label: 'Liquid War', emoji: '💧', exe: 'C:\\lwwin.exe',
    // The config.c version marker enables the mouse.h direction bindings
    // for the default human team while DirectInput keyboard is unavailable.
    settings: [['C:\\data\\lwwin.cfg', Buffer.from(
      '[MAIN]\r\nDUMMY=5003000\r\n[KEY_UP]\r\n0=124\r\n[KEY_RIGHT]\r\n0=125\r\n[KEY_DOWN]\r\n0=126\r\n[KEY_LEFT]\r\n0=127\r\n')]],
    notices: [['allegro-4.1.12.tar.gz', 'allegro-4.1.12/readme.txt', 'C:\\licences\\Allegro.txt']],
    persistFiles: ['c:\\data\\lwwin.cfg'],
    files: [['lw562w.zip', 'LW5/', 'C:\\', /lwwinsrv|lwwinmap|doc\/(ps|pdf|html)\//]] },
  { id: 'tworld', hold: 'its SDL window stays hidden (SetWindowPos SWP_SHOWWINDOW is ignored); with the DirectX driver it shows but has no keyboard', sources: ['tworld-1.3.2-CCLPs.tar.gz', 'SDL-1.2.15.tar.gz'], label: 'Tile World', emoji: '🔑', exe: 'C:\\tworld.exe',
    controls: { dpad: { ways: 4, repeat: true, pos: 'bl' }, buttons: [{ label: 'Enter', vk: [13], char: 13, tap: true, pos: 'br' }], swipes: true },
    persistFiles: ['c:\\save\\*'],
    files: [['tworld-1.3.2-win32-CCLPs.zip', '', 'C:\\']] },
  { id: 'winboard', hold: 'needs the local _ftime patch and a child process backend for GNU Chess', sources: ['xboard-4.2.7.tar.gz', 'gnuchess-4.0.pl80.tar.gz'], label: 'WinBoard', emoji: '♟', exe: 'C:\\winboard.exe', args: '-cp -fcp GNUChess -scp GNUChess',
    persistFiles: ['c:\\winboard.ini'],
    files: [['winboard-4_2_7.exe', 'Program_Executable_Files/winboard.exe', 'C:\\winboard.exe'],
      ['winboard-4_2_7.exe', 'Help_Files/', 'C:\\', /zippy/],
      ['winboard-4_2_7.exe', 'GNU_Chess_Files/', 'C:\\', /cyg|GNUChes5|gnuches5|gnuchesr|book\.dat/]] },
];

const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const walk = d => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)
  .flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
async function archive(name, [url, want]) {
  const f = path.join(DL, name);
  if (!fs.existsSync(f)) {
    console.log('fetch ' + url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`GET ${url}: ${res.status}`);
    const b = Buffer.from(await res.arrayBuffer());
    if (sha(b) !== want) throw new Error(`${url}: sha256 ${sha(b)}, expected ${want}`);
    fs.writeFileSync(f, b);
  } else if (sha(fs.readFileSync(f)) !== want) throw new Error(`${f}: sha256 differs from the pinned one`);
  return f;
}
// Each archive in its own new directory.
async function unpack(name) {
  const f = await archive(name, ARCHIVES[name]), d = path.join(X, name);
  if (fs.existsSync(d)) return d;
  const t = d + '.tmp';
  fs.rmSync(t, { recursive: true, force: true }); fs.mkdirSync(t, { recursive: true });
  if (/\.exe$/.test(name)) {   // Info-ZIP self-extractor around an InstallShield cabinet
    const z = path.join(X, name + '.sfx');
    fs.rmSync(z, { recursive: true, force: true }); fs.mkdirSync(z);
    execFileSync('unzip', ['-q', f, '-d', z]);
    execFileSync('unshield', ['-O', '-d', t, 'x', path.join(z, 'data1.cab')], { stdio: 'ignore' });
  } else execFileSync('unzip', ['-q', f, '-d', t]);
  fs.renameSync(t, d);
  return d;
}

async function build(held) {
  for (const d of [DL, X]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(SITE, { recursive: true, force: true });
  const staged = new Map();   // site path -> {n, h, k}
  function stage(u, buf) {
    const old = staged.get(u), h = sha(buf);
    if (old) { if (old.sha !== h) throw new Error('two different files for ' + u); return old; }
    const dst = path.join(SITE, u);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const r = { n: buf.length, sha: h };
    if (buf.length > PART && !u.startsWith('src/')) {
      r.k = Math.ceil(buf.length / PART);
      for (let j = 0; j < r.k; j++) fs.writeFileSync(dst + '.part' + String(j).padStart(3, '0'), buf.subarray(j * PART, (j + 1) * PART));
    } else fs.writeFileSync(dst, buf);
    staged.set(u, r);
    return r;
  }
  const apps = [], games = GAMES.filter(g => held || !g.hold);
  for (const g of games) {
    const files = [], seen = new Set();
    // A settings file of ours: [guest path, bytes].
    for (const [p, buf] of g.settings || []) {
      const u = 'settings/' + g.id + '/' + p.split('\\').pop(), r = stage(u, buf);
      files.push({ u, p, n: r.n, h: r.sha });
    }
    for (const [name, inner, p] of g.notices || []) {
      const buf = execFileSync('tar', ['-xOf', await archive(name, SOURCES[name]), inner]);
      const u = 'licences/' + inner, r = stage(u, buf);
      files.push({ u, p, n: r.n, h: r.sha });
    }
    for (const [name, inner, guest, except] of g.files) {
      const root = await unpack(name), dirname = name.replace(/\.(zip|exe)$/, '');
      const list = inner === '' || inner.endsWith('/') ? walk(path.join(root, inner)) : [path.join(root, inner)];
      for (const f of list) {
        const rel = path.relative(root, f).split(path.sep).join('/');
        if (except && except.test(rel)) continue;
        const p = guest.endsWith('\\') ? guest + path.relative(path.join(root, inner), f).split(path.sep).join('\\') : guest;
        if (seen.has(p.toLowerCase())) throw new Error(g.id + ': ' + p + ' twice');
        seen.add(p.toLowerCase());
        const buf = fs.readFileSync(f), r = stage(dirname + '/' + rel, buf);
        const e = { u: dirname + '/' + rel, p, n: r.n };
        if (r.k) e.k = r.k;
        if (!/\.html?$/i.test(p)) e.h = r.sha;   // as gen-catalog.js: the host may splice tags into .html
        files.push(e);
      }
    }
    if (!files.some(f => f.p === g.exe)) throw new Error(g.id + ': no ' + g.exe);
    apps.push({ id: g.id, label: g.label, emoji: g.emoji, ...(g.noIcon ? {} : { iconFrom: 'exe' }), exe: g.exe, files,
      ...(g.partly ? { partly: g.partly } : {}),
      ...(g.args ? { args: g.args } : {}), ...(g.environment ? { environment: g.environment } : {}),
      ...(g.loadable ? { loadable: g.loadable } : {}),
      ...(g.controls ? { controls: g.controls } : {}), ...(g.mouse ? { mouse: g.mouse } : {}),
      ...(g.persistFiles ? { persistFiles: g.persistFiles } : {}),
      bytes: files.reduce((s, f) => s + f.n, 0), v: sha(JSON.stringify(files)).slice(0, 12) });
  }
  const used = [...new Set(games.flatMap(g => g.sources))];
  for (const s of used) stage('src/' + s, fs.readFileSync(await archive(s, SOURCES[s])));
  stage('source.html', Buffer.from(sourcePage(games)));
  return { apps, staged };
}
// The page the app's Source button opens: where the programs come from and the
// source archives beside them.
function sourcePage(games) {
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const li = (name, [url, h], local) => `<li>${local ? `<a href="src/${name}">${name}</a>` : name}, from <a href="${esc(url)}">${esc(url)}</a><br><small>sha256 ${h}</small></li>`;
  return `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Berrry Wine: store games, licences and source code</title>
<style>body{max-width:46em;margin:2em auto;padding:0 1em;font:16px/1.5 sans-serif}small{word-break:break-all}</style>
<h1>Store games: licences and source code</h1>
<p>These programs are free and are the work of their authors. They are copied unchanged from the release archives
below, with a settings file of ours beside them; the licence texts and readme files are installed with each program. The source code of every GPL or LGPL
part is here as well.</p>
${games.map(g => `<h2 id="${g.id}">${esc(g.label)}</h2>
<p>${esc(Licenses.of(g.id).credit || '')}</p>
<p>Program and data:</p><ul>${[...new Set(g.files.map(f => f[0]))].map(n => li(n, ARCHIVES[n])).join('\n')}</ul>
<p>Source code:</p><ul>${g.sources.map(n => li(n, SOURCES[n], true)).join('\n')}</ul>`).join('\n')}
</html>
`;
}
function text(apps, base) {
  return `// GENERATED by tools/wine/gen-extras.js from the projects' own release
// archives. Do not edit; rerun the generator. The store games
// (docs/berrry-wine.md, "Store games"): the same entry format as
// lib/_wine_catalog.js, served from \`base\`; while it is empty the programs
// are not offered (lib/_wine_apps.js). \`v\` changes with a program's files.
module.exports = {
 "base": ${JSON.stringify(base)},
 "apps": [
${apps.map(a => '  ' + JSON.stringify(a)).join(',\n')}
 ]
};
`;
}
// Every staged file, asked of the host it is meant to be served from.
async function verify(base) {
  let bad = 0, n = 0;
  for (const f of walk(SITE)) {
    const u = path.relative(SITE, f).split(path.sep).join('/'), want = fs.readFileSync(f);
    const res = await fetch(base + u.split('/').map(encodeURIComponent).join('/'));
    const got = res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    n++;
    if (got && (/\.html?$/i.test(u) || sha(got) === sha(want))) continue;
    bad++; console.log(`BAD ${u}: ${got ? 'other bytes (' + got.length + ', want ' + want.length + ')' : 'HTTP ' + res.status}`);
  }
  console.log(`${base}: ${n - bad} of ${n} files right`);
  if (bad) process.exit(1);
}

(async () => {
  const args = process.argv.slice(2), i = args.indexOf('--base');
  let base = '';
  if (fs.existsSync(OUT)) base = (/"base": ("[^"]*")/.exec(fs.readFileSync(OUT, 'utf8')) || [, '""'])[1], base = JSON.parse(base);
  const { apps, staged } = await build(args.includes('--held'));
  if (i >= 0) {
    base = args[i + 1] || '';
    if (base && !/^https:\/\/.*\/$/.test(base)) throw new Error('--base wants an https URL ending in /');
    if (base) await verify(base);
  }
  const s = text(apps, base);
  for (const a of apps) console.log(`${a.id}: ${a.files.length} files, ${a.bytes} bytes`);
  let all = 0; for (const r of staged.values()) all += r.n;
  console.log(`${path.relative(ROOT, SITE)}: ${staged.size} files, ${all} bytes; base ${base || '(not set: not offered)'}`);
  if (args.includes('--check')) {
    const same = fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === s;
    console.log(same ? 'up to date' : OUT + ' is out of date');
    process.exit(same ? 0 : 1);
  }
  fs.writeFileSync(OUT, s);
})().catch(e => { console.error(e.message); process.exit(1); });
