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
    showResult('LEVEL UP! ' + env.state.level, 2000);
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

function drawHpBar(ctx, x, y, w, h, cur, max) {
  ctx.setColor('#000000');
  ctx.strokeRect(x, y, w, h);
  if (max > 0) {
    var filled = Math.round(w * Math.max(0, cur) / max);
    ctx.fillRect(x, y, filled, h);
  }
}

function drawEnemyArt(ctx, enemy, cx, y) {
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  for (var i = 0; i < enemy.art.length; i++) {
    var m = ctx.measureText(enemy.art[i]);
    ctx.fillText(enemy.art[i], cx - m.width / 2, y + i * (FONT.small + 4));
  }
}

function drawWordDisplay(ctx, env, word, typed, cx, y) {
  // Draw underscores and highlight typed letters
  ctx.setFont(FONT.heading);
  var charW = 0;
  var sample = ctx.measureText('W');
  charW = sample.width;
  var totalW = word.length * (charW + 4);
  var startX = cx - totalW / 2;

  for (var i = 0; i < word.length; i++) {
    var lx = startX + i * (charW + 4);
    var ch = word[i];
    if (i < typed.length) {
      // Typed correctly (we only advance on correct)
      ctx.setColor('#000000');
      ctx.fillRect(lx - 2, y - FONT.title - 2, charW + 6, FONT.title + 10);
      ctx.setColor('#FFFFFF');
      ctx.fillText(ch, lx, y);
    } else {
      ctx.setColor('#000000');
      ctx.fillText(ch, lx, y);
      // Underline
      ctx.fillRect(lx - 1, y + 4, charW + 4, 2);
    }
  }
}

// ── Screens ─────────────────────────────────────────────────────────

function renderTitle(ctx, env) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  var cx = env.w / 2;
  ctx.setFont(FONT.hero);
  var m = ctx.measureText('TYPING RPG');
  ctx.fillText('TYPING RPG', cx - m.width / 2, 150);

  // Sword underline — anchored below the title text (was a fixed y that
  // sliced through the 42px hero glyphs).
  var swY = 150 + m.height + 6;
  ctx.setColor('#000000');
  ctx.fillRect(cx - 120, swY, 240, RULE);
  ctx.fillRect(cx + 115, swY - 10, 12, 22);
  ctx.fillRect(cx + 104, swY - 2, 34, 6);

  ctx.setFont(FONT.body);
  var sub = 'Type words to battle enemies!';
  var sm = ctx.measureText(sub);
  ctx.fillText(sub, cx - sm.width / 2, swY + 26);

  // Stats
  var statsY = swY + Math.round(FONT.body * 2.4);
  if (env.state.maxWave > 0) {
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    var hs = 'Best Wave: ' + env.state.maxWave + '   High Score: ' + env.state.highScore;
    var hm = ctx.measureText(hs);
    ctx.fillText(hs, cx - hm.width / 2, statsY);
  }

  // Buttons were a flat 200x50 at fixed y 340/410 -- at Kindle font size both
  // labels clipped ('START ...') and the 70px pitch was less than the button
  // height, so they touched.
  ctx.setFont(FONT.body);
  var tbW = Math.max(200, buttonWidth(ctx, 'Continue Run') + GAP * 2);
  var tbH = uiTouchSize(env, 50, { min: 50, max: 88 });
  var tbY = statsY + Math.round(FONT.small * 2.2);
  drawButton(ctx, env, 'START GAME', cx - tbW / 2, tbY, tbW, tbH, 'start', {filled: true});
  drawButton(ctx, env, 'Continue Run', cx - tbW / 2, tbY + tbH + GAP * 2, tbW, tbH, 'continue', {});

  if (env.state.wave === 0 || env.state.screen === 'title') {
    // dim continue button visually if no run in progress
  }
}

