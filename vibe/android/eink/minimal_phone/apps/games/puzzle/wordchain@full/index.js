// Word Chain / Word Ladder puzzle game
// Player changes one letter at a time to reach the target word

var DICT3 = [
  'act','age','ago','aid','aim','air','ale','all','ant','ape','apt','arc','are','ark','arm','art','ask','ate','awe',
  'axe','aye','bad','bag','ban','bar','bat','bay','bed','bet','bid','big','bit','bog','bow','boy','bud','bug','bun',
  'bus','but','buy','cab','can','cap','car','cat','cob','cod','cog','cop','cot','cow','cry','cub','cup','cut','dab',
  'dam','den','dew','did','dig','dim','dip','dot','dry','dub','dug','dun','dye','ear','eat','egg','ego','elf','elk',
  'elm','end','era','eve','ewe','eye','fad','fan','fat','fax','fee','fen','few','fig','fin','fit','fix','fly','fog',
  'foe','for','fox','fry','fun','fur','gag','gap','gas','gel','gem','get','gin','gnu','god','got','gum','gun','gut',
  'guy','gym','had','hag','ham','has','hat','hay','hem','hen','her','hew','hid','him','hip','his','hit','hob','hoe',
  'hog','hop','hot','how','hub','hug','hum','hut','ice','ill','imp','ink','inn','ion','ivy','jab','jag','jam','jar',
  'jaw','jet','jig','job','jog','jot','joy','jug','jut','keg','kid','kin','kit','lab','lag','lap','law','lax','lay',
  'lea','led','leg','let','lid','lip','lit','log','lot','low','lug','mad','man','map','mat','maw','men','met','mob',
  'mod','mop','mud','mug','nag','nap','nit','nob','nod','nor','not','nun','oak','oar','odd','oil','old','one','opt',
  'orb','ore','our','out','own','pad','pal','pan','pap','par','pat','paw','pay','pea','peg','pen','pet','pie','pig',
  'pin','pit','pod','pop','pot','pow','pro','pub','pun','pup','put','rag','ram','ran','rap','rat','raw','ray','red',
  'ref','rep','rid','rig','rim','rip','rob','rod','rot','row','rub','rug','rum','run','rut','sad','sag','sap','sat',
  'saw','say','set','sew','shy','sin','sip','sir','sit','six','sob','sod','son','sot','sow','spa','spy','sub','sue',
  'sum','sun','tab','tan','tap','tar','tax','ten','the','tie','tin','tip','toe','ton','too','top','toy','try','tub',
  'tug','two','urn','use','van','vat','via','vow','wad','war','was','wax','web','wed','wet','who','wig','win','wit',
  'woe','wok','won','woo','yak','yam','yap','yew','yen','yet','yew','you','zap','zen','zip','zoo'
];

