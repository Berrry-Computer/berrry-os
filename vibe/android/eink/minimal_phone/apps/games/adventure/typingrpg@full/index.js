// Transient combat state (not persisted)
var _enemy = null;       // { name, hp, maxHp, atk, art, wordList, level }
var _word = '';          // current target word
var _typed = '';         // letters typed so far
var _wordStartMs = 0;    // timestamp when word was assigned
var _lastAttackMs = 0;   // timestamp of last enemy attack
var _resultMsg = '';     // brief feedback message
var _resultMs = 0;       // timestamp to clear message
var _waveEnemies = [];   // queue of enemies remaining in wave
var _shopOptions = null; // current shop option list
var _totalChars = 0;     // chars typed this session (for WPM)
var _correctChars = 0;   // correct chars typed
var _sessionStartMs = 0; // for WPM

// Word pool by tier
var WORDS_EASY = [
  'ax','bow','cat','dog','elf','fox','gem','hit','ice','jar',
  'key','log','map','net','ore','pit','run','saw','tar','urn',
  'vex','war','yak','zip','ark','bat','cog','dew','egg','fig',
  'gust','helm','isle','jab','knot','lamp','mist','nook','opal','pyre',
  'quip','rift','sage','tomb','urge','vial','wand','xray','yore','zeal'
];
var WORDS_MED = [
  'arrow','blade','charm','dodge','ember','flame','guard','haste','ingot','jewel',
  'karma','lance','magic','nexus','order','pouch','quest','raven','staff','talon',
  'ultra','vigor','witch','xenon','yield','zappy','brace','cruel','demon','ether',
  'feint','gloom','haunt','ivory','joust','knave','lumen','mourn','noble','oaken',
  'pixel','quota','realm','shrine','tower','umbra','vault','wraith','xylem','youth',
  'arcane','battle','castle','danger','empire','fallen','goblin','herald','inferno'
];
var WORDS_HARD = [
  'ancient','banquet','carnage','destiny','element','fantasy','gargoyle','horizon',
  'immortal','journey','kingdom','labyrinth','monster','nectar','onslaught','phantom',
  'quarrel','rampart','sorcery','twilight','undying','valiant','warlord','xenolith',
  'yearning','zealotry','alchemy','bastion','crimson','dungeon','eruption','fortress',
  'garrison','hallowed','illusory','jubilee','knightly','luminous','mystical','nefarious',
  'oblique','peculiar','rampant','sanguine','tempest','unravel','vanguard','wretched',
  'xylorite','yielding','abyssal','brimstone','cataclysm','devastate','eminence'
];
var WORDS_EPIC = [
  'annihilate','blasphemy','cataclysmic','demonology','enlightened','ferociously',
  'gargantuam','hallucinate','imperialism','juggernaut','kaleidoscope','laceration',
  'macabre','nefariosity','obliterate','phantasmal','quarantine','resurrection',
  'slaughter','trepidation','unfathomable','vanquishing','wraithbane','xenophobia',
  'yesteryear','zealousness','abomination','battlefront','catastrophe','dreadnought'
];

// Enemy types
var ENEMY_TYPES = [
  {
    name: 'Slime',
    baseHp: 12, baseAtk: 2, xpReward: 5, goldReward: 3,
    tier: 0,
    art: [
      '  .oOOo.  ',
      ' (  o o ) ',
      '  \\ -- /  ',
      '   ~~~~   '
    ]
  },
  {
    name: 'Goblin',
    baseHp: 18, baseAtk: 3, xpReward: 8, goldReward: 5,
    tier: 0,
    art: [
      '  /\\^^/\\  ',
      ' ( >  < ) ',
      '  | -- |  ',
      ' /|    |\\ '
    ]
  },
  {
    name: 'Skeleton',
    baseHp: 22, baseAtk: 4, xpReward: 12, goldReward: 7,
    tier: 1,
    art: [
      '   (oOo)  ',
      '  / === \\ ',
      ' | | X | |',
      '  \\_| |_/ '
    ]
  },
  {
    name: 'Orc',
    baseHp: 30, baseAtk: 5, xpReward: 18, goldReward: 10,
    tier: 1,
    art: [
      ' .-""""-.  ',
      '/ OOOO \\ ',
      '|  ====  |',
      ' \\______/ '
    ]
  },
  {
    name: 'Witch',
    baseHp: 20, baseAtk: 7, xpReward: 22, goldReward: 14,
    tier: 2,
    art: [
      '   /\\___  ',
      '  / * * \\ ',
      ' |  ~~~  |',
      '  \\_###_/ '
    ]
  },
  {
    name: 'Dragon',
    baseHp: 50, baseAtk: 9, xpReward: 40, goldReward: 25,
    tier: 2,
    art: [
      ' /\\_/\\_/\\ ',
      '( o )( o )',
      ' \\ ~~~~~ /',
      '  \\=====/ '
    ]
  },
  {
    name: 'Lich',
    baseHp: 45, baseAtk: 11, xpReward: 55, goldReward: 35,
    tier: 3,
    art: [
      '  .-*-*-.  ',
      ' / X   X \\ ',
      '|  \\_*_/  |',
      ' \\       / '
    ]
  },
  {
    name: 'Demon Lord',
    baseHp: 80, baseAtk: 14, xpReward: 90, goldReward: 60,
    tier: 3,
    art: [
      ' /||\\^/||\\',
      '( 0 ) ( 0 )',
      ' | ~~~~~ | ',
      '  \\=====/ '
    ]
  }
];

