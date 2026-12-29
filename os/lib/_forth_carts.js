// _forth_carts.js -- built-in cartridges for app.forthstation (BerrrForth source).
// live in vibe/data/forth/carts/<name>.4th; these are always there.
'use strict';

// A 16x16 picture (16 strings of 16 hex pixels) as four `tile:` blocks:
// t = top left, t+1 top right, t+2 bottom left, t+3 bottom right (spr16).
function tiles16(t, art) {
  var out = [];
  for (var q = 0; q < 4; q++) {
    var rows = [];
    for (var r = 0; r < 8; r++) rows.push(art[(q >> 1) * 8 + r].substr((q & 1) * 8, 8));
    out.push('tile: ' + (t + q) + '\n' + rows.join('\n'));
  }
  return out.join('\n');
}

var HELLO = [
  '\\ HELLO -- stars and a bouncing label. Hold A.',
  'variable bx  variable by  variable dx  variable dy',
  'create stars 64 allot      \\ 32 stars, x y pairs',
  ': star ( n -- addr ) 2* stars + ;',
  ': init',
  '  100 bx !  60 by !  1 dx !  1 dy !',
  '  32 0 do 256 rnd i star !  224 rnd i star 1+ ! loop ;',
  ': move-stars',
  '  32 0 do',
  '    i star 1+ @  i 4 mod 1+ +',
  '    dup 223 > if drop 0  256 rnd i star ! then',
  '    i star 1+ !',
  '    i star @  i star 1+ @  i 2 mod 6 + pset',
  '  loop ;',
  ': bounce',
  '  bx @ dx @ + dup bx !  dup 0 < swap 200 > or if dx @ negate dx ! 3 sfx then',
  '  by @ dy @ + dup by !  dup 0 < swap 213 > or if dy @ negate dy ! 3 sfx then ;',
  ': update',
  '  0 cls  move-stars  bounce',
  '  bx @ by @ 56 11  frame 8 / 6 mod 8 +  rect',
  '  s" FORTHSTATION" bx @ 4 + by @ 3 + 0 text',
  '  s" FRAME" 4 4 6 text  frame 28 4 7 num',
  '  k-a btn if s" A HELD" 4 214 10 text then',
  '  k-a btnp if 0 sfx then ;',
].join('\n');

var SNAKE = [
  '\\ SNAKE -- d-pad steers, A restarts',
  'create sx 200 allot  create sy 200 allot',
  'variable len  variable dir  variable fx  variable fy',
  'variable dead  variable tick  variable pts',
  ': cell ( x y c -- ) >r 16 * 16 + swap 16 * swap 15 15 r> rect ;',
  ': food 16 rnd fx ! 13 rnd fy ! ;',
  ': init 4 len !  3 dir !  0 dead !  0 pts !  0 score!',
  '  4 0 do 8 i - sx i + !  6 sy i + ! loop food ;',
  '\\ dir: 0 up 1 down 2 left 3 right',
  ': steer',
  '  k-up btn    dir @ 1 <> and if 0 dir ! then',
  '  k-down btn  dir @ 0 <> and if 1 dir ! then',
  '  k-left btn  dir @ 3 <> and if 2 dir ! then',
  '  k-right btn dir @ 2 <> and if 3 dir ! then ;',
  ': ddx dir @ 3 = if 1 else dir @ 2 = if -1 else 0 then then ;',
  ': ddy dir @ 1 = if 1 else dir @ 0 = if -1 else 0 then then ;',
  ': hit? ( x y -- f )',
  '  0 len @ 0 do 2 pick sx i + @ =  2 pick sy i + @ = and or loop nip nip ;',
  ': advance',
  '  sx @ ddx + 16 + 16 mod  sy @ ddy + 13 + 13 mod',
  '  2dup hit? if 2drop -1 dead ! 2 sfx exit then',
  '  len @ 1- 0 swap do  sx i + @ sx i + 1+ !  sy i + @ sy i + 1+ !  -1 +loop',
  '  sy ! sx !',
  '  sx @ fx @ =  sy @ fy @ = and if',
  '    len @ 1+ 190 min len !  pts @ 10 + dup pts ! score!  food 0 sfx',
  '  then ;',
  ': draw',
  '  1 cls  0 0 256 16 0 rect',
  '  s" SNAKE" 4 5 7 text  pts @ 40 5 10 num',
  '  fx @ fy @ 8 cell',
  '  len @ 0 do sx i + @  sy i + @  i 0= if 11 else 3 then cell loop',
  '  dead @ if s" GAME OVER - PRESS A" 100 5 8 text then ;',
  ': update',
  '  dead @ if k-a btnp if init then draw exit then',
  '  steer  tick @ 1+ dup tick !  8 mod 0= if advance then  draw ;',
].join('\n');

