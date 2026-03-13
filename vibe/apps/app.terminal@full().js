// Terminal emulator app
// SYM key = modifier for Ctrl combos and arrow keys (vim-style HJKL)

var CTRL_MAP = {
    c: 'c', d: 'd', z: 'z', l: 'l',
    a: 'a', e: 'e', r: 'r', u: 'u',
    w: 'w', k: 'k', p: 'p', n: 'n',
};

var NAV_MAP = {
    h: 'left', j: 'down', k: 'up', l: 'right',
    u: 'pgup', m: 'pgdown',
};

// SYM + key → insert character (for chars missing from keyboard)
// Avoid keys already in NAV_MAP (hjklum) or CTRL_MAP (cdzlaeruwkpn)
var CHAR_MAP = {
    '.': '/', 'i': '|', 't': '~', 'b': '\\', 'g': '`',
    'x': '(', 'q': ')', 'f': '[', 's': ']', 'o': '{', 'y': '}',
};

// URL pattern for detecting links in terminal output
var URL_REGEX = /https?:\/\/[^\s\x00-\x1f"'<>()]+/g;

function findUrls(screen) {
    if (!screen) return [];
    // Join all lines to find URLs that wrap across terminal lines
    var full = '';
    for (var r = 0; r < screen.rows; r++) {
        var line = screen.lines[r] || '';
        // If line fills full width, it likely wraps — join without separator
        if (line.length >= screen.cols - 1) {
            full += line;
        } else {
            full += line + ' ';
        }
    }
    var urls = [];
    var match;
    URL_REGEX.lastIndex = 0;
    while ((match = URL_REGEX.exec(full)) !== null) {
        urls.push(match[0]);
    }
    return urls;
}

var VIBE_PREFIX = '/data/data/com.vibe.os/files/usr';
var BASH_PATH = VIBE_PREFIX + '/bin/bash';
var BOOTSTRAP_SD = '/sdcard/vibe/bootstrap-aarch64.tar.gz';
var TERM_FONT = 18;

function drawTermLines(ctx, env, x, y, w, h) {
    var screen = env.termGetLines();
    if (!screen) return;

    ctx.setFont(TERM_FONT, 'mono');
    var m = ctx.measureText('M');
    var cellW = m.width;
    var cellH = m.height + 4;

    // Compute cols/rows from available space
    var cols = Math.floor(w / cellW);
    var rows = Math.floor(h / cellH);
    if (cols < 1) cols = 1;
    if (rows < 1) rows = 1;

    // Resize PTY if dimensions changed
    if (cols !== screen.cols || rows !== screen.rows) {
        env.termResize(cols, rows);
        return; // re-render next frame with new size
    }

    var ATTR_BOLD = 1;
    var ATTR_INVERSE = 2;
    var ATTR_DIM = 4;
    var drawRows = Math.min(screen.rows, rows);

    for (var r = 0; r < drawRows; r++) {
        var line = screen.lines[r] || '';
        var ly = y + r * cellH;
        var rowAttrs = screen.attrs[r];
        var isCursorRow = screen.cursorVisible && screen.cursorRow === r && !screen.scrolled;

        // Draw cursor background (only when cursor is visible)
        if (isCursorRow) {
            ctx.fillRect(x + screen.cursorCol * cellW, ly, cellW, cellH);
        }

        // Draw inverse attribute backgrounds
        if (rowAttrs) {
            for (var c = 0; c < cols; c++) {
                if (rowAttrs[c] & ATTR_INVERSE) {
                    ctx.fillRect(x + c * cellW, ly, cellW, cellH);
                }
            }
        }

        // Render char-by-char for proper monospace grid alignment
        for (var c = 0; c < line.length && c < cols; c++) {
            var ch = line[c];
            var isInverse = rowAttrs && (rowAttrs[c] & ATTR_INVERSE);
            var isCursor = isCursorRow && c === screen.cursorCol;
            if (ch === ' ' && !isInverse && !isCursor) continue;
            if (isInverse || isCursor) ctx.setColor('#FFFFFF');
            ctx.fillText(ch, x + c * cellW, ly);
            if (isInverse || isCursor) ctx.setColor('#000000');
        }
    }
}

function drawSetupScreen(ctx, env) {
    var key = env.input.key;
    if (handleBack(env)) return;

    var y = drawHeader(ctx, env, 'Terminal Setup');
    var W = env.w;
    var bw = W - PAD * 2;

    y += GAP;
    ctx.setFont(FONT.body);
    centerText(ctx, 'Shell environment not found.', y, W); y += 28;
    centerText(ctx, 'Install ~80MB of tools:', y, W); y += 28;
    ctx.setFont(FONT.small);
    centerText(ctx, 'bash, git, node, claude-code', y, W); y += 40;

    // Option 1: SD card
    drawButton(ctx, env, '1. Install from SD card', PAD, y, bw, 50, 'btn_sd');
    y += 58;
    ctx.setFont(FONT.small);
    centerText(ctx, 'adb push bootstrap-aarch64.tar.gz /sdcard/vibe/', y, W);
    y += 40;

    // Option 2: Basic shell
    drawButton(ctx, env, '2. Use basic shell (sh)', PAD, y, bw, 50, 'btn_sh');
    y += 58;
    ctx.setFont(FONT.small);
    centerText(ctx, 'No git, node, or claude', y, W);

    // Handle input
    if (env.input.hit === 'btn_sd' || key === '1') {
        env.state.setupMode = 'extracting';
        return;
    }
    if (env.input.hit === 'btn_sh' || key === '2') {
        env.state.setupMode = 'skip';
        return;
    }
}

function drawExtractingScreen(ctx, env) {
    if (handleBack(env)) {
        env.termKill();
        env.state.setupMode = 'setup';
        env.state.extractStarted = false;
        return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Installing...');

    if (!env.state.extractStarted) {
        env.termStart('/system/bin/sh');
        env.state.extractStarted = true;
        var TERMUX_PREFIX = '/data/data/com.termux/files';
        var VIBE_FILES = '/data/data/com.vibe.os/files';
        var cmds = [
            'echo "=== Extracting bootstrap ==="',
            'if [ ! -f ' + BOOTSTRAP_SD + ' ]; then echo "ERROR: ' + BOOTSTRAP_SD + ' not found"; echo "Run: adb push build/bootstrap-aarch64.tar.gz /sdcard/vibe/"; exit 1; fi',
            'mkdir -p ' + VIBE_PREFIX,
            'cd ' + VIBE_PREFIX,
            'tar xzf ' + BOOTSTRAP_SD + ' 2>&1',
            'ln -sf ' + VIBE_FILES + ' ' + TERMUX_PREFIX + ' 2>/dev/null || echo "WARN: symlink failed (ok if already exists)"',
            'chmod -R 755 ' + VIBE_PREFIX + '/bin ' + VIBE_PREFIX + '/lib 2>/dev/null',
            'if [ -f ' + BASH_PATH + ' ]; then echo "=== BOOTSTRAP OK ==="; else echo "=== BOOTSTRAP FAIL ==="; fi',
        ];
        for (var i = 0; i < cmds.length; i++) {
            env.termWrite(cmds[i] + '\r');
        }
        env.timer(500);
    }

    // Show terminal output
    var statusH = 30;
    drawTermLines(ctx, env, PAD, y, env.w - PAD * 2, env.h - y - statusH);

    ctx.setFont(FONT.small);
    centerText(ctx, 'Press Enter when done', env.h - statusH + GAP, env.w);

    if (env.input.key === 'Enter') {
        env.termKill();
        env.state.setupMode = 'done';
        env.state.started = false;
        env.state.extractStarted = false;
    }
}

export default {
    init(env) {
        initState(env, {
            lastEsc: 0,
            setupMode: null,
            lastUrl: null,
            lastOpenedUrl: null,
        });
        env.state.started = false;
        env.state.extractStarted = false;
        env.state.setupMode = null;
    },

    render(ctx, env) {
        var key = env.input.key;
        var text = env.input.text;

        // --- Bootstrap detection ---
        if (env.state.setupMode === null) {
            if (env.fileExists(BASH_PATH)) {
                env.state.setupMode = 'done';
            } else {
                env.state.setupMode = 'setup';
            }
        }

        if (env.state.setupMode === 'setup') {
            drawSetupScreen(ctx, env);
            return;
        }

        if (env.state.setupMode === 'extracting') {
            drawExtractingScreen(ctx, env);
            return;
        }

        // --- Back handling: double-tap Escape or Back button ---
        if (key === 'Escape') {
            var now = Date.now();
            if (now - env.state.lastEsc < 400) {
                env.back();
                return;
            }
            env.state.lastEsc = now;
            env.termWrite('\x1b');
        }
        if (env.input.hit === 'back_btn' || key === 'Back') {
            env.back();
            return;
        }

        // Start terminal on first render
        if (!env.state.started) {
            var shell = (env.state.setupMode === 'skip') ? '/system/bin/sh' : BASH_PATH;
            env.termStart(shell);
            env.state.started = true;
            env.timer(100);
        }

        // Check if terminal process died
        if (env.state.started && !env.termAlive()) {
            ctx.clear('#FFFFFF');
            ctx.setColor('#000000');
            var y = drawHeader(ctx, env, 'Terminal');
            ctx.setFont(FONT.body);
            centerText(ctx, '[process exited]', y + 40, env.w);
            centerText(ctx, 'Press Enter to restart', y + 70, env.w);
            if (key === 'Enter') {
                env.termStart('/system/bin/sh');
                env.state.started = true;
            }
            return;
        }

        // --- Input handling ---
        var sym = env.input.sym;

        if (sym && key && key !== 'Sym') {
            var lower = key.toLowerCase();
            if (lower === 'v') {
                // SYM+V = paste from clipboard, fallback to file
                var clip = env.clipboard.get();
                if (!clip) clip = env.fs.read('clipboard.txt');
                if (clip) {
                    clip = clip.replace(/\n$/, ''); // trim trailing newline
                    env.termWrite(clip);
                }
            } else if (lower === ' ') {
                env.termKey('tab');
            } else if (NAV_MAP[lower]) {
                env.termKey(NAV_MAP[lower]);
            } else if (CHAR_MAP[lower]) {
                env.termWrite(CHAR_MAP[lower]);
            } else if (CTRL_MAP[lower]) {
                env.termCtrl(CTRL_MAP[lower]);
            }
        } else if (key === 'Enter') {
            env.termWrite('\r');
        } else if (key === 'Backspace') {
            env.termWrite('\x7f');
        } else if (text && !sym) {
            env.termWrite(text);
        }

        // Swipe for scrollback
        if (env.input.swipe && env.input.swipe.active) {
            if (env.input.swipe.dir === 'down') env.termScroll(5);
            if (env.input.swipe.dir === 'up') env.termScroll(-5);
        }

        // --- Render ---
        ctx.clear('#FFFFFF');
        ctx.setColor('#000000');

        var termY = drawHeader(ctx, env, 'Terminal');
        var statusH = FONT.small + GAP;
        var termH = env.h - termY - statusH;

        drawTermLines(ctx, env, PAD, termY, env.w - PAD * 2, termH);

        // Detect URLs in terminal output — auto-open OAuth URLs
        var screen = env.termGetLines();
        var urls = findUrls(screen);
        if (urls.length > 0) {
            var lastUrl = urls[urls.length - 1];
            // Auto-open OAuth/auth URLs (only once per URL)
            if (lastUrl !== env.state.lastOpenedUrl &&
                (lastUrl.indexOf('/oauth') >= 0 || lastUrl.indexOf('/login') >= 0 ||
                 lastUrl.indexOf('/authorize') >= 0 || lastUrl.indexOf('/auth') >= 0)) {
                env.openUrl(lastUrl);
                env.state.lastOpenedUrl = lastUrl;
                env.log('Auto-opened auth URL: ' + lastUrl);
            }
            env.state.lastUrl = lastUrl;
        }

        // Status bar
        ctx.setFont(FONT.small);
        var status = 'SYM+V=paste .=/ I=| T=~ C=^C HJKL=arrows';
        centerText(ctx, status, env.h - statusH + 2, env.w);
    },

    destroy(env) {
        env.termKill();
    }
};