var ATTACK_INTERVAL = 4000; // ms between enemy attacks

function getWordPool(wave) {
  var tier = Math.floor((wave - 1) / 3);
  if (tier === 0) return WORDS_EASY;
  if (tier === 1) return WORDS_EASY.concat(WORDS_MED);
  if (tier === 2) return WORDS_MED.concat(WORDS_HARD);
  return WORDS_HARD.concat(WORDS_EPIC);
}

function pickWord(wave) {
  var pool = getWordPool(wave);
  return pool[Math.floor(Math.random() * pool.length)];
}

function pickEnemy(wave) {
  var maxTier = Math.min(3, Math.floor((wave - 1) / 2));
  var candidates = [];
  for (var i = 0; i < ENEMY_TYPES.length; i++) {
    if (ENEMY_TYPES[i].tier <= maxTier) candidates.push(ENEMY_TYPES[i]);
  }
  var type = candidates[Math.floor(Math.random() * candidates.length)];
  var scale = 1 + (wave - 1) * 0.2;
  return {
    name: type.name,
    hp: Math.round(type.baseHp * scale),
    maxHp: Math.round(type.baseHp * scale),
    atk: Math.round(type.baseAtk * scale),
    xpReward: Math.round(type.xpReward * scale),
    goldReward: Math.round(type.goldReward * scale),
    art: type.art,
    wordList: []
  };
}

function buildWave(wave) {
  var count = 2 + Math.floor(wave * 1.5);
  var enemies = [];
  for (var i = 0; i < count; i++) {
    enemies.push(pickEnemy(wave));
  }
  return enemies;
}

function xpForLevel(level) {
  return level * 20 + (level - 1) * 10;
}

function calcDamage(playerAtk, timeMs) {
  // Bonus damage for fast typing (< 2s = 1.5x, < 4s = 1.2x, else 1x)
  var mult = 1.0;
  if (timeMs < 2000) mult = 1.5;
  else if (timeMs < 4000) mult = 1.2;
  return Math.max(1, Math.round(playerAtk * mult));
}

function showResult(msg, ms) {
  _resultMsg = msg;
  _resultMs = (ms || 1200);
  _resultMs = Date.now() + _resultMs;
}

function spawnNextEnemy(env) {
  if (_waveEnemies.length === 0) {
    // Wave complete
    env.state.screen = 'shop';
    _shopOptions = buildShopOptions(env);
    _enemy = null;
    return;
  }
  _enemy = _waveEnemies.shift();
  _word = pickWord(env.state.wave);
  _typed = '';
  _wordStartMs = Date.now();
  _lastAttackMs = Date.now();
}

function buildShopOptions(env) {
  var opts = [
    { id: 'potion_sm', label: 'Small Potion (+20 HP)', cost: 10, available: env.state.gold >= 10 },
    { id: 'potion_lg', label: 'Large Potion (+50 HP)', cost: 25, available: env.state.gold >= 25 },
    { id: 'atk_up',   label: 'Sharpen Blade (+3 ATK)', cost: 20, available: env.state.gold >= 20 },
    { id: 'skip',     label: 'Continue to next wave', cost: 0,  available: true }
  ];
  return opts;
}

function applyShopItem(env, id) {
  if (id === 'potion_sm') {
    env.state.gold -= 10;
    env.state.hp = Math.min(env.state.maxHp, env.state.hp + 20);
    showResult('+20 HP!');
  } else if (id === 'potion_lg') {
    env.state.gold -= 25;
    env.state.hp = Math.min(env.state.maxHp, env.state.hp + 50);
    showResult('+50 HP!');
  } else if (id === 'atk_up') {
    env.state.gold -= 20;
    env.state.atk += 3;
    showResult('+3 ATK!');
  } else if (id === 'skip') {
    startWave(env);
  }
}

function startWave(env) {
  env.state.wave += 1;
  if (env.state.wave > env.state.maxWave) env.state.maxWave = env.state.wave;
  _waveEnemies = buildWave(env.state.wave);
  env.state.screen = 'combat';
  _sessionStartMs = Date.now();
  _totalChars = 0;
  _correctChars = 0;
  spawnNextEnemy(env);
}

function tryLevelUp(env) {
  var needed = xpForLevel(env.state.level);
  while (env.state.xp >= needed) {
    env.state.xp -= needed;
    env.state.level += 1;
    env.state.maxHp += 10;
    env.state.hp = Math.min(env.state.maxHp, env.state.hp + 15);
    env.state.atk += 2;
    needed = xpForLevel(env.state.level);
    showResult('Level up! ' + env.state.level, 2000);
  }
}

