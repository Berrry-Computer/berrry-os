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

function drawHpBar(ctx, x, y, w, h, cur, max, fillColor, emptyColor) {
  ctx.setColor(emptyColor || '#CCCCCC');
  ctx.fillRect(x, y, w, h);
  if (max > 0) {
    var filled = Math.round(w * Math.max(0, cur) / max);
    ctx.setColor(fillColor || '#000000');
    ctx.fillRect(x, y, filled, h);
  }
  ctx.setColor('#000000');
  ctx.strokeRect(x, y, w, h);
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
  ctx.setFont(FONT.title + 4);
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
  ctx.setFont(40);
  var m = ctx.measureText('TYPING RPG');
  ctx.fillText('TYPING RPG', cx - m.width / 2, 160);

  // Sword underline
  ctx.setColor('#000000');
  ctx.fillRect(cx - 120, 172, 240, 3);
  ctx.fillRect(cx + 115, 162, 12, 22);
  ctx.fillRect(cx + 104, 170, 34, 6);

  ctx.setFont(FONT.body);
  ctx.setColor('#555555');
  var sub = 'Type words to battle enemies!';
  var sm = ctx.measureText(sub);
  ctx.fillText(sub, cx - sm.width / 2, 220);

  // Stats
  if (env.state.maxWave > 0) {
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    var hs = 'Best Wave: ' + env.state.maxWave + '   High Score: ' + env.state.highScore;
    var hm = ctx.measureText(hs);
    ctx.fillText(hs, cx - hm.width / 2, 280);
  }

  drawButton(ctx, env, 'START GAME', cx - 100, 340, 200, 50, 'start', {filled: true});
  drawButton(ctx, env, 'Continue Run', cx - 100, 410, 200, 44, 'continue', {});

  if (env.state.wave === 0 || env.state.screen === 'title') {
    // dim continue button visually if no run in progress
  }
}

function renderCombat(ctx, env) {
  ctx.clear('#FFFFFF');
  var cx = env.w / 2;
  var now = Date.now();

  // ── Header area ──
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var waveText = 'Wave ' + env.state.wave;
  ctx.fillText(waveText, PAD, PAD + FONT.small);
  var remaining = _waveEnemies.length + (_enemy ? 1 : 0);
  var remText = 'Enemies: ' + remaining;
  var rm = ctx.measureText(remText);
  ctx.fillText(remText, env.w - PAD - rm.width, PAD + FONT.small);

  ctx.fillRect(0, PAD + FONT.small + GAP, env.w, RULE);

  var topY = PAD + FONT.small + GAP + RULE + GAP;

  if (!_enemy) {
    // shouldn't happen normally
    ctx.setFont(FONT.body);
    ctx.fillText('Preparing...', PAD, topY + 40);
    return;
  }

  // ── Enemy art ──
  var artY = topY + 10;
  drawEnemyArt(ctx, _enemy, cx, artY);
  var artH = _enemy.art.length * (FONT.small + 4) + 16;

  // ── Enemy name + HP bar ──
  var nameY = artY + artH;
  ctx.setFont(FONT.body);
  var nm = ctx.measureText(_enemy.name);
  ctx.fillText(_enemy.name, cx - nm.width / 2, nameY);

  var barY = nameY + GAP + 4;
  drawHpBar(ctx, cx - 100, barY, 200, 14, _enemy.hp, _enemy.maxHp, '#333333', '#EEEEEE');
  ctx.setFont(FONT.small);
  var hpStr = _enemy.hp + '/' + _enemy.maxHp;
  var hpm = ctx.measureText(hpStr);
  ctx.fillText(hpStr, cx - hpm.width / 2, barY + 12);

  // ── Enemy attack timer bar ──
  var timerY = barY + 20;
  var elapsed = now - _lastAttackMs;
  var timerFrac = Math.min(1, elapsed / ATTACK_INTERVAL);
  var timerW = 160;
  ctx.setColor('#EEEEEE');
  ctx.fillRect(cx - timerW / 2, timerY, timerW, 6);
  var dangerColor = timerFrac > 0.75 ? '#333333' : '#999999';
  ctx.setColor(dangerColor);
  ctx.fillRect(cx - timerW / 2, timerY, Math.round(timerW * timerFrac), 6);
  ctx.setColor('#000000');
  ctx.strokeRect(cx - timerW / 2, timerY, timerW, 6);
  ctx.setFont(11);
  var atkIn = Math.max(0, Math.ceil((ATTACK_INTERVAL - elapsed) / 1000));
  var atm = ctx.measureText('ATK ' + atkIn + 's');
  ctx.fillText('ATK ' + atkIn + 's', cx - atm.width / 2, timerY + 5);

  ctx.fillRect(0, timerY + 12, env.w, RULE);

  // ── Word display ──
  var wordY = timerY + 12 + RULE + 50;
  drawWordDisplay(ctx, env, _word, _typed, cx, wordY);

  // ── Result message ──
  if (_resultMsg && now < _resultMs) {
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    var rmsg = ctx.measureText(_resultMsg);
    ctx.fillText(_resultMsg, cx - rmsg.width / 2, wordY + 50);
  }

  // ── Separator ──
  ctx.setColor('#000000');
  ctx.fillRect(0, env.h - 140, env.w, RULE);

  // ── Player stats ──
  var statsY = env.h - 134;
  var col1 = PAD;
  var col2 = env.w / 2;

  ctx.setFont(FONT.small);
  ctx.setColor('#000000');

  // HP bar
  ctx.fillText('HP', col1, statsY + FONT.small);
  drawHpBar(ctx, col1 + 30, statsY + 2, 180, 14, env.state.hp, env.state.maxHp, '#000000', '#DDDDDD');
  var pHpStr = env.state.hp + '/' + env.state.maxHp;
  var phm = ctx.measureText(pHpStr);
  ctx.fillText(pHpStr, col1 + 30 + 92 - phm.width / 2, statsY + 13);

  // XP bar
  var xpNeeded = xpForLevel(env.state.level);
  ctx.fillText('XP', col1, statsY + FONT.small + 22);
  drawHpBar(ctx, col1 + 30, statsY + 24, 180, 8, env.state.xp, xpNeeded, '#555555', '#EEEEEE');

  ctx.fillText('Lv ' + env.state.level, col2, statsY + FONT.small);
  ctx.fillText('ATK ' + env.state.atk, col2, statsY + FONT.small + 22);
  ctx.fillText('Gold ' + env.state.gold, col2 + 90, statsY + FONT.small);

  var wpm = calcWpm();
  var acc = calcAccuracy();
  ctx.fillText('WPM:' + wpm + ' Acc:' + acc + '%', col1, statsY + FONT.small + 44);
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

  var btnY = y + 80;
  for (var i = 0; i < _shopOptions.length; i++) {
    var opt = _shopOptions[i];
    var label = opt.label;
    if (opt.cost > 0) label += ' (' + opt.cost + 'g)';
    var opts = opt.available ? {filled: opt.id === 'skip'} : {};
    drawButton(ctx, env, label, PAD, btnY, env.w - PAD * 2, 46, 'shop_' + opt.id, opts);
    if (!opt.available) {
      // Draw X over unavailable
      ctx.setColor('#AAAAAA');
      ctx.setFont(FONT.small);
      ctx.fillText('(need ' + opt.cost + 'g)', env.w - PAD - 70, btnY + 28);
    }
    btnY += 56;
  }

  // Player stats recap
  ctx.setColor('#000000');
  ctx.fillRect(0, env.h - 80, env.w, RULE);
  ctx.setFont(FONT.small);
  ctx.fillText('HP: ' + env.state.hp + '/' + env.state.maxHp + '  ATK: ' + env.state.atk + '  Lv: ' + env.state.level, PAD, env.h - 55);
  ctx.fillText('WPM: ' + calcWpm() + '  Accuracy: ' + calcAccuracy() + '%', PAD, env.h - 30);
}