function renderCombat(ctx, env) {
  ctx.clear('#FFFFFF');
  var cx = env.w / 2;
  var W = env.w;
  var now = Date.now();
  var ly = layoutY(PAD);

  // ── Header area ──
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var ry = ly.reserve(FONT.small);
  ctx.fillText('Wave ' + env.state.wave, PAD, ry);
  var remaining = _waveEnemies.length + (_enemy ? 1 : 0);
  rightText(ctx, 'Enemies: ' + remaining, ry, W);
  ly.gap();
  ly.rule(ctx, W);

  if (!_enemy) {
    ctx.setFont(FONT.body);
    ctx.fillText('Preparing...', PAD, ly.y + 40);
    return;
  }

  // ── Enemy art ──
  ly.gap(10);
  var artH = _enemy.art.length * (FONT.small + 4);
  var artY = ly.reserve(artH);
  drawEnemyArt(ctx, _enemy, cx, artY);
  ly.gap();

  // ── Enemy name ──
  ctx.setFont(FONT.body);
  ly.text(ctx, _enemy.name, {center: W});
  ly.gap();

  // ── HP bar with text below ──
  var barH = 14;
  var barY = ly.reserve(barH);
  drawHpBar(ctx, cx - 100, barY, 200, barH, _enemy.hp, _enemy.maxHp);
  ly.gap(2);
  ctx.setFont(FONT.small);
  ly.text(ctx, _enemy.hp + '/' + _enemy.maxHp, {center: W});
  ly.gap();

  // ── Enemy attack timer ──
  var elapsed = now - _lastAttackMs;
  var timerFrac = Math.min(1, elapsed / ATTACK_INTERVAL);
  var timerW = 160;
  var timerH = 6;
  var timerY = ly.reserve(timerH);
  ctx.setColor('#000000');
  ctx.strokeRect(cx - timerW / 2, timerY, timerW, timerH);
  if (timerFrac > 0.75) {
    ctx.fillRect(cx - timerW / 2, timerY, Math.round(timerW * timerFrac), timerH);
  } else {
    fillStipple(ctx, cx - timerW / 2, timerY, Math.round(timerW * timerFrac), timerH);
  }
  ly.gap(2);
  ctx.setFont(FONT.small);
  var atkIn = Math.max(0, Math.ceil((ATTACK_INTERVAL - elapsed) / 1000));
  ly.text(ctx, 'ATK ' + atkIn + 's', {center: W});
  ly.gap();

  // ── Separator ──
  ly.rule(ctx, W);

  // ── Word display (centered in remaining space above stats) ──
  var statsHeight = 110; // reserved for bottom stats
  var wordAreaTop = ly.y;
  var wordAreaBot = env.h - statsHeight;
  var wordY = wordAreaTop + Math.floor((wordAreaBot - wordAreaTop) / 2);
  drawWordDisplay(ctx, env, _word, _typed, cx, wordY);

  // ── Result message ──
  if (_resultMsg && now < _resultMs) {
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    centerText(ctx, _resultMsg, wordY + 50, W);
  }

  // ── Bottom stats ──
  var sly = layoutY(env.h - statsHeight);
  ctx.setColor('#000000');
  sly.rule(ctx, W);
  sly.gap(2);

  ctx.setFont(FONT.small);
  var barRow = layoutX(PAD, W - PAD * 2).split([30, -1, 60]);
  var statCols = layoutX(PAD, W - PAD * 2).cols(3);

  // HP bar
  var hpY = sly.reserve(FONT.small);
  ctx.fillText('HP', barRow[0].x, hpY);
  drawHpBar(ctx, barRow[1].x, hpY + 2, barRow[1].w, 12, env.state.hp, env.state.maxHp);
  ctx.fillText(env.state.hp + '/' + env.state.maxHp, barRow[2].x, hpY);
  sly.gap(4);

  // XP bar
  var xpNeeded = xpForLevel(env.state.level);
  var xpY = sly.reserve(FONT.small);
  ctx.fillText('XP', barRow[0].x, xpY);
  drawHpBar(ctx, barRow[1].x, xpY + 2, barRow[1].w, 8, env.state.xp, xpNeeded);
  sly.gap();

  // Stat row
  var stY = sly.reserve(FONT.small);
  ctx.fillText('Lv ' + env.state.level, statCols[0].x, stY);
  ctx.fillText('ATK ' + env.state.atk, statCols[1].x, stY);
  ctx.fillText('Gold ' + env.state.gold, statCols[2].x, stY);
  sly.gap(4);

  // WPM row
  ctx.fillText('WPM:' + calcWpm() + ' Acc:' + calcAccuracy() + '%', PAD, sly.y);
}