function calcWpm() {
  var elapsed = (Date.now() - _sessionStartMs) / 60000;
  if (elapsed < 0.01) return 0;
  return Math.round((_correctChars / 5) / elapsed);
}

function calcAccuracy() {
  if (_totalChars === 0) return 100;
  return Math.round((_correctChars / _totalChars) * 100);
}

// ── Rendering helpers ───────────────────────────────────────────────

function drawHpBar(ctx, env, x, y, w, h, cur, max) {
  ctx.setColor('#000000');
  // A 1px outline is invisible on e-ink; the bar has to be drawn with the
  // same weight as every other rule on the screen.
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  if (max > 0) {
    var filled = Math.round(w * Math.max(0, Math.min(cur, max)) / max);
    ctx.fillRect(x, y, filled, h);
  }
}

function drawEnemyArt(ctx, enemy, cx, y) {
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  for (var i = 0; i < enemy.art.length; i++) {
    var m = ctx.measureText(enemy.art[i]);
    ctx.fillText(enemy.art[i], Math.floor(cx - m.width / 2), y + i * (FONT.small + 4));
  }
}

// Height of one enemy-art block, so the caller can reserve exactly that.
function enemyArtHeight(enemy) {
  return enemy.art.length * (FONT.small + 4);
}

// Draws the target word as letter cells: typed letters filled, untyped
// letters underlined. Everything is measured, so nothing is drawn on top of
// the caller's next row. Returns the block height.
function drawWordDisplay(ctx, env, word, typed, cx, y) {
  ctx.setFont(FONT.heading);
  var sample = ctx.measureText('W');
  var charW = sample.width;
  var chH = sample.height;
  var gap = Math.max(4, Math.round(charW * 0.3));
  var pad = Math.max(2, Math.round(charW * 0.15));
  var totalW = word.length * (charW + gap) - gap;
  var startX = Math.round(cx - totalW / 2);
  var underline = Math.max(RULE, 2);

  for (var i = 0; i < word.length; i++) {
    var lx = startX + i * (charW + gap);
    var ch = word[i];
    var m = ctx.measureText(ch);
    var tx = lx + Math.floor((charW - m.width) / 2);
    if (i < typed.length) {
      ctx.setColor('#000000');
      ctx.fillRect(lx - pad, y - pad, charW + pad * 2, chH + pad * 2);
      ctx.setColor('#FFFFFF');
      ctx.fillText(ch, tx, y);
      ctx.setColor('#000000');
    } else {
      ctx.setColor('#000000');
      ctx.fillText(ch, tx, y);
      ctx.fillRect(lx, y + chH + pad, charW, underline);
    }
  }
  return chH + pad * 2 + underline;
}

// Only hosts that can actually put a keyboard on screen: the Kindle overlay
// and a touch-only Android phone. The Minimal Phone has physical keys and
// must not lose a third of the battle screen to an IME that never appears.
function softKeyboardHost(env) {
  var sys = env.system || {};
  if (sys.hardwareKeyboard === false) return true;
  if (env.capabilities && env.capabilities.overlayKeyboard) return true;
  return !!sys.keyboardVisible;
}

// How much of the bottom a keyboard owns. Uses the host's measured inset once
// it reports one, and an estimate on the frame that first asks for it.
function keyboardInset(env) {
  var sys = env.system || {};
  var inset = sys.keyboardInset || 0;
  if (!inset && softKeyboardHost(env)) inset = Math.round(env.h * 0.36);
  return Math.max(0, Math.min(Math.round(env.h * 0.5), inset));
}

// ── Screens ─────────────────────────────────────────────────────────