function renderDead(ctx, env) {
  ctx.clear('#FFFFFF');
  var cx = env.w / 2;

  ctx.setFont(36);
  ctx.setColor('#000000');
  var dm = ctx.measureText('YOU DIED');
  ctx.fillText('YOU DIED', cx - dm.width / 2, 140);

  ctx.fillRect(cx - 100, 150, 200, 3);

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

export default {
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

  render: function(ctx, env) {
    // ── Input handling ──
    var key = env.input.key;
    var now = Date.now();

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
      renderTitle(ctx, env);
      return;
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
      renderDead(ctx, env);
      return;
    }

    if (env.state.screen === 'shop') {
      if (handleBack(env)) { return; }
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
      renderShop(ctx, env);
      return;
    }

    // ── Combat screen ──
    if (env.state.screen === 'combat') {
      if (!_enemy) {
        spawnNextEnemy(env);
        if (env.state.screen !== 'combat') {
          // switched to shop
          renderShop(ctx, env);
          return;
        }
      }

      // Enemy attack timer
      if (_enemy && now - _lastAttackMs >= ATTACK_INTERVAL) {
        _lastAttackMs = now;
        var dmg = _enemy.atk;
        env.state.hp -= dmg;
        showResult('Enemy hits for ' + dmg + '!', 1500);
        env.vibrate(100);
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

      // Keyboard typing
      if (key && _enemy && env.state.screen === 'combat') {
        if (key === 'Backspace') {
          if (_typed.length > 0) {
            _typed = _typed.slice(0, _typed.length - 1);
          }
        } else if (key === 'Escape') {
          env.state.screen = 'title';
          _enemy = null;
          renderTitle(ctx, env);
          return;
        } else if (key.length === 1 || env.input.text) {
          var ch = env.input.text || key;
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
                env.vibrate(30);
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
              env.vibrate(60);
              showResult('X', 500);
            }
          }
        }
      }

      renderCombat(ctx, env);
    }
  },

  icon: function(ctx, env) {
    ctx.clear('#FFFFFF');
    var cx = env.w / 2;
    var cy = env.h / 2;
    ctx.setFont(18);
    ctx.setColor('#000000');
    var m = ctx.measureText('TYPE');
    ctx.fillText('TYPE', cx - m.width / 2, cy - 6);
    // Sword underline
    ctx.fillRect(cx - m.width / 2 - 4, cy + 4, m.width + 8, 3);
    ctx.fillRect(cx + m.width / 2 + 2, cy - 6, 3, 16);
    ctx.fillRect(cx + m.width / 2 - 4, cy + 1, 14, 3);
  },

  destroy: function(env) {
    _enemy = null;
    _waveEnemies = [];
    _shopOptions = null;
  }
};
