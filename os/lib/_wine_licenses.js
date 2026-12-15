// What each berrry.wine catalog program is, licence-wise, and whether a
// store build may offer it (docs/berrry-wine.md, "Store catalog"). Kept by
// hand next to the generated lib/_wine_catalog.js, keyed by catalog id:
// lib/_wine_apps.js puts `license` on each entry and, in store mode, keeps
// only the ones `storeOk` passes. An id missing here is `unknown` and never
// offered in store mode, so a regenerated catalog cannot add a program to a
// store build by itself; `node tools/wine/test-catalog-licenses.js` lists
// such ids.
//
// license:  microsoft     a Microsoft (or Microsoft-published) program
//           commercial    a commercial demo, shareware or proprietary freeware
//           restricted    freeware whose terms allow copying only as the
//                         author's unmodified archive (the site serves loose
//                         files) or exclude commercial products
//           freeware      free, with a written grant to redistribute
//           open-source   an OSI licence
//           public-domain
//           unknown       no licence statement found (conservative: out)
// by:       the rights holder, as the program or its readme names it
// src:      where the licence statement was read (berrry-wine repo paths)
var L = {
  // Microsoft Windows 98 / NT accessories.
  notepad: { license: 'microsoft', by: 'Microsoft', src: 'binaries/notepad.exe version info' },
  calc: { license: 'microsoft', by: 'Microsoft', src: 'binaries/calc.exe version info' },
  mspaint98: { license: 'microsoft', by: 'Microsoft', src: 'binaries/mspaint.exe version info' },
  wordpad: { license: 'microsoft', by: 'Microsoft' },
  regedit: { license: 'microsoft', by: 'Microsoft' },
  taskman: { license: 'microsoft', by: 'Microsoft' },
  sndrec32_98: { license: 'microsoft', by: 'Microsoft' },
  // Microsoft Entertainment Packs and Windows games.
  freecell: { license: 'microsoft', by: 'Microsoft' },
  sol: { license: 'microsoft', by: 'Microsoft' },
  cruel: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  golf: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  pegged: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  snake: { license: 'microsoft', by: 'Microsoft (Entertainment Pack: Rattler Race)' },
  wep16_rodent: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  wep16_jezzball: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  taipei: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  tictac: { license: 'microsoft', by: 'Microsoft (Entertainment Pack)' },
  reversi: { license: 'microsoft', by: 'Microsoft' },
  winmine_wep: { license: 'microsoft', by: 'Microsoft' },
  ski32: { license: 'microsoft', by: 'Microsoft (Entertainment Pack 3; SkiFree by Chris Pirih)' },
  pinball: { license: 'microsoft', by: 'Cinematronics / Microsoft', src: 'binaries/pinball/pinball.exe version info' },
  spider: { license: 'microsoft', by: 'Microsoft (Plus! 98)', src: 'binaries/plus98/SPIDER.EXE version info' },
  marbles: { license: 'microsoft', by: 'Microsoft (Plus! 98)' },
  // Commercial demos, shareware and proprietary freeware.
  winamp: { license: 'commercial', by: 'Nullsoft', src: 'binaries/winamp.exe version info' },
  starcraft_shareware: { license: 'commercial', by: 'Blizzard (demo)' },
  diablo_shareware: { license: 'commercial', by: 'Blizzard (shareware)' },
  heroes2_demo: { license: 'commercial', by: 'New World Computing / 3DO (demo)' },
  rct: { license: 'commercial', by: 'Chris Sawyer / Hasbro Interactive (demo)' },
  quake2_demo: { license: 'commercial', by: 'id Software (demo)' },
  quake3_demo: { license: 'commercial', by: 'id Software (demo)' },
  halflife_uplink: { license: 'commercial', by: 'Valve (demo)' },
  nfs2se_glide_demo: { license: 'commercial', by: 'Electronic Arts (demo)' },
  nfs3_glide_demo: { license: 'commercial', by: 'Electronic Arts (demo)' },
  simcity2000_demo: { license: 'commercial', by: 'Maxis (demo)' },
  moorhuhn: { license: 'commercial', by: 'Phenomedia / Art Department' },
  hexen2_demo: { license: 'commercial', by: 'Raven Software / id Software (demo)' },
  // Freeware, but only as the author's unmodified archive.
  dxball: { license: 'restricted', by: 'Michael P. Welch', src: 'packages/freeware/dxball/readme.txt: only the unmodified zipped file; not in commercial products without permission' },
  blobby_volley: { license: 'restricted', by: 'Daniel Skoraszewsky, Silvio Mummert', src: 'packages/freeware/blobby-volley/Instructions.txt: only the unmodified blobby.zip' },
  // Freeware with a redistribution grant: the store catalog.
  empipe: { license: 'freeware', redistributable: true, by: 'Yutaka Emura, EmSoft', src: 'binaries/wep32-community/EmPipe/EMPIPEE.TXT: "You can freely distribute EmPipe." (freeware since 1.20, 1995)' },
  // No licence statement found.
  screensavers: { license: 'unknown', note: 'not a Windows program (the site\'s screen-saver module)' },
  bricks: { license: 'unknown', by: 'Andreas Rottler, Nolan Pflug', src: 'bricks.exe: "(c) 2004", no terms' },
  funtris: { license: 'unknown', src: 'wep32-community/Funpack: no author or terms' },
  peaks: { license: 'unknown', src: 'wep32-community/Funpack: no author or terms' },
  pyramid: { license: 'unknown', src: 'wep32-community/Funpack: no author or terms' },
  fourstones: { license: 'unknown', src: 'wep32-community/Funpack: no author or terms' },
  cwordzap: { license: 'unknown', by: 'MICA', src: 'CWordZap.exe: "Copyright 1997-2004", no terms' },
  qblackjack: { license: 'unknown', by: 'Wesley Steiner', src: 'QuickBlackjack.exe: copyright and a donate link, no redistribution terms' },
};

var FREE = { freeware: 1, 'open-source': 1, 'public-domain': 1 };

function of(id) { return L[id] || { license: 'unknown' }; }
// Offered by a store build: free licence and a redistribution grant.
function storeOk(id) {
  var l = L[id];
  return !!(l && FREE[l.license] && l.redistributable === true);
}

module.exports = { table: L, of: of, storeOk: storeOk };