// Text x is floored (cx - width / 2 is fractional): the frame truncated it,
// a layer texture (drawn under a transform) would round it.
function renderTitle(ctx, env, headerY) {
  ctx.setColor('#000000');

  var cx = env.w / 2;
  ctx.setFont(FONT.hero, 'bold');
  var m = ctx.measureText('TypeRPG');
  // The whole block (title, sword, subtitle, stats, two buttons) sits at
  // 150px on a 600x800 screen; on the tall phones and the Kindle a fixed
  // top left two thirds of the page blank, so centre it with the same
  // proportional headroom instead.
  var blockH = m.height + 6 + Math.round(FONT.body * 2.4) + Math.round(FONT.small * 2.2) +
               uiTouchSize(env, 50, { min: 50, max: 88 }) * 2 + GAP * 2;
  var titleY = Math.max(headerY + PAD * 2, Math.round(env.h * 0.12), Math.round((env.h - blockH) * 0.38));
  ctx.fillText('TypeRPG', Math.floor(cx - m.width / 2), titleY);

  // Sword underline, drawn as a whole sword (point, blade, crossguard, grip,
  // pommel) so the hilt no longer reads as a stray "+" on a plain rule.
  // Sized from the type so it tracks the title on every screen.
  var swY = titleY + m.height + 6;
  var su = FONT.body / 18;
  var half = Math.max(Math.round(m.width / 2) + Math.round(10 * su), Math.round(120 * su));
  var bladeT = Math.max(RULE, Math.round(3 * su));
  var guardX = cx + half - Math.round(30 * su);
  var guardH = Math.round(18 * su), guardW = Math.max(4, Math.round(5 * su));
  ctx.setColor('#000000');
  ctx.fillPolygon([cx - half, swY + bladeT / 2, cx - half + Math.round(14 * su), swY - Math.round(2 * su),
                   cx - half + Math.round(14 * su), swY + bladeT + Math.round(2 * su)]);
  ctx.fillRect(cx - half + Math.round(14 * su), swY, guardX - (cx - half + Math.round(14 * su)), bladeT);
  ctx.fillRect(guardX, Math.floor(swY + bladeT / 2 - guardH / 2), guardW, guardH);
  ctx.fillRect(guardX + guardW, Math.floor(swY + bladeT / 2 - Math.round(3 * su)), Math.round(18 * su), Math.round(6 * su));
  ctx.fillCircle(Math.round(guardX + guardW + Math.round(22 * su)), Math.round(swY + bladeT / 2), Math.max(3, Math.round(5 * su)));

  ctx.setFont(FONT.body);
  var sub = 'Type words to battle enemies!';
  var sm = ctx.measureText(sub);
  ctx.fillText(sub, Math.floor(cx - sm.width / 2), swY + Math.round(guardH / 2) + GAP);

  // Stats
  var statsY = swY + Math.round(FONT.body * 2.4);
  if (env.state.maxWave > 0) {
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    var hs = 'Best wave ' + env.state.maxWave + '   High score ' + env.state.highScore;
    var hm = ctx.measureText(hs);
    ctx.fillText(hs, Math.floor(cx - hm.width / 2), statsY);
  }

  // Buttons were a flat 200x50 at fixed y 340/410 -- at Kindle font size both
  // labels clipped ('START ...') and the 70px pitch was less than the button
  // height, so they touched.
  ctx.setFont(FONT.body);
  var tbW = Math.max(200, buttonWidth(ctx, 'Continue run') + GAP * 2);
  var tbH = uiTouchSize(env, 50, { min: 50, max: 88 });
  var tbY = statsY + Math.round(FONT.small * 2.2);
  drawButton(ctx, env, 'Start game', Math.floor(cx - tbW / 2), tbY, tbW, tbH, 'start', {filled: true, size: FONT.body});
  drawButton(ctx, env, 'Continue run', Math.floor(cx - tbW / 2), tbY + tbH + GAP * 2, tbW, tbH, 'continue', {size: FONT.body});

  if (env.state.wave === 0 || env.state.screen === 'title') {
    // dim continue button visually if no run in progress
  }
}