var DICT4 = [
  'able','ache','acid','aged','also','alto','arch','area','arms','army','arts','aunt','auto',
  'babe','back','bail','bait','bake','bald','ball','band','bank','barn','base','bash','bath','bead','beam','bean',
  'bear','beat','been','belt','bend','best','bill','bind','bird','bite','bled','blew','blob','blot','blow','blue',
  'blur','boar','boat','bold','bolt','bond','bone','bore','born','boss','both','bout','brag','bred','brew','brim',
  'buck','bulk','bull','bump','burn','burp','buzz','cage','cake','calf','call','calm','came','camp','cane','cape',
  'card','care','carl','carp','cart','case','cash','cast','cave','cell','chad','chai','chat','chew','chip','chop',
  'cite','clam','clap','claw','clay','clip','clot','club','clue','coal','coat','code','coil','coin','cold','colt',
  'come','cone','cook','cool','cord','core','cork','corn','cost','coup','cove','crab','crew','crop','crow','cube',
  'curl','damp','dare','dark','dart','dash','data','date','dawn','days','dead','deaf','deal','dean','dear','debt',
  'deck','deed','deer','deft','deli','deny','desk','dew','diet','dine','dire','dirt','dish','disk','dock','dole',
  'dome','done','door','dorm','dose','dote','dove','down','drag','draw','drew','drip','drop','drug','drum','dual',
  'duck','dull','dump','dunk','dust','duty','each','earl','earn','ease','east','edge','emit','even','evil','exam',
  'face','fact','fade','fail','fair','fall','fame','fang','fare','farm','fast','fate','fawn','fear','feat','feed',
  'feel','feet','fell','felt','fend','fern','fife','file','fill','film','find','fine','fire','firm','fish','fist',
  'five','flag','flan','flat','flaw','flea','flew','flip','flit','flow','foam','fold','folk','fond','font','food',
  'fool','foot','ford','fore','fork','form','fort','foul','four','fowl','free','frog','from','fuel','full','fume',
  'fund','fury','fuse','gale','game','gang','gave','gear','gild','give','glad','glee','glen','glob','glow','glue',
  'gnat','gnaw','goal','goat','goes','gold','gone','good','goop','gore','gown','grab','gram','gray','grew','grid',
  'grim','grin','grip','grit','grow','gulf','gull','gust','guts','hack','hail','hair','half','hall','halt','hand',
  'hang','hard','hare','hark','harm','harp','haul','have','hawk','head','heal','heap','hear','heat','heel','held',
  'helm','help','herb','here','hero','hide','high','hill','hilt','hint','hire','hold','hole','home','hood','hoof',
  'hook','hope','horn','hose','host','hour','howl','hull','hump','hung','hunt','hurl','hurt','husk','hymn',
  'icon','idea','idle','inch','into','iris','iron','isle',
  'jack','jade','jail','jake','jane','jaws','jerk','jest','join','joke','jolt','jump','junk','just',
  'keen','keep','kelp','kick','kill','kind','king','knit','knob','knot','know',
  'lack','laid','lake','lame','lamp','land','lane','lard','lark','lash','last','late','laud','lawn','leaf','leak',
  'lean','leap','left','lend','lens','lent','lick','life','lift','like','lime','limp','line','link','lion','list',
  'live','load','loaf','loan','lock','loft','lone','long','loom','loop','lore','lose','loss','lost','loud','love',
  'luck','lull','lump','lung','lure','lurk','lute',
  'made','mail','main','make','male','mall','malt','mane','mare','mark','mash','mask','mast','mate','math','maze',
  'mead','meal','mean','meat','meet','melt','memo','menu','mere','mesh','mild','mile','milk','mill','mime','mind',
  'mine','mint','mire','mist','mode','mole','molt','mope','more','most','moth','move','muck','mule','mull','muse',
  'musk','must','mute',
  'nail','name','nape','nave','near','neat','neck','need','nest','news','next','nice','nick','nine','node','note',
  'noun','nude','null',
  'oath','oboe','once','only','open','oven','over','owed','oxen',
  'pace','pack','page','paid','pain','pair','pale','palm','pane','park','part','pass','past','path','pave','peak',
  'peal','pear','peel','peen','peer','pelt','perm','pick','pier','pile','pill','pine','pink','pipe','plan','plat',
  'play','plod','plot','plow','plug','plus','poem','poet','pole','poll','pond','poor','pore','port','pose','post',
  'pour','pray','prep','prey','prim','prod','prop','pull','pump','pure','push',
  'rack','rage','raid','rail','rain','rake','ramp','rang','rank','rant','rape','rare','rash','rate','read','real',
  'reap','reed','reef','reel','rely','rend','rent','rest','rice','rich','ride','rife','rift','ring','riot','rise',
  'risk','rite','road','roam','roar','robe','rock','rode','role','roll','roof','room','root','rope','rose','rout',
  'rove','ruin','rule','rump','rune','ruse','rush','rust',
  'safe','sage','sail','sale','salt','same','sand','sane','sang','sank','sash','save','seal','seam','seat','seed',
  'seek','seem','seep','seer','self','sell','send','sent','shed','shin','ship','shoe','shop','shot','show','shut',
  'sick','side','sigh','silk','sill','silo','silt','sing','sink','site','size','skid','skin','skip','slab','slam',
  'slap','slat','slaw','sled','slew','slim','slip','slot','slow','slug','slum','slur','smug','snag','snap','snip',
  'snow','snug','soak','soap','soar','sock','soft','soil','sold','sole','some','song','soon','soot','sore','sort',
  'soul','soup','sour','span','spar','spin','spit','spot','spud','spur','stab','stag','star','stay','stem','step',
  'stew','stir','stop','stow','stub','stun','suck','suit','sulk','sung','sunk','surf','swap','swam','swan','swat',
  'sway','swim','swum',
  'tack','tail','take','tale','tall','tame','tang','tank','tape','tart','task','team','tear','teem','tell','temp',
  'tend','tent','term','than','that','thaw','them','then','they','thick','thin','this','thou','thud','thug','tick',
  'tide','tile','till','tilt','time','tine','tiny','tire','toad','told','toll','tome','tone','tong','tool','tore',
  'torn','toss','tour','town','trap','tray','trim','trip','trod','trot','true','tube','tuck','tuft','tune','turd',
  'turf','turn','tusk','twin','type',
  'ugly','undo','unit','upon','urge','used',
  'vale','vane','vast','veil','vein','very','vest','view','vile','vine','visa','vise','void','vote',
  'wade','wage','wail','wait','wake','wale','walk','wall','wand','want','ward','ware','warn','warp','wart','wave',
  'weak','weal','wean','wear','weed','week','weld','well','went','were','west','whet','whim','whip','whiz','wide',
  'wife','wild','will','wilt','wind','wine','wing','wink','wire','wise','wish','wisp','with','woke','wolf','womb',
  'wood','wool','wore','worm','worn','wove','wrap','wren','writ',
  'yank','yard','yarn','yawn','year','yell','your',
  'zeal','zest','zinc','zone','zoom'
];

