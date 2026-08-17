// Pre-populated state fixtures for testbed rendering
// Makes apps render with realistic content instead of empty screens

export default {
  "app.alarm@full()": {
    alarms: [
      { hour: 7, minute: 30, label: "Wake up", enabled: true, days: [1,2,3,4,5] },
      { hour: 8, minute: 45, label: "Standup", enabled: true, days: [1,2,3,4,5] },
      { hour: 22, minute: 0, label: "Wind down", enabled: false, days: [] },
    ],
    adding: false, editHour: "08", editMinute: "00", editField: "hour", scrollY: 0
  },

  "app.contacts@full()": {
    contacts: [
      { name: "Alice Chen", phone: "555-0101", email: "alice@mail.com" },
      { name: "Bob Martinez", phone: "555-0202", email: "bob@work.co" },
      { name: "Carol Kim", phone: "555-0303", email: "carol@dev.io" },
      { name: "Dave Wilson", phone: "555-0404", email: "" },
      { name: "Eve Johnson", phone: "555-0505", email: "eve@lab.org" },
    ],
    selected: -1, scrollY: 0, searchBuf: "", mode: "list",
    addBuf: { name: "", phone: "", email: "", field: 0 }
  },

  "app.habits@full()": {
    habits: [
      { name: "Exercise", days: {"2026-03-10": true, "2026-03-11": true, "2026-03-13": true} },
      { name: "Read 30min", days: {"2026-03-10": true, "2026-03-11": true, "2026-03-12": true, "2026-03-13": true} },
      { name: "Meditate", days: {"2026-03-11": true, "2026-03-13": true} },
      { name: "No sugar", days: {"2026-03-10": true, "2026-03-12": true} },
    ],
    inputText: "", inputFocused: false, scroll: 0
  },

  "input.todos.checklist@medium+checkboxes(title~str)": {
    items: [
      { text: "Buy groceries", done: true },
      { text: "Fix testbed fixtures", done: false },
      { text: "Review PR #42", done: false },
      { text: "Call dentist", done: true },
      { text: "Deploy v2.1", done: false },
    ],
    inputBuf: "", scrollY: 0
  },

  "input.notes.editor@full+markdown+autosave(title~str)": {
    notes: [
      { id: 1, title: "Meeting notes", body: "Discussed roadmap priorities\n- Widget system v2\n- E-ink optimizations\n- Keyboard shortcuts", modified: 1710300000000 },
      { id: 2, title: "Shopping list", body: "Milk, bread, eggs, coffee", modified: 1710290000000 },
      { id: 3, title: "Ideas", body: "Add calculator history\nMorse code trainer\nPomodoro stats", modified: 1710280000000 },
    ],
    query: "", view: "list", editId: null, lines: null,
    cursorLine: 0, cursorCol: 0, scrollY: 0, listScroll: 0, nextId: 4,
    selActive: false, selStartLine: 0, selStartCol: 0, selEndLine: 0, selEndCol: 0,
    selAnchorLine: 0, selAnchorCol: 0, selAnchorEndCol: 0
  },

  "app.reader@full()": {
    mode: "library", currentFile: null, page: 0, fontSize: 18,
    books: [
      { name: "Walden", path: "walden.txt" },
      { name: "Meditations", path: "meditations.txt" },
      { name: "The Art of War", path: "art-of-war.txt" },
    ],
    content: null, scrollY: 0
  },

  "app.dictionary@full()": {
    query: "serendipity",
    selected: null,
    history: ["ephemeral", "ubiquitous", "pragmatic", "serendipity"],
    scroll: 0
  },

  "app.calendar@full()": {
    viewYear: 2026, viewMonth: 2, selectedDay: 13,
    events: {
      "2026-3-13": ["Team standup", "Dentist 2pm"],
      "2026-3-15": ["Birthday party"],
      "2026-3-20": ["Deploy v2.1"],
    },
    addingEvent: false, eventText: ""
  },

  "app.stopwatch@full()": {
    elapsed: 754320,  // 12:34.32
    running: false,
    laps: [215000, 189000, 201000, 149320],
    lapScrollY: 0, startedAt: null
  },

  "app.clock@full()": {
    tab: 0,
    zones: [
      { city: "Tokyo", offset: 9 },
      { city: "London", offset: 0 },
      { city: "New York", offset: -5 },
    ],
    addingZone: false, zoneScroll: 0, zoneListScroll: 0,
    alarms: [], alarmAdding: false, alarmEditH: "08", alarmEditM: "00", alarmEditField: "hour", alarmScroll: 0,
    timerEditH: "00", timerEditM: "05", timerEditS: "00", timerEditField: "m",
    timerRemaining: 0, timerTotal: 0, timerRunning: false, timerLastTick: null,
    pomoDuration: 25, pomoRemaining: 1500, pomoRunning: false, pomoCompleted: 0, pomoSessions: 4, pomoLastTick: null
  },

  "app.converter@full()": {
    catIdx: 0, fromIdx: 0, toIdx: 1, input: "42"
  },

  "app.keydebug@full()": {
    events: [
      'key="a" code=29 text: "a"',
      'key="Enter" code=66 text: "\\n"',
      'key="w" code=51 text: "1" [Alt]',
      'key="Backspace" code=67 text: null',
    ]
  },

  "app.chess@full()": {
    // After 1.e4 e5 2.Nf3 Nc6
    // row0=rank8(black), row7=rank1(white). 0=empty,1-6=white PNBRQK,7-12=black pnbrqk
    board: [
      10, 8, 9,11,12, 9, 0,10,  // row0/rank8: bR bN bB bQ bK bB __ bR
       7, 7, 7, 7, 0, 7, 7, 7,  // row1/rank7: black pawns (e7 empty)
       0, 0, 8, 0, 0, 0, 0, 0,  // row2/rank6: bN on c6
       0, 0, 0, 0, 7, 0, 0, 0,  // row3/rank5: bP on e5
       0, 0, 0, 0, 1, 0, 0, 0,  // row4/rank4: wP on e4
       0, 0, 0, 0, 0, 2, 0, 0,  // row5/rank3: wN on f3
       1, 1, 1, 1, 0, 1, 1, 1,  // row6/rank2: white pawns (e2 empty)
       4, 0, 3, 5, 6, 3, 0, 4,  // row7/rank1: wR __ wB wQ wK wB __ wR
    ],
    whiteTurn: true, epSq: -1, castleRights: [true, true, true, true],
    selected: -1, status: "White to move", gameOver: false, result: "",
    whiteCaps: [], blackCaps: [], inputBuf: "", lastMove: [52, 36],
    moveCount: 4, playerWhite: true, aiColor: false, thinking: false, message: ""
  },

  "app.roguelike@full()": {
    newgame: false, dead: false, won: false,
    pc: 5, pr: 5, hp: 16, maxHp: 20, atk: 5, def: 2,
    level: 3, xp: 45, gold: 12, dungeon: 2, score: 230,
    seed: 12345, msg: "You hit the goblin for 5 damage!", turns: 87
  },

  "app.wordchain@full()": {
    difficulty: 3, puzzleIndex: 5,
    start: "COLD", target: "WARM",
    chain: ["COLD", "CORD", "WORD"],
    cursor: 2, won: false, bestScores: {}, totalPlayed: 12, totalWon: 8,
    scroll: 0, invalidFlash: 0, inputBuf: ""
  },

  "app.typingrpg@full()": {
    __scenarios: [
      { name: "title", state: {
        screen: "title", level: 3, xp: 120,
        hp: 65, maxHp: 80, atk: 14, gold: 45,
        wave: 0, maxWave: 5, highScore: 340
      }},
      { name: "shop", state: {
        screen: "shop", level: 3, xp: 120,
        hp: 45, maxHp: 80, atk: 14, gold: 85,
        wave: 3, maxWave: 5, highScore: 340
      }},
      { name: "dead", state: {
        screen: "dead", level: 5, xp: 280,
        hp: 0, maxHp: 100, atk: 18, gold: 120,
        wave: 5, maxWave: 5, highScore: 520
      }},
    ]
  },

  // Four pages, one stage: the layer engine is what moves them, so each page
  // is its own scenario rather than one frame of whichever page was last open.
  "app.present_lab@full()": {
    __scenarios: [
      { name: "catch", state: {}, after_init: { demoPage: 0, catches: 3 } },
      { name: "shuffle", state: {}, after_init: { demoPage: 1, deckMoves: 2, deckSel: "C" } },
      { name: "storm", state: {}, after_init: { demoPage: 2 } },
      { name: "portal", state: {}, after_init: { demoPage: 3 } },
    ]
  },

  "app.paperciv@full()": {
    __scenarios: [
      { name: "map", state: {} },
      { name: "help", state: {}, after_init: { screen: 'help', helpPage: 0 } },
      { name: "help-units", state: {}, after_init: { screen: 'help', helpPage: 2 } },
    ]
  },

  "app.music@full()": {
    playing: true, trackIndex: 2, progress: 45, scrollY: 0
  },

  "app.battleship@full()": {
    phase: "battle",
    // 10x10 grids: 0=empty, 1=ship
    playerGrid: [
      1,1,1,1,1,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,1,0,0,0,0,0,0,0,
      0,0,1,0,0,1,1,1,0,0,
      0,0,1,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,1,1,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,1,1,1,
      0,0,0,0,0,0,0,0,0,0,
    ],
    playerHits: [
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,2,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,2,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
    ],
    enemyGrid: [
      0,0,0,0,0,0,0,0,0,0,
      0,1,1,1,1,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,1,0,0,0,
      0,0,0,0,0,0,1,0,0,0,
      0,0,0,0,0,0,1,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      1,1,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,1,1,1,1,1,
    ],
    enemyView: [
      0,0,0,0,0,0,0,0,0,0,
      0,1,1,0,0,0,0,0,0,0,
      0,0,0,0,2,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,2,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
      0,0,0,0,0,0,0,0,0,0,
    ],
    coordInput: "", coordMsg: "Your turn - enter coordinates",
    shots: 5, hits: 2, winner: "", rngSeed: 42
  },

  "app.morse@full()": {
    inputText: "HELLO WORLD", morseOutput: ".... . .-.. .-.. ---   .-- --- .-. .-.. -..",
    mode: "encode", scroll: 0
  },

  "app.flashlight@full()": {
    on: true
  },
};