function renderCombat(ctx, env, now) {
  ctx.clear('#FFFFFF');
  var cx = env.w / 2;
  var W = env.w;
  var H = env.h;

  // (The per-frame keyboard request lives in typeTree.)
  var bottomY = H - keyboardInset(env);

  // ── Bottom stats, laid out upward from the first row a keyboard covers.
  // These were placed at a hardcoded 110px from env.h, which put the WPM line
  // half off the bottom of a 600x800 screen.
  ctx.setFont(FONT.small);
  var lineH = ctx.measureText('Wg').height;
  var hpLabelW = Math.max(ctx.measureText('HP').width, ctx.measureText('XP').width) + GAP;
  var hpValueW = ctx.measureText(env.state.maxHp + '/' + env.state.maxHp).width + GAP;
  var barH = Math.max(RULE * 4, Math.round(lineH * 0.6));
  var rowH = Math.max(lineH, barH);

  var wpmY = bottomY - PAD - lineH;
  var statY = wpmY - GAP - lineH;
  var xpY = statY - GAP - rowH;
  var hpY = xpY - GAP - rowH;
  var statsRuleY = hpY - GAP - RULE;

  ctx.setColor('#000000');
  ctx.fillRect(0, statsRuleY, W, RULE);

  var barRow = layoutX(PAD, W - PAD * 2).split([hpLabelW, -1, hpValueW], GAP);
  var statCols = layoutX(PAD, W - PAD * 2).cols(3);

  ctx.setFont(FONT.small);
  ctx.fillText('HP', barRow[0].x, hpY + Math.floor((rowH - lineH) / 2));
  drawHpBar(ctx, env, barRow[1].x, hpY + Math.floor((rowH - barH) / 2), barRow[1].w, barH,
            env.state.hp, env.state.maxHp);
  ctx.fillText(env.state.hp + '/' + env.state.maxHp, barRow[2].x, hpY + Math.floor((rowH - lineH) / 2));

  var xpNeeded = xpForLevel(env.state.level);
  ctx.fillText('XP', barRow[0].x, xpY + Math.floor((rowH - lineH) / 2));
  drawHpBar(ctx, env, barRow[1].x, xpY + Math.floor((rowH - barH) / 2), barRow[1].w, barH,
            env.state.xp, xpNeeded);
  ctx.fillText(env.state.xp + '/' + xpNeeded, barRow[2].x, xpY + Math.floor((rowH - lineH) / 2));

  ctx.fillText('Lv ' + env.state.level, statCols[0].x, statY);
  ctx.fillText('ATK ' + env.state.atk, statCols[1].x, statY);
  ctx.fillText('Gold ' + env.state.gold, statCols[2].x, statY);
  ctx.fillText('WPM:' + calcWpm() + '  Acc:' + calcAccuracy() + '%', PAD, wpmY);

  // ── Header area ──
  var ly = layoutY(PAD);
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var ry = ly.reserve(lineH);
  ctx.fillText('Wave ' + env.state.wave, PAD, ry);
  var remaining = _waveEnemies.length + (_enemy ? 1 : 0);
  rightText(ctx, 'Enemies: ' + remaining, ry, W);
  ly.gap();
  ly.rule(ctx, W);

  if (!_enemy) {
    ctx.setFont(FONT.body);
    ctx.fillText('Preparing...', PAD, ly.y + GAP * 2);
    return;
  }

  // ── Enemy art ──
  ly.gap(GAP);
  var artY = ly.reserve(enemyArtHeight(_enemy));
  drawEnemyArt(ctx, _enemy, cx, artY);
  ly.gap();

  // ── Enemy name ──
  ctx.setFont(FONT.body, 'bold');
  ly.text(ctx, _enemy.name, {center: W});
  ly.gap();

  // ── Enemy HP bar with text below ──
  var enemyBarH = Math.max(RULE * 5, Math.round(lineH * 0.9));
  var enemyBarW = Math.min(Math.round(W * 0.5), W - PAD * 2);
  var barY = ly.reserve(enemyBarH);
  drawHpBar(ctx, env, Math.floor(cx - enemyBarW / 2), barY, enemyBarW, enemyBarH, _enemy.hp, _enemy.maxHp);
  ly.gap(2);
  ctx.setFont(FONT.small);
  ly.text(ctx, _enemy.hp + '/' + _enemy.maxHp, {center: W});
  ly.gap();

  // ── Enemy attack timer ── (a 6px-tall bar; 1px read as a hairline)
  var elapsed = now - _lastAttackMs;
  var timerFrac = Math.min(1, elapsed / ATTACK_INTERVAL);
  var timerW = Math.min(Math.round(W * 0.4), W - PAD * 2);
  var timerH = Math.max(RULE * 3, Math.round(lineH * 0.45));
  var timerY = ly.reserve(timerH);
  ctx.setColor('#000000');
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(Math.floor(cx - timerW / 2), timerY, timerW, timerH);
  ctx.setLineWidth(1);
  if (timerFrac > 0.75) {
    ctx.fillRect(Math.floor(cx - timerW / 2), timerY, Math.round(timerW * timerFrac), timerH);
  } else {
    fillStipple(ctx, Math.floor(cx - timerW / 2), timerY, Math.round(timerW * timerFrac), timerH);
  }
  ly.gap(2);
  ctx.setFont(FONT.small);
  var atkIn = Math.max(0, Math.ceil((ATTACK_INTERVAL - elapsed) / 1000));
  ly.text(ctx, 'ATK ' + atkIn + 's', {center: W});
  ly.gap();

  // ── Separator ──
  ly.rule(ctx, W);

  // ── Word / input row, then the battle log on its own line below it.
  // The word used to be centred in "whatever is left", which on a short screen
  // put it back over the separator above and under the log message.
  var bandTop = ly.y;
  var bandBot = statsRuleY - GAP;
  ctx.setFont(FONT.heading);
  var wordH = ctx.measureText('Wg').height + Math.max(2, RULE) + Math.max(4, RULE * 2);
  ctx.setFont(FONT.small);
  var boxPad = GAP;
  var boxH = wordH + boxPad * 2;
  var logH = lineH + GAP;
  var blockH = boxH + GAP + logH;
  var boxY = bandTop + Math.max(0, Math.floor((bandBot - bandTop - blockH) / 2));
  if (boxY + blockH > bandBot) boxY = Math.max(bandTop, bandBot - blockH);

  ctx.setColor('#000000');
  ctx.setLineWidth(uiControlStroke(env));
  ctx.strokeRect(PAD, boxY, W - PAD * 2, boxH);
  ctx.setLineWidth(1);
  drawWordDisplay(ctx, env, _word, _typed, cx, boxY + boxPad);
  // Tapping the word row brings a dismissed keyboard back.
  env.hitZone(PAD, boxY, W - PAD * 2, boxH, 'word_row');

  // ── Battle log, below the box and never inside it ──
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  if (_resultMsg && now < _resultMs) {
    centerText(ctx, _resultMsg, boxY + boxH + GAP, W);
  } else if (softKeyboardHost(env)) {
    centerText(ctx, 'Type the word to attack', boxY + boxH + GAP, W);
  }
}

