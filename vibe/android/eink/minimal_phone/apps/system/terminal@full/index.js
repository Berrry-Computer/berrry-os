// Terminal emulator app with swipeable tab pager
// SYM key = modifier for terminal shortcuts

var android = require('./_android.js');

var KEYCODE = {
    A: 29, C: 31, D: 32, E: 33, L: 40,
    N: 42, P: 44, R: 46, U: 49, V: 50,
    W: 51, Z: 54,
    SPACE: 62,
    DIGIT_1: 8, DIGIT_2: 9, DIGIT_3: 10, DIGIT_4: 11
};
var RAW_MODIFIER = {
    COMMAND: 249
};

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
var CHAR_MAP = {
    '.': '/', 'i': '|', 't': '~', 'b': '\\', 'g': '`',
    'x': '(', 'q': ')', 'f': '[', 's': ']', 'o': '{', 'y': '}',
};

var MAX_TABS = 4;

var URL_REGEX = /https?:\/\/[^\s\x00-\x1f"'<>()]+/g;
var pasteSeq = 0;

function normalizeClipboardPaste(text) {
    if (!text) return text;
    return text
        .replace(/\u0000/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\u2028|\u2029/g, '\n');
}

function resolveShortcutKey(key) {
    if (!key) return '';
    return key.toLowerCase();
}

function ctrlCharForKeyCode(keyCode) {
    switch (keyCode) {
        case KEYCODE.A: return 'a';
        case KEYCODE.C: return 'c';
        case KEYCODE.D: return 'd';
        case KEYCODE.E: return 'e';
        case KEYCODE.L: return 'l';
        case KEYCODE.N: return 'n';
        case KEYCODE.P: return 'p';
        case KEYCODE.R: return 'r';
        case KEYCODE.U: return 'u';
        case KEYCODE.W: return 'w';
        case KEYCODE.Z: return 'z';
        default: return '';
    }
}

function findUrls(screen) {
    if (!screen) return [];
    var full = '';
    var pendingUrl = false;
    for (var r = 0; r < screen.rows; r++) {
        var line = screen.lines[r] || '';
        var trimmed = line.replace(/\s+$/, '');

        if (pendingUrl) {
            full += trimmed;
        } else {
            full += trimmed;
        }

        // If a URL-like token reaches the row end, treat the next row as a wrap
        // continuation and avoid inserting a separator that would break the URL.
        var endsWithUrlRun = /https?:\/\/\S*$/.test(trimmed);
        var rowWrapped = trimmed.length >= screen.cols - 1;
        pendingUrl = !!trimmed && (pendingUrl || endsWithUrlRun) && rowWrapped;

        if (!pendingUrl) {
            full += ' ';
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

function openUrl(env, url) {
    if (!url || !env.jni) return;

    var activity = env.jni.getActivity();
    env.jni.callStatic('android/net/Uri', 'parse',
        '(Ljava/lang/String;)Landroid/net/Uri;', [url], function(err, uri) {
            if (err || !uri) return;

            env.jni.findClass('android/content/Intent', function(err, intentCls) {
                if (err || !intentCls) {
                    env.jni.release(uri);
                    return;
                }

                env.jni.newObject(intentCls, '(Ljava/lang/String;Landroid/net/Uri;)V',
                    ['android.intent.action.VIEW', uri], function(err, intent) {
                        env.jni.release(intentCls);
                        env.jni.release(uri);
                        if (err || !intent) return;

                        env.jni.call(intent, 'addFlags', '(I)Landroid/content/Intent;',
                            [0x10000000], function() {
                                env.jni.call(activity, 'startActivity',
                                    '(Landroid/content/Intent;)V', [intent], function(err) {
                                        env.jni.release(intent);
                                        if (err) env.log('openUrl error: ' + err);
                                    });
                            });
                    });
            });
        });
}

var VIBE_PREFIX = '/data/data/com.vibe.os/files/usr';
var BASH_PATH = VIBE_PREFIX + '/bin/bash';
var BUN_PATH = VIBE_PREFIX + '/bin/bun';
var VIBE_SHELL_PATH = VIBE_PREFIX + '/bin/vibe-shell';
var BOOTSTRAP_SD = '/sdcard/berry-os/vibe/bootstrap-aarch64.tar.gz';
var BUN_RUNTIME_TAR = '/sdcard/berry-os/vibe/bun-runtime-vibe.tar.xz';
var TERM_FONT = FONT.body;

function drawTermLines(ctx, env, x, y, w, h, tabId) {
    var screen = env.termGetLines(tabId);
    if (!screen) return;

    ctx.setFont(TERM_FONT, 'mono');
    var m = ctx.measureText('M');
    var cellW = m.width;
    var cellH = m.height + 4;

    var cols = Math.floor(w / cellW);
    var rows = Math.floor(h / cellH);
    if (cols < 1) cols = 1;
    if (rows < 1) rows = 1;

    if (cols !== screen.cols || rows !== screen.rows) {
        env.termResize(cols, rows, tabId);
        return;
    }

    var ATTR_INVERSE = 2;
    var drawRows = Math.min(screen.rows, rows);

    for (var r = 0; r < drawRows; r++) {
        var line = screen.lines[r] || '';
        var ly = y + r * cellH;
        var rowAttrs = screen.attrs[r];
        var isCursorRow = screen.cursorVisible && screen.cursorRow === r && !screen.scrolled;

        if (isCursorRow) {
            ctx.fillRect(x + screen.cursorCol * cellW, ly, cellW, cellH);
        }

        if (rowAttrs) {
            for (var c = 0; c < cols; c++) {
                if (rowAttrs[c] & ATTR_INVERSE) {
                    ctx.fillRect(x + c * cellW, ly, cellW, cellH);
                }
            }
        }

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

// Count how many tabs are open (alive)
function tabCount(env) {
    var n = 0;
    for (var i = 0; i < MAX_TABS; i++) {
        if (env.termAlive(i)) n = i + 1;
    }
    return Math.max(n, 1);
}

function drawPageDots(ctx, env, y, active, total) {
    var dotR = 4;
    var dotGap = 16;
    var totalW = total * dotGap;
    var startX = Math.floor((env.w - totalW) / 2) + dotGap / 2;

    for (var i = 0; i < total; i++) {
        var cx = startX + i * dotGap;
        if (i === active) {
            ctx.fillCircle(cx, y, dotR);
        } else {
            ctx.drawCircle(cx, y, dotR);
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

    drawButton(ctx, env, '1. Install from SD card', PAD, y, bw, 50, 'btn_sd');
    y += 58;
    ctx.setFont(FONT.small);
    centerText(ctx, 'adb push bootstrap-aarch64.tar.gz /sdcard/berry-os/vibe/', y, W);
    y += 40;

    drawButton(ctx, env, '2. Use basic shell (sh)', PAD, y, bw, 50, 'btn_sh');
    y += 58;
    ctx.setFont(FONT.small);
    centerText(ctx, 'No git, node, or claude', y, W);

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
        env.termKill(0);
        env.state.setupMode = 'setup';
        env.state.extractStarted = false;
        return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Installing...');

    if (!env.state.extractStarted) {
        // Prefer vibe-os bash (accepts --rcfile from terminal.c). Fall back to
        // /system/bin/sh for first-time install when bash doesn't exist yet.
        env.termStart(env.fileExists(BASH_PATH) ? BASH_PATH : '/system/bin/sh', 0);
        env.state.extractStarted = true;
        var TERMUX_PREFIX = '/data/data/com.termux/files';
        var VIBE_FILES = '/data/data/com.vibe.os/files';
        var cmds = [
            'echo "=== Extracting bootstrap ==="',
            'if [ ! -f ' + BOOTSTRAP_SD + ' ]; then echo "ERROR: ' + BOOTSTRAP_SD + ' not found"; echo "Run: adb push build/bootstrap-aarch64.tar.gz /sdcard/berry-os/vibe/"; exit 1; fi',
            'mkdir -p ' + VIBE_PREFIX,
            'cd ' + VIBE_PREFIX,
            'tar xzf ' + BOOTSTRAP_SD + ' 2>&1',
            'ln -sf ' + VIBE_FILES + ' ' + TERMUX_PREFIX + ' 2>/dev/null || echo "WARN: symlink failed (ok if already exists)"',
            'chmod -R 755 ' + VIBE_PREFIX + '/bin ' + VIBE_PREFIX + '/lib 2>/dev/null',
            'if [ -f ' + BASH_PATH + ' ]; then echo "=== BOOTSTRAP OK ==="; else echo "=== BOOTSTRAP FAIL ==="; fi',
        ];
        for (var i = 0; i < cmds.length; i++) {
            env.termWrite(cmds[i] + '\r', 0);
        }
        env.timer(500);
    }

    var statusH = 30;
    drawTermLines(ctx, env, PAD, y, env.w - PAD * 2, env.h - y - statusH, 0);

    ctx.setFont(FONT.small);
    centerText(ctx, 'Press Enter when done', env.h - statusH + GAP, env.w);

    if (env.input.key === 'Enter') {
        env.termKill(0);
        env.state.setupMode = 'done';
        env.state.started = false;
        env.state.extractStarted = false;
    }
}

function drawInstallBunScreen(ctx, env) {
    if (handleBack(env)) {
        env.termKill(0);
        env.state.setupMode = 'done';
        env.state.bunInstallStarted = false;
        return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Installing bun-runtime...');

    if (!env.state.bunInstallStarted) {
        // C terminal_start invokes the shell with `--rcfile <profile>`, which mksh
        // (/system/bin/sh on Android) rejects. Use vibe-os bash, which accepts it.
        env.termStart(BASH_PATH, 0);
        env.state.bunInstallStarted = true;
        var cmds = [
            'echo "=== Installing bun-runtime ==="',
            'if [ ! -f ' + BUN_RUNTIME_TAR + ' ]; then echo "ERROR: tarball not found at ' + BUN_RUNTIME_TAR + '"; exit 1; fi',
            // tarball contains paths starting with `data/data/com.vibe.os/files/usr/...`
            // — extract at / so it lands at the right absolute prefix.
            'cd / && "' + VIBE_PREFIX + '/bin/tar" xJf ' + BUN_RUNTIME_TAR + ' 2>&1 | tail -5',
            'if [ -x ' + BUN_PATH + ' ]; then echo "=== bun installed ==="; else echo "=== BUN INSTALL FAIL ==="; exit 1; fi',
            'echo "=== bun --version ==="',
            BUN_PATH + ' --version 2>&1 || echo "bun failed: $?"',
        ];
        for (var i = 0; i < cmds.length; i++) {
            env.termWrite(cmds[i] + '\r', 0);
        }
        env.timer(500);
    }

    var statusH = 30;
    drawTermLines(ctx, env, PAD, y, env.w - PAD * 2, env.h - y - statusH, 0);

    ctx.setFont(FONT.small);
    centerText(ctx, 'Press Enter when done', env.h - statusH + GAP, env.w);

    if (env.input.key === 'Enter') {
        env.termKill(0);
        env.state.setupMode = 'done';
        env.state.started = false;
        env.state.bunInstallStarted = false;
    }
}

function getShell(s, env) {
    if (s.setupMode === 'skip') return '/system/bin/sh';
    return BASH_PATH;
}

module.exports = {
    init(env) {
        initState(env, {
            lastEsc: 0,
            setupMode: null,
            lastUrl: null,
            lastOpenedUrl: null,
            activeTab: 0,
            tabCount: 1,
        });
        // On hot reload, terminals survive in C — detect them
        var anyAlive = false;
        var aliveCount = 0;
        for (var i = 0; i < MAX_TABS; i++) {
            if (env.termAlive(i)) {
                anyAlive = true;
                aliveCount = i + 1;
            }
        }
        if (anyAlive) {
            // Hot reload — preserve state
            env.state.started = true;
            if (env.state.activeTab >= aliveCount) env.state.activeTab = 0;
            env.state.tabCount = aliveCount;
        } else {
            env.state.started = false;
            env.state.activeTab = 0;
            env.state.tabCount = 1;
        }
        env.state.extractStarted = false;
    },

    render(ctx, env) {
        var key = env.input.key;
        var text = env.input.text;
        var s = env.state;

        // --- Bootstrap detection ---
        if (s.setupMode === null) {
            s.setupMode = env.fileExists(BASH_PATH) ? 'done' : 'setup';
        }

        if (s.setupMode === 'setup') { drawSetupScreen(ctx, env); return; }
        if (s.setupMode === 'extracting') { drawExtractingScreen(ctx, env); return; }
        if (s.setupMode === 'installing_bun') { drawInstallBunScreen(ctx, env); return; }

        var hit = env.input.hit;
        var tab = s.activeTab;

        // --- "Reinstall bootstrap" button ---
        if (hit === 'reinstall_bs') {
            for (var ti2 = 0; ti2 < MAX_TABS; ti2++) env.termKill(ti2);
            s.setupMode = 'extracting';
            s.extractStarted = false;
            s.started = false;
            return;
        }

        // --- "Install bun" button (only when bun is missing and deb is present) ---
        if (hit === 'install_bun') {
            for (var ti = 0; ti < MAX_TABS; ti++) env.termKill(ti);
            s.setupMode = 'installing_bun';
            s.bunInstallStarted = false;
            s.started = false;
            return;
        }

        // --- "New Tab" in header ---
        if (hit === 'new_tab') {
            // Find first unused slot
            for (var i = 0; i < MAX_TABS; i++) {
                if (!env.termAlive(i)) {
                    env.termStart(getShell(s, env), i);
                    s.activeTab = i;
                    if (i + 1 > s.tabCount) s.tabCount = i + 1;
                    break;
                }
            }
        }

        // --- Swipe left/right to switch tabs ---
        if (env.input.swipe && env.input.swipe.active) {
            if (env.input.swipe.dir === 'left' && tab < s.tabCount - 1) {
                s.activeTab = tab + 1;
            } else if (env.input.swipe.dir === 'right' && tab > 0) {
                s.activeTab = tab - 1;
            } else if (env.input.swipe.dir === 'down') {
                env.termScroll(5, tab);
            } else if (env.input.swipe.dir === 'up') {
                env.termScroll(-5, tab);
            }
        }
        tab = s.activeTab;

        // --- Back handling: tap "< Back" or hardware Back key ---
        if (handleBack(env)) return;

        // Start terminal in tab 0 on first render
        if (!s.started) {
            env.termStart(getShell(s, env), 0);
            s.started = true;
            s.tabCount = 1;
            env.timer(100);
        }

        // --- Input handling ---
        var sym = env.input.sym;
        var alt = env.input.alt;
        var ctrl = env.input.ctrl;
        var keyCode = env.input.keyCode;
        var rawKeyCode = env.input.rawKeyCode;
        var command = env.input.command;
        var mod = sym || command || ctrl;

        if (mod && keyCode) {
            if (keyCode >= KEYCODE.DIGIT_1 && keyCode <= KEYCODE.DIGIT_4) {
                var newTab = keyCode - KEYCODE.DIGIT_1;
                if (newTab < s.tabCount) {
                    s.activeTab = newTab;
                } else if (newTab === s.tabCount && s.tabCount < MAX_TABS) {
                    env.termStart(getShell(s, env), newTab);
                    s.activeTab = newTab;
                    s.tabCount = newTab + 1;
                }
            } else if (keyCode === KEYCODE.V) {
                var lower = resolveShortcutKey(key);
                pasteSeq++;
                env.log('paste trigger #' + pasteSeq + ' key=' + key + ' keyCode=' + keyCode + ' rawKeyCode=' + rawKeyCode + ' lower=' + lower + ' alt=' + alt + ' sym=' + sym + ' command=' + command);
                var clip = env.clipboard && env.clipboard.get ? env.clipboard.get() : null;
                if (clip) {
                    env.log('paste value #' + pasteSeq + ' len=' + clip.length + ' prefix=' + clip.slice(0, 24));
                    clip = normalizeClipboardPaste(clip);
                    if (env.termPaste) env.termPaste(clip, tab);
                    else env.termWrite(clip, tab);
                } else {
                    env.log('clipboard.get() returned empty for trigger #' + pasteSeq);
                }
            } else if (keyCode === KEYCODE.SPACE) {
                env.termKey('tab', tab);
            } else {
                var lower = resolveShortcutKey(key);
                if (NAV_MAP[lower]) {
                    env.termKey(NAV_MAP[lower], tab);
                } else if (CHAR_MAP[lower]) {
                    env.termWrite(CHAR_MAP[lower], tab);
                } else {
                    var ctrl = ctrlCharForKeyCode(keyCode);
                    if (ctrl) env.termCtrl(ctrl, tab);
                }
            }
        } else if (key === 'Enter') {
            env.termWrite('\r', tab);
        } else if (key === 'Backspace') {
            env.termWrite('\x7f', tab);
        } else if (text && !mod) {
            env.termWrite(text, tab);
        }

        // --- Render ---
        ctx.clear('#FFFFFF');
        ctx.setColor('#000000');

        // Header with "New Tab" button
        var title = s.tabCount > 1 ? 'Term ' + (tab + 1) + '/' + s.tabCount : 'Term';
        var headerY = drawHeader(ctx, env, title);
        // "Reinstall" button — re-extracts bootstrap if tarball is on /sdcard.
        var rightX = env.w - PAD;
        if (env.fileExists(BOOTSTRAP_SD)) {
            ctx.setFont(FONT.back);
            var rim = ctx.measureText('Reinstall');
            ctx.fillText('Reinstall', rightX - rim.width, PAD);
            env.hitZone(rightX - rim.width - 4, 0, rim.width + PAD, PAD * 2 + GAP, 'reinstall_bs');
            rightX -= rim.width + GAP * 2;
        }
        // "Install bun" button if bun isn't installed yet and deb is staged
        // Show as long as the tarball is staged — lets us re-run install after fixes.
        var needsBun = env.fileExists(BUN_RUNTIME_TAR);
        if (needsBun) {
            ctx.setFont(FONT.back);
            var ibm = ctx.measureText('Install bun');
            ctx.fillText('Install bun', rightX - ibm.width, PAD);
            env.hitZone(rightX - ibm.width - 4, 0, ibm.width + PAD, PAD * 2 + GAP, 'install_bun');
            rightX -= ibm.width + GAP * 2;
        }
        // "New Tab" button right-aligned, same baseline as Back/title
        if (s.tabCount < MAX_TABS) {
            ctx.setFont(FONT.back);
            var ntm = ctx.measureText('New Tab');
            ctx.fillText('New Tab', rightX - ntm.width, PAD);
            env.hitZone(rightX - ntm.width - 4, 0, ntm.width + PAD, PAD * 2 + GAP, 'new_tab');
        }

        var dotsH = s.tabCount > 1 ? 20 : 0;
        var statusH = FONT.small + GAP;
        var termH = env.h - headerY - dotsH - statusH;

        if (env.termAlive(tab)) {
            drawTermLines(ctx, env, PAD, headerY, env.w - PAD * 2, termH, tab);
        } else {
            ctx.setFont(FONT.body);
            centerText(ctx, 'Press Enter to start shell', headerY + 40, env.w);
            if (key === 'Enter') {
                env.termStart(getShell(s, env), tab);
            }
        }

        // Page dots (only if multiple tabs)
        if (s.tabCount > 1) {
            drawPageDots(ctx, env, headerY + termH + 10, tab, s.tabCount);
        }

        // URL detection — auto-open OAuth
        var pendingOpenUrl = env.termConsumeOpenUrl ? env.termConsumeOpenUrl(tab) : null;
        if (pendingOpenUrl && pendingOpenUrl !== s.lastOpenedUrl) {
            openUrl(env, pendingOpenUrl);
            s.lastOpenedUrl = pendingOpenUrl;
            s.lastUrl = pendingOpenUrl;
        }

        var screen = env.termGetLines(tab);
        var urls = findUrls(screen);
        if (urls.length > 0) {
            var lastUrl = urls[urls.length - 1];
            if (lastUrl !== s.lastOpenedUrl &&
                (lastUrl.indexOf('/oauth') >= 0 || lastUrl.indexOf('/login') >= 0 ||
                 lastUrl.indexOf('/authorize') >= 0 || lastUrl.indexOf('/auth') >= 0)) {
                openUrl(env, lastUrl);
                s.lastOpenedUrl = lastUrl;
            }
            s.lastUrl = lastUrl;
        }

        // Status bar
        ctx.setFont(FONT.small);
        var status = 'RShift=Ctrl  RS+C=^C  RS+V=paste  RS+1-4=tabs  swipe=switch';
        centerText(ctx, status, env.h - statusH + 2, env.w);
    },

    destroy(env) {
        // Don't kill terminals here — they survive hot reload in C bridge
        // and are cleaned up automatically on app exit
    }
};