function renderShop(ctx, env) {
  ctx.clear('#FFFFFF');
  var y = drawHeader(ctx, env, 'Shop - Wave ' + env.state.wave + ' Clear!');
  var cx = env.w / 2;

  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var goldStr = 'Gold: ' + env.state.gold;
  var gm = ctx.measureText(goldStr);
  ctx.fillText(goldStr, cx - gm.width / 2, y + 30);

  if (_resultMsg && Date.now() < _resultMs) {
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    var rm2 = ctx.measureText(_resultMsg);
    ctx.fillText(_resultMsg, cx - rm2.width / 2, y + 55);
  }

  // Rows were a flat 46px tall on a 56px pitch, so at Kindle button height they
  // overlapped each other; the '(need Ng)' hint was placed at a hardcoded 70px
  // from the right edge and ran off the screen.
  var btnH = uiTouchSize(env, 46, { min: 46, max: 80 });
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
    drawButton(ctx, env, label, PAD, btnY, env.w - PAD * 2, btnH, 'shop_' + opt.id, opts);
    btnY += btnH + GAP;
  }

  // Player stats recap
  var footH = FONT.small * 2 + GAP * 3;
  ctx.setColor('#000000');
  ctx.fillRect(0, env.h - footH, env.w, RULE);
  ctx.setFont(FONT.small);
  ctx.fillText('HP: ' + env.state.hp + '/' + env.state.maxHp + '  ATK: ' + env.state.atk + '  Lv: ' + env.state.level,
               PAD, env.h - footH + GAP);
  ctx.fillText('WPM: ' + calcWpm() + '  Accuracy: ' + calcAccuracy() + '%',
               PAD, env.h - footH + GAP + FONT.small + GAP / 2);
}

function renderDead(ctx, env) {
  ctx.clear('#FFFFFF');
  var cx = env.w / 2;

  ctx.setFont(FONT.hero);
  ctx.setColor('#000000');
  var dm = ctx.measureText('YOU DIED');
  ctx.fillText('YOU DIED', cx - dm.width / 2, 140);

  ctx.fillRect(cx - 100, 150, 200, RULE);

  ctx.setFont(FONT.body);
  var lines = [
    'Wave Reached: ' + env.state.wave,
    'Level: ' + env.state.level,
    'ATK: ' + env.state.atk,
    'Gold Earned: ' + env.state.gold,
    '',
    'WPM: ' + calcWpm() + '  Accuracy: ' + calcAccuracy() + '%',
    '',
    'Best Wave: ' + env.state.maxWave,
    'High Score: ' + env.state.highScore
  ];
  for (var i = 0; i < lines.length; i++) {
    var lm = ctx.measureText(lines[i]);
    ctx.fillText(lines[i], cx - lm.width / 2, 190 + i * 28);
  }

  drawButton(ctx, env, 'Play Again', cx - 90, 520, 180, 50, 'restart', {filled: true});
  drawButton(ctx, env, 'Title Screen', cx - 90, 585, 180, 44, 'title', {});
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

  render: function(ctx, env) {
    var now = Date.now();

    if (env.state.screen === 'title') { renderTitle(ctx, env); return; }
    if (env.state.screen === 'dead')  { renderDead(ctx, env); return; }
    if (env.state.screen === 'shop') {
      if (_shopOptions === null) _shopOptions = buildShopOptions(env);
      renderShop(ctx, env);
      return;
    }

    if (env.state.screen === 'combat') {
      if (!_enemy) {
        spawnNextEnemy(env);
        if (env.state.screen !== 'combat') {
          // switched to shop
          renderShop(ctx, env);
          return;
        }
      }

      // Enemy attack timer. Stays in render: it ticks on env.timer, which
      // produces no input event, so driving it from onInput would mean the
      // enemy only attacked while you were typing.
      if (_enemy && now - _lastAttackMs >= ATTACK_INTERVAL) {
        _lastAttackMs = now;
        var dmg = _enemy.atk;
        env.state.hp -= dmg;
        showResult('Enemy hits for ' + dmg + '!', 1500);
        env.vibrate && env.vibrate(100);
        if (env.state.hp <= 0) {
          env.state.hp = 0;
          // Update high score
          var score = env.state.wave * 100 + env.state.level * 10;
          if (score > env.state.highScore) env.state.highScore = score;
          env.state.screen = 'dead';
          renderDead(ctx, env);
          return;
        }
      }

      renderCombat(ctx, env);
      // Re-arm timer so enemy attacks tick even without user input
      env.timer(1000);
    }
  },

  destroy: function(env) {
    env.cancelTimers();
    _enemy = null;
    _waveEnemies = [];
    _shopOptions = null;
  }
};