function renderShop(ctx, env, y, now) {
  var cx = env.w / 2;

  ctx.setFont(FONT.body, 'bold');
  ctx.setColor('#000000');
  var goldStr = 'Gold: ' + env.state.gold;
  var gm = ctx.measureText(goldStr);
  ctx.fillText(goldStr, Math.floor(cx - gm.width / 2), y + 30);

  if (_resultMsg && now < _resultMs) {
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    var rm2 = ctx.measureText(_resultMsg);
    ctx.fillText(_resultMsg, Math.floor(cx - rm2.width / 2), y + 55);
  }

  // Rows were a flat 46px tall on a 56px pitch, so at Kindle button height they
  // overlapped each other; the '(need Ng)' hint was placed at a hardcoded 70px
  // from the right edge and ran off the screen.
  // drawButton silently grows a button to fit its label (max(48, FONT.body +
  // PAD)); advancing by the *requested* height then left the last rows almost
  // touching. Reserve the height drawButton will actually use.
  var btnH = Math.max(uiTouchSize(env, 46, { min: 46, max: 80 }), 48, FONT.body + PAD);
  var btnY = y + Math.round(FONT.body * 2.2) + GAP;
  for (var i = 0; i < _shopOptions.length; i++) {
    var opt = _shopOptions[i];
    var label = opt.label;
    if (opt.cost > 0) label += ' (' + opt.cost + 'g)';
    // The affordability hint belongs IN the label. Drawn separately it was
    // right-aligned over a centered label and, on a wide high-dpi screen where
    // the label is long, printed straight through it.
    if (!opt.available) label += ' — need ' + opt.cost + 'g';
    var opts = opt.available ? {filled: opt.id === 'skip'} : {};
    opts.size = FONT.body;
    drawButton(ctx, env, label, PAD, btnY, env.w - PAD * 2, btnH, 'shop_' + opt.id, opts);
    btnY += btnH + GAP + RULE;
  }

  // Player stats recap
  var footH = FONT.small * 2 + GAP * 3;
  ctx.setColor('#000000');
  ctx.fillRect(0, env.h - footH, env.w, RULE);
  ctx.setFont(FONT.small);
  ctx.fillText('HP: ' + env.state.hp + '/' + env.state.maxHp + '  ATK: ' + env.state.atk + '  Lv: ' + env.state.level,
               PAD, env.h - footH + GAP);
  ctx.fillText('WPM: ' + calcWpm() + '  Accuracy: ' + calcAccuracy() + '%',
               PAD, Math.floor(env.h - footH + GAP + FONT.small + GAP / 2));
}

function renderDead(ctx, env, headerY) {
  var cx = env.w / 2;

  // Measured stack (round 4): the title, one rule, the recap, two keys. It
  // used fixed y's tuned for 600x800, and the rule cut through the title.
  var lines = [
    'Wave reached: ' + env.state.wave,
    'Level: ' + env.state.level,
    'ATK: ' + env.state.atk,
    'Gold earned: ' + env.state.gold,
    '',
    'WPM: ' + calcWpm() + '  Accuracy: ' + calcAccuracy() + '%',
    '',
    'Best wave: ' + env.state.maxWave,
    'High score: ' + env.state.highScore
  ];
  ctx.setFont(FONT.body);
  var lineH = textHeight(ctx) + GAP;
  var btnH = uiTouchSize(env, 50, { min: 50, max: 88 });
  ctx.setFont(FONT.hero, 'bold');
  var dm = ctx.measureText('You died');
  var blockH = dm.height + GAP * 2 + RULE + GAP * 3 + lines.length * lineH + GAP * 3 + btnH * 2 + GAP * 2;
  var y = Math.max(headerY + PAD, Math.round((env.h - blockH) * 0.38));

  ctx.setColor('#000000');
  ctx.fillText('You died', Math.floor(cx - dm.width / 2), y);
  y += dm.height + GAP * 2;
  ctx.fillRect(cx - 100, y, 200, RULE);
  y += RULE + GAP * 3;

  ctx.setFont(FONT.body);
  for (var i = 0; i < lines.length; i++) {
    var lm = ctx.measureText(lines[i]);
    ctx.fillText(lines[i], Math.floor(cx - lm.width / 2), y + i * lineH);
  }
  y += lines.length * lineH + GAP * 3;

  var bw = Math.max(200, buttonWidth(ctx, 'Title screen') + GAP * 2);
  drawButton(ctx, env, 'Play again', Math.floor(cx - bw / 2), y, bw, btnH, 'restart', {filled: true, size: FONT.body});
  drawButton(ctx, env, 'Title screen', Math.floor(cx - bw / 2), y + btnH + GAP * 2, bw, btnH, 'title', {size: FONT.body});
}

// ── Retained tree ─────────────────────────────────────────────────────

// The battle on a host whose keyboard the engine overlays into the frame.
function typeImmediate(env) {
  return env.state.screen === 'combat' && softKeyboardHost(env);
}

function typeCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
    deps: deps, transition: _UI_CUT,
    // Opaque paper under the old draw code, so glyph edges blend as they did
    // in the frame.
    draw: function(ctx) { ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h); ctx.setColor('#000000'); draw(ctx); }
  }).enter({ opacity: 1, scale: 1 });
}