// Pre-built puzzles: [start, end, minSteps, difficulty]
// difficulty: 3 = easy (3-letter), 4 = hard (4-letter)
var PUZZLES3 = [
  ['cat','dog',4],['bat','hot',3],['hat','hit',2],['big','bag',2],
  ['red','rod',2],['bed','bad',2],['log','lag',2],['fog','fig',2],
  ['hot','dot',2],['dot','dog',2],['cat','bat',1],['hat','hot',2],
  ['bad','bed',2],['god','rod',2],['hop','top',2],['hip','dip',2],
  ['bug','dug',2],['hug','mug',2],['run','gun',2],['bun','sun',2],
  ['sat','set',2],['sit','bit',2],['map','mat',2],['cap','cup',3],
  ['bar','far',2],['car','jar',2],['pan','pin',3],['can','van',2],
  ['dip','tip',2],['tip','tap',2],['nap','map',2],['bag','ban',2]
];

var PUZZLES4 = [
  ['cold','warm',4],['card','ward',3],['cord','word',2],['word','worm',2],
  ['form','farm',2],['bake','lake',2],['cake','cave',3],['hide','ride',2],
  ['ride','rice',2],['mice','dice',2],['face','lace',2],['lace','race',2],
  ['race','pace',2],['back','rack',2],['rack','rock',2],['rock','lock',2],
  ['lock','lick',2],['kick','sick',2],['pick','pack',2],['pack','rack',2],
  ['hand','band',2],['band','bond',2],['bond','fond',2],['fond','find',3],
  ['find','fine',2],['mine','wine',2],['wine','vine',2],['vine','line',2],
  ['line','lime',2],['time','tide',2],['tide','side',2],['side','hide',2],
  ['bold','cold',2],['told','bold',2],['gold','bold',2],['fold','cold',3],
  ['made','make',2],['lake','late',3],['hate','gate',2],['gate','gale',3],
  ['pale','tale',2],['tale','tile',3],['mile','mild',2],['meld','held',3]
];

function seededRand(seed) {
  var s = seed;
  return function() {
    s = (s * 1664525 + 1013904223) & 0xFFFFFFFF;
    return (s >>> 0) / 4294967296;
  };
}

function dictContains(word) {
  var dict = word.length === 3 ? DICT3 : DICT4;
  for (var i = 0; i < dict.length; i++) {
    if (dict[i] === word) return true;
  }
  return false;
}