var HERO = [
  '......8888......',
  '.....888888.....',
  '.....ffff1f.....',
  '.....ffffff.....',
  '......ffff......',
  '....cccccccc....',
  '...cccccccccc...',
  '..ff.cccccc.ff..',
  '..ff.cccccc.ff..',
  '.....cccccc.....',
  '.....111111.....',
  '.....11..11.....',
  '.....11..11.....',
  '.....11..11.....',
  '....444..444....',
  '....444..444....',
];

var TILES = [
  '\\ TILES -- tile: art, two scrolling maps, a 16x16 hero.',
  '\\ Left/right walk, A jumps.',
  'tile: 1',
  '44444449', '44444449', '44444449', '99999999',
  '44494444', '44494444', '44494444', '99999999',
  'tile: 2',
  '3b3b3b3b', 'bbbbbbbb', '44444444', '44944444',
  '44444494', '44444444', '49444444', '44444444',
  'tile: 3',
  '........', '..777...', '.77777..', '7777777.',
  '77777777', '67777776', '.666666.', '........',
  tiles16(16, HERO),
  'variable hx  variable hy  variable vy  variable cam',
  'variable face  variable onground',
  ': ground? ( x y -- f ) 8 / swap 8 / swap 0 -rot tile@ 0<> ;',
  ': plat ( tx ty n -- ) 0 do 2 0 3 pick i + 3 pick tile! loop 2drop ;',
  ': build',
  '  0 bg-clear  1 bg-clear',
  '  64 0 do  2 0 i 24 tile!  28 25 do 1 0 j i tile! loop  loop',
  '  10 19 6 plat  22 15 5 plat  34 19 8 plat  48 14 6 plat',
  '  3 1 5 4 tile!  3 1 20 6 tile!  3 1 37 3 tile!  3 1 52 5 tile! ;',
  ': init build  40 hx !  100 hy !  0 vy ! ;',
  ': feet? hx @ 4 + hy @ 16 + ground?  hx @ 11 + hy @ 16 + ground? or ;',
  ': physics',
  '  vy @ 1+ 6 min vy !  hy @ vy @ + hy !  0 onground !',
  '  vy @ 0 >= if feet? if',
  '    hy @ 16 + 8 / 8 * 16 - hy !  0 vy !  -1 onground !',
  '  then then',
  '  hy @ 230 > if 100 hy !  40 hx ! 2 sfx then ;',
  ': update',
  '  k-left btn  if hx @ 2 - 0 max hx !  1 face ! then',
  '  k-right btn if hx @ 2 + 496 min hx !  0 face ! then',
  '  onground @ k-a btnp and if -8 vy ! 1 sfx then',
  '  physics',
  '  hx @ 120 - 0 max 256 min cam !',
  '  0 cam @ 0 bg-scroll  1 cam @ 2/ 0 bg-scroll',
  '  12 cls',
  '  16 hx @ cam @ - hy @ face @ spr16',
  '  s" TILES DEMO  A=JUMP" 4 4 7 text  hx @ 8 / 230 4 7 num ;',
].join('\n');

var TONES = [
  '\\ TONES -- a tiny keyboard: each button plays a note.',
  '\\ tone ( ch freq vol -- ), sfx ( id -- ) 0 coin 1 jump 2 hit 3 blip',
  '\\ 4 laser 5 power-up 6 explosion 7 select',
  'create notes 262 , 294 , 330 , 349 , 392 , 440 , 494 , 523 ,',
  '  587 , 659 , 698 , 784 ,',
  'variable last',
  ': key-box ( k -- ) >r  r@ 6 mod 40 * 12 +  r@ 6 / 60 * 80 +  32 48',
  '  r> btn if 10 else 5 then rect ;',
  ': update',
  '  1 cls  s" TONES - PRESS ANY BUTTON" 72 30 7 text',
  '  12 0 do i key-box',
  '    i btnp if i 3 mod  notes i + @  12 tone  i last ! then',
  '  loop',
  '  s" LAST" 100 200 6 text  last @ 124 200 7 num ;',
].join('\n');

module.exports = [
  { name: 'hello', title: 'Hello', src: HELLO },
  { name: 'snake', title: 'Snake', src: SNAKE },
  { name: 'tiles', title: 'Tiles', src: TILES },
  { name: 'tones', title: 'Tones', src: TONES },
];