// Press feedback dep: drawButton inverts from where the finger landed.
function downDep(env) {
  var t = env.input && env.input.touch;  // lint-render-input: allow
  return t && t.down ? [t.downX, t.downY] : null;
}

// One frame's screen. Game side effects that used to run at the top of
// render (spawning, the enemy attack, keyboard requests) run here, once.
function typeTree(env) {
  var now = Date.now();
  var st = env.state;
  var W = env.w, H = env.h;

  // The keyboard belongs to the battle screen only; every other screen is
  // buttons, and on the Kindle a stale overlay would cover them.
  if (st.screen !== 'combat' && env.hideKeyboard) env.hideKeyboard();

  if (st.screen === 'shop' && _shopOptions === null) _shopOptions = buildShopOptions(env);

  if (st.screen === 'combat') {
    if (!_enemy) spawnNextEnemy(env);   // may switch to the shop

    // Enemy attack timer. Stays in the frame: it ticks on env.timer, which
    // produces no input event, so driving it from onInput would mean the
    // enemy only attacked while you were typing.
    if (st.screen === 'combat' && _enemy && now - _lastAttackMs >= ATTACK_INTERVAL) {
      _lastAttackMs = now;
      var dmg = _enemy.atk;
      st.hp -= dmg;
      showResult('Enemy hits for ' + dmg + '!', 1500);
      env.vibrate && env.vibrate(100);
      if (st.hp <= 0) {
        st.hp = 0;
        // Update high score
        var score = st.wave * 100 + st.level * 10;
        if (score > st.highScore) st.highScore = score;
        st.screen = 'dead';
      }
    }
  }

  var showMsg = !!(_resultMsg && now < _resultMs);
  var wpm = calcWpm(), acc = calcAccuracy();

  if (st.screen === 'combat') {
    // Typing is the whole game, so the keyboard is up for as long as the
    // battle is. Visibility is a per-frame assertion on both hosts.
    if (softKeyboardHost(env) && env.showKeyboard) env.showKeyboard('text');
    // Re-arm timer so enemy attacks tick even without user input
    env.timer(1000);
    var elapsed = now - _lastAttackMs;
    var deps = [W, H, keyboardInset(env), softKeyboardHost(env), st.hp, st.maxHp, st.xp, st.level, st.atk,
                st.gold, st.wave, wpm, acc, _waveEnemies.length,
                _enemy ? [_enemy.name, _enemy.hp, _enemy.maxHp] : null, _word, _typed,
                showMsg ? _resultMsg : '',
                // the attack timer as drawn: bar fill, solid past 3/4, seconds left
                Math.min(1, elapsed / ATTACK_INTERVAL) > 0.75,
                Math.round(Math.min(Math.round(W * 0.4), W - PAD * 2) * Math.min(1, elapsed / ATTACK_INTERVAL)),
                Math.max(0, Math.ceil((ATTACK_INTERVAL - elapsed) / 1000))];
    return ui.zstack({ key: 'typerpg' }, [typeCard('combat', 0, 0, W, H, deps, function(ctx) {
      renderCombat(ctx, env, now);
    })]);
  }

  var title = st.screen === 'shop' ? 'Shop: wave ' + st.wave + ' clear' : 'TypeRPG';
  var hdr = ui.header(env, title);
  var y = uiHeaderHeight(env);
  var body;
  if (st.screen === 'shop') {
    body = typeCard('shop', 0, y, W, H - y,
      [W, H, y, st.gold, st.wave, showMsg ? _resultMsg : '', JSON.stringify(_shopOptions),
       st.hp, st.maxHp, st.atk, st.level, wpm, acc, downDep(env)],
      function(ctx) { renderShop(ctx, env, y, now); });
  } else if (st.screen === 'dead') {
    body = typeCard('dead', 0, y, W, H - y,
      [W, H, y, st.wave, st.level, st.atk, st.gold, wpm, acc, st.maxWave, st.highScore, downDep(env)],
      function(ctx) { renderDead(ctx, env, y); });
  } else {
    body = typeCard('title', 0, y, W, H - y,
      [W, H, y, st.maxWave, st.highScore, downDep(env)],
      function(ctx) { renderTitle(ctx, env, y); });
  }
  return ui.zstack({ key: 'typerpg' }, [hdr, body]);
}

// ── Main export ─────────────────────────────────────────────────────