function diffCount(a, b) {
  var n = 0;
  for (var i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) n++;
  }
  return n;
}

function getPuzzle(difficulty, index) {
  var puzzles = difficulty === 3 ? PUZZLES3 : PUZZLES4;
  return puzzles[index % puzzles.length];
}

// Letter-cell metrics. Were fixed at 34x38 with a 4px gap for the phone, and
// the surrounding layout hardcoded matching numbers (a 48px label column, a
// 44px row, `len * 36` for a word's width). On the Kindle the cells grew and
// none of those did, so labels sat on top of the letters and rows overlapped.
// One source of truth, used by both the drawing and the layout.
function wordMetrics() {
  var cellW = Math.max(34, Math.round(FONT.section * 1.5));
  var cellH = Math.max(38, Math.round(FONT.section * 1.7));
  return { cellW: cellW, cellH: cellH, gap: Math.max(4, Math.round(cellW * 0.12)) };
}
function wordWidth(len) {
  var m = wordMetrics();
  return len * (m.cellW + m.gap);
}

module.exports = {
  name: 'app.wordchain',
  params: {},

  init: function(env) {
    initState(env, {
      difficulty: 3,
      puzzleIndex: 0,
      start: '',
      target: '',
      chain: [],
      cursor: 0,
      won: false,
      bestScores: {},
      totalPlayed: 0,
      totalWon: 0,
      scroll: 0,
      invalidFlash: 0,
      inputBuf: ''
    });

    if (!env.state.start) {
      this._loadPuzzle(env);
    }
  },

  _loadPuzzle: function(env) {
    var p = getPuzzle(env.state.difficulty, env.state.puzzleIndex);
    env.state.start = p[0];
    env.state.target = p[1];
    env.state.chain = [p[0]];
    env.state.cursor = 0;
    env.state.won = false;
    env.state.scroll = 0;
    env.state.invalidFlash = 0;
    env.state.inputBuf = '';
  },

  // Input lives here; render() is draw-only. Button ids and the keyboard both
  // resolve without any render-computed geometry.
  onInput: function(events, env) {
    var self = this;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = env.input.hit;

      if (hit === 'diff3' && s.difficulty !== 3) {
        s.difficulty = 3; s.puzzleIndex = 0; self._loadPuzzle(env); return true;
      }
      if (hit === 'diff4' && s.difficulty !== 4) {
        s.difficulty = 4; s.puzzleIndex = 0; self._loadPuzzle(env); return true;
      }
      if (hit === 'new_puzzle') {
        var pLen = s.difficulty === 3 ? PUZZLES3.length : PUZZLES4.length;
        s.puzzleIndex = (s.puzzleIndex + Math.floor(Math.random() * (pLen - 1)) + 1) % pLen;
        self._loadPuzzle(env); return true;
      }
      if (hit === 'next_puzzle') {
        if (s.won) {
          var pLen2 = s.difficulty === 3 ? PUZZLES3.length : PUZZLES4.length;
          s.puzzleIndex = (s.puzzleIndex + 1) % pLen2;
        }
        self._loadPuzzle(env); return true;
      }

      self._handleInput(env);
      return true;
    });
  },

  render: function(ctx, env) {
    var s = env.state;
    var W = env.w;
    var H = env.h;

    ctx.clear('#FFFFFF');

    // Header
    var title = 'Word Chain';
    var y = drawHeader(ctx, env, title);

    // Difficulty tabs, sized to their labels -- a flat 120px clipped
    // 'Easy (3)' to 'Ea...' at Kindle font size.
    ctx.setFont(FONT.body);
    var tabW = Math.max(120, buttonWidth(ctx, 'Easy (3)') + GAP);
    var tabH = uiTouchSize(env, 48, { min: 48, max: 84 });
    var tabY = y + GAP;
    var tab3x = PAD;
    var tab4x = PAD + tabW + GAP;

    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Easy (3)', tab3x, tabY, tabW, tabH, 'diff3', {filled: s.difficulty === 3});
    drawButton(ctx, env, 'Hard (4)', tab4x, tabY, tabW, tabH, 'diff4', {filled: s.difficulty === 4});

    // Puzzle info
    var par = getPuzzle(s.difficulty, s.puzzleIndex)[2];
    var puzzleCount = s.difficulty === 3 ? PUZZLES3.length : PUZZLES4.length;
    ctx.setFont(FONT.small);
    var infoText = 'Puzzle ' + (s.puzzleIndex % puzzleCount + 1) + '/' + puzzleCount + '  Par: ' + par;
    // The tabs grow with the font, and on the 420dpi phone they reached far
    // enough right that this line printed straight through 'Hard (4)'. Keep it
    // on the tab row only while it actually fits beside them.
    var infoW = ctx.measureText(infoText).width;
    var infoRoom = W - PAD * 2 - (tab4x + tabW + GAP);
    y = tabY + tabH + GAP * 2;
    if (infoW <= infoRoom) {
      rightText(ctx, infoText, tabY + Math.floor((tabH - FONT.small) / 2), W);
    } else {
      ctx.fillText(infoText, PAD, y);
      y += FONT.small + GAP;
    }

    // Target display
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    ctx.fillText('Goal:', PAD, y);
    var goalX = PAD + ctx.measureText('Goal:').width + GAP;

    this._drawWord(ctx, s.target, goalX, y, s.target.length, -1, false, '#000000');

    // Advance past the letter CELLS, not the text line -- the cells are taller
    // than FONT.body once scaled, so the separator rule cut through them.
    y += wordMetrics().cellH + GAP * 2;

    // Separator
    ctx.setColor('#000000');
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Chain display (scrollable)
    var wm = wordMetrics();
    var labelW = 0;
    ctx.setFont(FONT.small);
    labelW = Math.max(48, ctx.measureText('Start').width + GAP);
    var chainX = PAD + labelW;
    var rowH = wm.cellH + GAP;
    var chainAreaH = Math.max(rowH * 3, H - y - PAD * 2 - FONT.body * 2 - uiTouchSize(env, 48, { min: 48, max: 84 }) - GAP * 6);
    var visibleRows = Math.floor(chainAreaH / rowH);
    var totalRows = s.chain.length + (s.won ? 0 : 1); // +1 for edit row

    // Auto-scroll to bottom
    var maxScroll = Math.max(0, totalRows - visibleRows);
    if (s.scroll > maxScroll) s.scroll = maxScroll;

    var chainStartY = y;

    // Draw chain rows
    for (var i = s.scroll; i < Math.min(s.chain.length, s.scroll + visibleRows); i++) {
      var rowY = chainStartY + (i - s.scroll) * rowH;
      var isFirst = (i === 0);
      var isLast = (i === s.chain.length - 1 && s.won);
      var isCurrentBase = (i === s.chain.length - 1 && !s.won);
      var label = i === 0 ? 'Start' : '' + i;

      // Row number
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      ctx.fillText(label, PAD, rowY + 14);

      // Word
      this._drawWord(ctx, s.chain[i], chainX, rowY + 4, s.chain[i].length, -1, false, '#000000');

      // Check mark if won and last
      if (s.won && i === s.chain.length - 1) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        ctx.fillText('WIN!', chainX + wordWidth(s.chain[i].length) + GAP * 2, rowY + 4);
      }
    }

    // Edit row (current word being modified)
    if (!s.won) {
      var editRowIdx = s.chain.length - 1; // editing last word in chain
      var currentWord = s.chain[s.chain.length - 1];
      var editVisPos = editRowIdx - s.scroll;
      if (editVisPos >= 0 && editVisPos < visibleRows) {
        // already drawn above as plain; redraw edit version
        var editY = chainStartY + editVisPos * rowH;
        // Draw "editing" word with cursor
        ctx.setColor('#FFFFFF');
        ctx.fillRect(chainX, editY + 2, wordWidth(s.chain[0].length) + 8, rowH - 4);
        this._drawWord(ctx, currentWord, chainX, editY + 4, currentWord.length, s.cursor, s.invalidFlash > 0, '#000000');
      }

      // Input row for next word
      var nextVisPos = s.chain.length - s.scroll;
      if (nextVisPos >= 0 && nextVisPos < visibleRows) {
        var nextY = chainStartY + nextVisPos * rowH;
        ctx.setFont(FONT.small);
        ctx.setColor('#000000');
        ctx.fillText('' + s.chain.length, PAD, nextY + 14);
        this._drawNextWord(ctx, s, nextY, chainX);
      }
    }

    y = chainStartY + chainAreaH;

    // Scroll indicator
    if (totalRows > visibleRows) {
      ctx.setColor('#000000');
      var scrollBarH = Math.round(chainAreaH * visibleRows / totalRows);
      var scrollBarY = chainStartY + Math.round(chainAreaH * s.scroll / totalRows);
      ctx.fillRect(W - 8, scrollBarY, 4, scrollBarH);
    }

    // Separator
    ctx.setColor('#000000');
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Move counter
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    var moves = s.chain.length - 1;
    ctx.fillText('Moves: ' + moves + '  Par: ' + par, PAD, y);

    var key = s.difficulty + ':' + (s.puzzleIndex % (s.difficulty === 3 ? PUZZLES3.length : PUZZLES4.length));
    var best = s.bestScores[key];
    if (best !== undefined && best !== null) {
      ctx.setFont(FONT.small);
      ctx.fillText('Best: ' + best, PAD + ctx.measureText('Moves: 00  Par: 0').width + GAP * 2, y + 2);
    }

    y += FONT.body + GAP * 2;

    // Win celebration
    if (s.won) {
      ctx.setFont(FONT.title);
      ctx.setColor('#000000');
      var rating = moves <= par ? 'Perfect!' : (moves <= par + 1 ? 'Great!' : 'Solved!');
      centerText(ctx, rating, y, W);
      y += FONT.title + GAP * 2;
    }

    // Buttons row -- sized to the widest label; a flat 130px clipped
    // 'New Puzzle' to 'Ne...' at Kindle font size.
    ctx.setFont(FONT.body);
    var btnW = Math.max(130, buttonWidth(ctx, 'New Puzzle') + GAP);
    var btnH = uiTouchSize(env, 48, { min: 48, max: 84 });
    var btnY = H - PAD - btnH;

    drawButton(ctx, env, 'New Puzzle', PAD, btnY, btnW, btnH, 'new_puzzle', {});
    drawButton(ctx, env, s.won ? 'Next' : 'Reset', PAD + btnW + GAP, btnY, btnW, btnH, 'next_puzzle', {});

    // Invalid flash overlay
    if (s.invalidFlash > 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Not a valid word', btnY - 24, W);
      s.invalidFlash--;
    }

    // Arrow hint
    if (!s.won) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'A/D or arrow keys to move cursor', H - PAD - btnH - FONT.small - GAP, W);
    }

  },

  _drawWord: function(ctx, word, x, y, len, cursor, flash, color) {
    var m = wordMetrics();
    var cellW = m.cellW, cellH = m.cellH, gap = m.gap;
    var ghost = color === 'ghost';
    for (var i = 0; i < len; i++) {
      var cx = x + i * (cellW + gap);
      var isCursor = (i === cursor);
      if (isCursor) {
        // Cursor: filled black; flash = stippled (looks textured), normal = solid
        if (flash) {
          ctx.setColor('#000000');
          fillStipple(ctx, cx, y, cellW, cellH);
          ctx.strokeRect(cx, y, cellW, cellH);
        } else {
          ctx.setColor('#000000');
          ctx.fillRect(cx, y, cellW, cellH);
        }
        ctx.setColor('#FFFFFF');
      } else {
        ctx.setColor('#000000');
        ctx.strokeRect(cx, y, cellW, cellH);
        if (ghost) {
          fillStipple(ctx, cx + 1, y + 1, cellW - 2, cellH - 2);
          ctx.setColor('#FFFFFF');
        }
      }
      ctx.setFont(FONT.title);
      var ch = word[i] ? word[i].toUpperCase() : ' ';
      var tw = ctx.measureText(ch).width;
      ctx.fillText(ch, cx + Math.floor((cellW - tw) / 2), y + 6);
      ctx.setColor('#000000');
    }
  },

  _drawNextWord: function(ctx, s, y, chainX) {
    // show preview of next word (current word with pending letter)
    var currentWord = s.chain[s.chain.length - 1];
    // Draw ghost/stippled version to show "type here"
    this._drawWord(ctx, currentWord, chainX, y + 4, currentWord.length, s.cursor, false, 'ghost');
  },

  _handleInput: function(env) {
    var s = env.state;
    if (s.won) return;

    var key = env.input.key;
    var text = env.input.text;

    // `if (!key) return` used to sit here, and it made the entire game
    // unplayable on Kindle. The on-screen keyboard -- the only keyboard there
    // -- sets input.text for a letter and leaves input.key unset, so the
    // letter-entry branch below could never be reached, and A/D cursor
    // movement matched on key was dead for the same reason. Arrows set key and
    // were the only thing that worked.
    if (!key && !text) return;

    var wordLen = s.chain[0].length;
    var currentWord = s.chain[s.chain.length - 1];

    // Cursor movement
    if (key === 'ArrowLeft' || text === 'a') {
      s.cursor = Math.max(0, s.cursor - 1);
      return;
    }
    if (key === 'ArrowRight' || text === 'd') {
      s.cursor = Math.min(wordLen - 1, s.cursor + 1);
      return;
    }

    // Scroll
    if (key === 'ArrowUp') {
      s.scroll = Math.max(0, s.scroll - 1);
      return;
    }
    if (key === 'ArrowDown') {
      var pLen = s.difficulty === 3 ? PUZZLES3.length : PUZZLES4.length;
      var totalRows = s.chain.length + 1;
      var maxScroll = Math.max(0, totalRows - 7);
      s.scroll = Math.min(maxScroll, s.scroll + 1);
      return;
    }

    // Letter input
    if (text && text.length === 1 && text >= 'a' && text <= 'z') {
      var newWord = currentWord.substring(0, s.cursor) + text + currentWord.substring(s.cursor + 1);

      // Typing the letter that is already under the cursor is a no-op, not a
      // move. The comment below assumed a cursor edit always changes the word;
      // it doesn't, and without this the same word gets appended to the chain
      // again ('cat' -> 'cat'). Unreachable until letter input started working.
      if (newWord === currentWord) return;

      // Must differ from current by exactly 1 letter (already guaranteed by cursor edit)
      // Must be a valid word
      if (!dictContains(newWord)) {
        s.invalidFlash = 6;
        env.vibrate(30);
        return;
      }

      // Must not repeat a word in chain
      var repeated = false;
      for (var i = 0; i < s.chain.length - 1; i++) {
        if (s.chain[i] === newWord) { repeated = true; break; }
      }
      if (repeated) {
        s.invalidFlash = 6;
        env.vibrate(30);
        return;
      }

      // Check if reached target
      if (newWord === s.target) {
        s.won = true;
        env.vibrate(200);
        s.totalWon++;
        s.totalPlayed++;
        var moves = s.chain.length - 1;
        var puzzleLen = s.difficulty === 3 ? PUZZLES3.length : PUZZLES4.length;
        var pKey = s.difficulty + ':' + (s.puzzleIndex % puzzleLen);
        if (s.bestScores[pKey] === undefined || s.bestScores[pKey] === null || moves < s.bestScores[pKey]) {
          s.bestScores[pKey] = moves;
        }
        return;
      }

      // Advance: push new step
      s.chain.push(newWord);
      // Keep cursor at same position for next edit
      // Auto-scroll to show latest
      var totalRows2 = s.chain.length + 1;
      var visRows = 7;
      var maxScroll2 = Math.max(0, totalRows2 - visRows);
      if (s.scroll < maxScroll2) s.scroll = maxScroll2;
      return;
    }

    // Backspace: undo last step
    if (key === 'Backspace') {
      if (s.chain.length > 1) {
        s.chain.pop();
        s.cursor = Math.min(s.cursor, wordLen - 1);
      }
      return;
    }
  },

  destroy: function(env) {}
};
