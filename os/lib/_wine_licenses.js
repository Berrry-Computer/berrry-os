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
//                         files), or exclude commercial products / allow
//                         personal use only
//           freeware      free of charge; `redistributable: true` only with a
//                         written grant to redistribute
//           open-source   an OSI licence
//           public-domain
//           unknown       no licence statement found (conservative: out)
// cat:      the review's class (2026-12-14): a freeware with a redistribution
//           grant, b open source, c shareware/freeware allowing copies of the
//           unmodified package (with conditions), d commercial or restricted,
//           e Microsoft, f unknown
// store:    keep | archive (keep only as the author's unmodified archive in a
//           free app) | ask (needs the author's written OK) | exclude
// by:       the rights holder, as the program or its readme names it
// src:      where the terms were read (berrry-wine repo paths, or a URL)
// contact:  who to ask, where one was found
var L = {
  // Microsoft Windows 98 / NT accessories.
  notepad: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft', src: 'binaries/notepad.exe version info' },
  calc: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft', src: 'binaries/calc.exe version info' },
  mspaint98: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft', src: 'binaries/mspaint.exe version info' },
  wordpad: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  regedit: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  taskman: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  sndrec32_98: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  // Microsoft Entertainment Packs and Windows games.
  freecell: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  sol: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  cruel: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  golf: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  pegged: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  snake: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack: Rattler Race)' },
  wep16_rodent: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  wep16_jezzball: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  taipei: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  tictac: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Entertainment Pack)' },
  reversi: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  winmine_wep: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft' },
  // The 118,784-byte ski32.exe is Chris Pirih's own 1.04 rebuild from
  // ski.ihoc.net (same size as his download). He wrote SkiFree and licensed
  // it to Microsoft for the Entertainment Pack; his page offers the exe with
  // no licence or redistribution terms.
  ski32: { license: 'microsoft', cat: 'e', store: 'ask', by: 'Chris Pirih (licensed to Microsoft, Entertainment Pack 3)', src: 'https://ski.ihoc.net/: history and download, no terms', contact: 'Chris Pirih, contact link on https://ski.ihoc.net/' },
  pinball: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Cinematronics / Microsoft', src: 'binaries/pinball/pinball.exe version info' },
  spider: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Plus! 98)', src: 'binaries/plus98/SPIDER.EXE version info' },
  marbles: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Plus! 98)' },
  // The site's screen-saver module plays the Microsoft Plus! screen savers
  // (binaries/screensavers: Plus! themes, Organic Art scenes). Not a Windows
  // program in this catalog (no files), but Microsoft content all the same.
  screensavers: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Microsoft (Plus!; Organic Art by Computer Artworks)', note: 'not a Windows program (the site\'s screen-saver module)' },
  // Commercial demos, shareware and proprietary freeware.
  winamp: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Nullsoft (now Llama Group)', src: 'binaries/whatsnew.txt: "Winamp is now freeware!" (2.50), no redistribution grant; the vis plug-ins are Winamp 5.666 / MilkDrop' },
  starcraft_shareware: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Blizzard (demo)', src: 'starcraft-demo-official/installed/license.txt: no redistribution "without the express written consent" of Blizzard' },
  diablo_shareware: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Blizzard (shareware)', src: 'diablo-shareware/installed/readme.txt: copyright only' },
  heroes2_demo: { license: 'commercial', cat: 'c', store: 'exclude', by: 'New World Computing / 3DO (demo; rights now Ubisoft)', src: 'heroes-2-demo/files/license.txt: "Feel free to give copies of this demonstration version ... to your friends, as long as you don\'t sell it."' },
  rct: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Chris Sawyer / Hasbro Interactive (demo)', src: 'shareware/rct/English/license.txt: "not intended for duplication, mass distribution or as a magazine covermount without the prior written permission of Hasbro Interactive"' },
  quake2_demo: { license: 'commercial', cat: 'c', store: 'exclude', by: 'id Software (demo; rights now ZeniMax / Microsoft)', src: 'Jason2Brownlee/Quake2OfficialArchive; the demo licence was not read (not in the staged files), id\'s demo terms of the time allowed free non-commercial copies only, as Quake III' },
  quake3_demo: { license: 'commercial', cat: 'c', store: 'exclude', by: 'id Software (demo; rights now ZeniMax / Microsoft)', src: 'extras/help/q3a eula.htm: copies "free of charge for non-commercial purposes", EULA must accompany each copy, no commercial exploitation' },
  halflife_uplink: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Valve / Sierra (demo)', src: 'installed/readme.txt: copyright only' },
  nfs2se_glide_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Electronic Arts (demo)', src: 'no terms in the staged files (the NFS III demo licence forbids distribution to third parties)' },
  nfs3_glide_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Electronic Arts (demo)', src: 'Setup/english/license.txt: "You may not distribute copies of the Software to third parties."' },
  simcity2000_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Maxis (demo; rights now Electronic Arts)', src: 'no terms in the staged files' },
  heroes3_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'New World Computing / 3DO (demo; rights now Ubisoft)', src: 'terms not reviewed (added with site v779, 2026-12-18)' },
  caesar3_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Impressions Games / Sierra (demo)', src: 'terms not reviewed (added with site v779, 2026-12-18)' },
  red_alert_95_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Westwood Studios (demo; rights now Electronic Arts)', src: 'terms not reviewed (added with site v779, 2026-12-18)' },
  gta2_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'DMA Design / Rockstar Games (demo)', src: 'terms not reviewed (added with site v779, 2026-12-18)' },
  elasto_mania_sw: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Balazs Rozsa (shareware)', src: 'terms not reviewed (added with site v779, 2026-12-18)' },
  aoe1: { license: 'microsoft', cat: 'e', store: 'exclude', by: 'Ensemble Studios / Microsoft (trial)', src: 'terms not reviewed (added with site v779, 2026-12-18)' },
  moorhuhn: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Phenomedia / Art Department', src: 'candidates/moorhuhn/.candidate-source.json: 1.0 retail (archive.org moorhuhn_1__2_with_addins)' },
  hexen2_demo: { license: 'commercial', cat: 'd', store: 'exclude', by: 'Raven Software / Activision (demo)', src: 'HEXEN II SUBLICENSE.doc: may not "distribute or otherwise transfer this Program ... without the express prior written consent of Activision"' },
  // Funpack Software shareware (1999-2000): the four exes time out ("Your
  // license has expired. Please read the release notes for registration
  // information.") and were sold through BMT Micro for $35. funpack.net:
  // "you can download and distribute the installation program for free";
  // the site serves loose trial files, not that installer.
  funtris: { license: 'commercial', cat: 'c', store: 'exclude', by: 'Funpack Software', src: 'Funtris.exe strings; web.archive.org/web/2001/http://www.funpack.net/download.html' },
  peaks: { license: 'commercial', cat: 'c', store: 'exclude', by: 'Funpack Software', src: 'Peaks.exe strings; funpack.net download page (2001)' },
  pyramid: { license: 'commercial', cat: 'c', store: 'exclude', by: 'Funpack Software', src: 'Pyramid.exe strings; funpack.net download page (2001)' },
  fourstones: { license: 'commercial', cat: 'c', store: 'exclude', by: 'Funpack Software', src: 'FourStones.exe strings (online registration via www.funpack.net); funpack.net download page (2001)' },
  // Freeware, but only as the author's unmodified archive, not in commercial
  // products, or for personal use only.
  dxball: { license: 'restricted', cat: 'c', store: 'ask', by: 'Michael P. Welch', src: 'packages/freeware/dxball/readme.txt: "Only the unmodified \\"zipped\\" file may be distributed"; prohibited from "distributing/including the package in commercial products"', contact: 'Michael P. Welch (readme address mwelch1@stny.lrun.com is dead); via Longbow Games, longbowgames.com' },
  blobby_volley: { license: 'restricted', cat: 'c', store: 'archive', by: 'Daniel Skoraszewsky, Silvio Mummert', src: 'packages/freeware/blobby-volley/Instructions.txt: "Blobby Volley is freeware ... The archive \\"blobby.zip\\" is only allowed to be copied in unmodified state."', contact: 'Blobby Volley 2 project (blobby.sourceforge.net), which the original authors started' },
  qblackjack: { license: 'restricted', cat: 'd', store: 'ask', by: 'Wesley Steiner', src: 'QuickBlackjack.exe about box: "offered to you for personal use only"; wesleysteiner.com/quickgames/blackjack.html: "free game"', contact: 'mail@wesleysteiner.com' },
  // Freeware without a redistribution grant.
  bricks: { license: 'freeware', cat: 'f', store: 'ask', by: 'Andreas Rottler, Nolan Pflug', src: 'bricks.exe: "This game is free, but donations are welcome."; bricks-game.de: "kostenloses Logikspiel"; no copying terms', contact: 'webmaster@bricks-game.de (Andreas Rottler)' },
  cwordzap: { license: 'freeware', cat: 'a', store: 'ask', by: 'Michael Crick, MICA', src: 'wordzap.com/cwordzap.xml (PAD, 2005): Freeware, "May be played without charge but not modified."; classic.asp: given away to recruit players; no explicit redistribution grant', contact: 'mica@crick.com (Michael Crick)' },
  // Freeware with a redistribution grant: the store catalog.
  empipe: { license: 'freeware', cat: 'a', store: 'keep', redistributable: true, by: 'Yutaka Emura, EmSoft (now Emurasoft)', src: 'binaries/wep32-community/EmPipe/EMPIPEE.TXT: "You can freely distribute EmPipe." (freeware since 1.20, 1995)' },
  // The store games (lib/_wine_extras.js): the terms were read in the files
  // served. `credit` is shown before the download, `source` is the project's
  // page (the app prefers source.html next to the files). The three adventures
  // run on ScummVM 0.11.1 (GPL 2 or later, COPYING.txt; libmad and libmpeg2
  // linked in are GPL, SDL.dll is LGPL).
  scummvm_fotaq: { license: 'freeware', cat: 'a', store: 'keep', redistributable: true, by: 'John Passfield and Steven Stamatiadis (Interactive Binary Illusions)', src: 'readme.txt in FOTAQ_Floppy.zip, https://www.scummvm.org/games/: "You may distribute this game for free on any medium, provided this Readme and all associated copyright notices and disclaimers are left intact." and "You may not charge a fee for the game itself."',
    credit: 'Freeware, (C) John Passfield and Steven Stamatiadis. Runs on ScummVM 0.11.1, free software under the GNU GPL 2.', source: 'https://www.scummvm.org/games/' },
  scummvm_sky: { license: 'freeware', cat: 'a', store: 'keep', redistributable: true, by: 'Revolution Software Ltd.', src: 'readme.txt in BASS-Floppy-1.3.zip, https://www.scummvm.org/games/: "You may distribute this game for free on any medium, provided this Readme and all associated copyright notices and disclaimers are left intact." and no fee for the game itself',
    credit: 'Freeware, (C) Revolution Software Ltd. Runs on ScummVM 0.11.1, free software under the GNU GPL 2.', source: 'https://www.scummvm.org/games/' },
  scummvm_lure: { license: 'freeware', cat: 'a', store: 'keep', redistributable: true, by: 'Revolution Software Ltd.', src: 'LICENSE.txt in lure-1.1.zip, https://www.scummvm.org/games/: "You may distribute this game for free on any medium, provided this license and all associated copyright notices and disclaimers are left intact." and no fee for the game itself',
    credit: 'Freeware, (C) Revolution Software Ltd. Runs on ScummVM 0.11.1, free software under the GNU GPL 2.', source: 'https://www.scummvm.org/games/' },
  lmarbles: { license: 'open-source', cat: 'b', store: 'keep', redistributable: true, by: 'Michael Speck', src: 'COPYING.txt (GNU GPL 2) in lmarbles-1.0.8-win32.zip and the "either version 2 of the License, or (at your option) any later version" headers of lmarbles-1.0.8.tar.gz; SDL 1.2.15 LGPL 2.1, SDL_mixer 1.2.12 zlib licence, both from libsdl.org',
    credit: '(C) Michael Speck, free software under the GNU GPL 2. Uses SDL (GNU LGPL) and SDL_mixer (zlib licence).', source: 'https://lgames.sourceforge.io/LMarbles/' },
  tworld: { license: 'open-source', cat: 'b', store: 'keep', redistributable: true, by: 'Brian Raiter and the CCLP contributors',
    src: 'COPYING.txt in tworld-1.3.2-win32-CCLPs.zip and the GPL headers in its source; the three CCLP notices permit redistribution with their contents intact. SDL 1.2.15 is LGPL 2.1.',
    credit: 'Tile World by Brian Raiter (GNU GPL), with the community CCLP1, CCLP2 and CCLP3 level sets and SDL (GNU LGPL).', source: 'https://www.muppetlabs.com/~breadbox/software/tworld/' },
  nethack: { license: 'open-source', cat: 'b', store: 'keep', redistributable: true, by: 'Stichting Mathematisch Centrum and M. Stephenson', src: 'NetHack General Public License, LICENSE in nethack-343-win.zip. Section 3(a) allows executable distribution accompanied by the complete machine-readable source.',
    credit: '(C) Stichting Mathematisch Centrum and M. Stephenson. NetHack General Public License. Matching 3.4.3 source is offered with the Windows release.', source: 'https://www.nethack.org/v343/downloads.html' },
  liquidwar: { license: 'open-source', cat: 'b', store: 'keep', redistributable: true, by: 'Christian Mauduit', src: 'license.txt in lw562w.zip and the GPL 2 or later headers in liquidwar-5.6.2.tar.gz. Linked Allegro 4.1.12 uses the giftware licence in its readme.txt.',
    credit: '(C) Christian Mauduit. Free software under the GNU GPL 2 or later. Uses Allegro 4.1.12 by Shawn Hargreaves and contributors.', source: 'https://download.savannah.gnu.org/releases/liquidwar/' },
};

var FREE = { freeware: 1, 'open-source': 1, 'public-domain': 1 };

function of(id) { return L[id] || { license: 'unknown' }; }
// Offered by a store build: free licence and a redistribution grant.
function storeOk(id) {
  var l = L[id];
  return !!(l && FREE[l.license] && l.redistributable === true);
}

module.exports = { table: L, of: of, storeOk: storeOk };