module.exports = {
  name: 'app.typingrpg',
  params: {},

  init: function(env) {
    initState(env, {
      screen: 'title',
      // Persistent player state
      level: 1,
      xp: 0,
      hp: 80,
      maxHp: 80,
      atk: 10,
      gold: 0,
      wave: 0,
      maxWave: 0,
      highScore: 0
    });
    _sessionStartMs = Date.now();
  },

  // Input lives here; render() is draw-only apart from the enemy attack timer,
  // which ticks on env.timer and so has no input event to hang off.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function (env) {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var key = env.input.key;
    var now = Date.now();

    // Unclaimed — the runtime pops. env.back() here popped a second screen.
    if (key === 'Back') {
      return true;
    }

    if (env.state.screen === 'title') {
      if (env.input.hit === 'start') {
        // Fresh start
        env.state.level = 1;
        env.state.xp = 0;
        env.state.hp = 80;
        env.state.maxHp = 80;
        env.state.atk = 10;
        env.state.gold = 0;
        env.state.wave = 0;
        startWave(env);
      } else if (env.input.hit === 'continue') {
        if (env.state.wave > 0) {
          startWave(env);
        }
      }
      return true;
    }

    if (env.state.screen === 'dead') {
      if (env.input.hit === 'restart') {
        env.state.level = 1;
        env.state.xp = 0;
        env.state.hp = 80;
        env.state.maxHp = 80;
        env.state.atk = 10;
        env.state.gold = 0;
        env.state.wave = 0;
        startWave(env);
      } else if (env.input.hit === 'title') {
        env.state.screen = 'title';
      }
      return true;
    }

    if (env.state.screen === 'shop') {
      if (handleBack(env)) { return true; }
      if (_shopOptions === null) _shopOptions = buildShopOptions(env);
      if (env.input.hit) {
        var hit = env.input.hit;
        if (hit.indexOf('shop_') === 0) {
          var itemId = hit.slice(5);
          var canBuy = false;
          for (var si = 0; si < _shopOptions.length; si++) {
            if (_shopOptions[si].id === itemId && _shopOptions[si].available) {
              canBuy = true; break;
            }
          }
          if (canBuy) {
            applyShopItem(env, itemId);
            _shopOptions = buildShopOptions(env);
          }
        }
      }
      return true;
    }

    // ── Combat screen ──
    if (env.state.screen === 'combat') {
      if (env.input.hit === 'word_row') {
        if (env.showKeyboard) env.showKeyboard('text');
        return claimed();
      }
      if (!_enemy) return false;   // render spawns; nothing to type at yet

      // Keyboard typing. The gate used to be `if (key && ...)`, but the
      // on-screen keyboard -- the only keyboard on Kindle -- sets input.text
      // for a letter and leaves input.key unset, so this whole block was
      // unreachable there and the game could not be played. The branch below
      // already read input.text; it just never ran.
      var text = env.input.text;
      if ((key || text) && _enemy && env.state.screen === 'combat') {
        if (key === 'Backspace') {
          if (_typed.length > 0) {
            _typed = _typed.slice(0, _typed.length - 1);
          }
        } else if (key === 'Escape') {
          // Fleeing combat is a screen change inside the game: claim it, or
          // the unclaimed Back pops the nav stack and quits the game too.
          env.state.screen = 'title';
          _enemy = null;
          return claimed();
        } else if (text || (key && key.length === 1)) {
          var ch = text || key;
          if (ch.length === 1) {
            _totalChars++;
            var expected = _word[_typed.length];
            if (ch === expected) {
              _correctChars++;
              _typed += ch;
              // Check word complete
              if (_typed === _word) {
                var elapsed2 = now - _wordStartMs;
                var dmgDealt = calcDamage(env.state.atk, elapsed2);
                _enemy.hp -= dmgDealt;
                env.vibrate && env.vibrate(30);
                if (_enemy.hp <= 0) {
                  // Enemy defeated
                  _enemy.hp = 0;
                  env.state.xp += _enemy.xpReward;
                  env.state.gold += _enemy.goldReward;
                  showResult('+' + _enemy.xpReward + ' XP  +' + _enemy.goldReward + 'g', 1500);
                  tryLevelUp(env);
                  _enemy = null;
                  // Small delay before next (handled on next render)
                  _lastAttackMs = now; // reset timer
                  spawnNextEnemy(env);
                } else {
                  showResult('-' + dmgDealt + ' dmg!', 1000);
                  // Next word for same enemy
                  _word = pickWord(env.state.wave);
                  _typed = '';
                  _wordStartMs = now;
                  _lastAttackMs = now; // reset attack timer on word completion
                }
              }
            } else {
              // Wrong key
              env.vibrate && env.vibrate(60);
              showResult('X', 500);
            }
          }
        }
        return true;
      }
    }
    return false;
  },

  // Retained tree (uiTreeMode): header card plus one body card on the title,
  // shop and death screens; the battle is one card (it redraws every second
  // by design: the attack timer) whose deps carry the visible timer values.
  // Null for the battle on a soft-keyboard host: the engine's overlay
  // keyboard draws into the frame, under the layers, so that view stays
  // immediate. Without a layer engine render() paints the same tree.
  layout: function(env) {
    return uiTreeMode(env) && !typeImmediate(env) ? typeTree(env) : null;
  },

  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env) || typeImmediate(env)) uiPaintTree(ctx, env, typeTree(env));
  },

  destroy: function(env) {
    env.cancelTimers();
    if (env.hideKeyboard) env.hideKeyboard();
    _enemy = null;
    _waveEnemies = [];
    _shopOptions = null;
  }
};
