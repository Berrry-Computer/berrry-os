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

var VIBE_PREFIX = '/data/data/com.vibe.os/files/usr';
var BASH_PATH = VIBE_PREFIX + '/bin/bash';
var BOOTSTRAP_SD = '/sdcard/vibe/bootstrap-aarch64.tar.gz';

function drawSetupScreen(ctx, env) {
    var key = env.input.key;
    ctx.clear('#ffffff');
    ctx.setColor('#000000');

    // Title
    ctx.setFont(FONT.title);
    centerText(ctx, 'Terminal Setup', 80, env.w);

    ctx.setFont(FONT.body);
    centerText(ctx, 'Shell environment not found.', 140, env.w);
    centerText(ctx, 'Download ~80MB of tools:', 170, env.w);
    centerText(ctx, 'bash, git, node, claude-code', 200, env.w);

    // Option 1: SD card (pre-loaded via adb push)
    var y = 280;
    drawButton(ctx, env, '1. Install from SD card', PAD, y, env.w - PAD * 2, 50, 'btn_sd');
    ctx.setFont(FONT.small);
    centerText(ctx, 'adb push bootstrap-aarch64.tar.gz /sdcard/vibe/', y + 68, env.w);

    // Option 2: Fallback to system shell
    y = 420;
    drawButton(ctx, env, '2. Use basic shell (/system/bin/sh)', PAD, y, env.w - PAD * 2, 50, 'btn_sh');
    ctx.setFont(FONT.small);
    centerText(ctx, 'No git, node, or claude — just toybox', y + 68, env.w);

    // Handle button presses
    if (env.hitZones.btn_sd) {
        env.state.setupMode = 'extracting';
        return;
    }
    if (env.hitZones.btn_sh) {
        env.state.setupMode = 'skip';
        return;
    }
    // Keyboard shortcuts
    if (key === '1') { env.state.setupMode = 'extracting'; return; }
    if (key === '2') { env.state.setupMode = 'skip'; return; }
}

function drawExtractingScreen(ctx, env) {
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);

    if (!env.state.extractStarted) {
        // Start extraction via system shell
        env.termStart('/system/bin/sh');
        env.state.extractStarted = true;
        // Send extraction commands
        var TERMUX_PREFIX = '/data/data/com.termux/files';
        var VIBE_FILES = '/data/data/com.vibe.os/files';
        var cmds = [
            'echo "=== Extracting bootstrap ==="',
            'if [ ! -f ' + BOOTSTRAP_SD + ' ]; then echo "ERROR: ' + BOOTSTRAP_SD + ' not found"; echo "Run: adb push build/bootstrap-aarch64.tar.gz /sdcard/vibe/"; exit 1; fi',
            'mkdir -p ' + VIBE_PREFIX,
            'cd ' + VIBE_PREFIX,
            'tar xzf ' + BOOTSTRAP_SD + ' 2>&1',
            // Symlink so ELF binaries with hardcoded Termux paths still resolve
            'ln -sf ' + VIBE_FILES + ' ' + TERMUX_PREFIX + ' 2>/dev/null || echo "WARN: symlink failed (ok if already exists)"',
            'chmod -R 755 ' + VIBE_PREFIX + '/bin ' + VIBE_PREFIX + '/lib 2>/dev/null',
            'if [ -f ' + BASH_PATH + ' ]; then echo "=== BOOTSTRAP OK ==="; else echo "=== BOOTSTRAP FAIL ==="; fi',
        ];
        for (var i = 0; i < cmds.length; i++) {
            env.termWrite(cmds[i] + '\r');
        }
        env.timer(500);
    }

    // Show terminal output during extraction
    env.termRender();

    // Check for completion
    centerText(ctx, 'Extracting... press Enter when done', env.h - 30, env.w);

    if (env.input.key === 'Enter') {
        // Kill extraction shell, try to start bash
        env.termKill();
        env.state.setupMode = 'done';
        env.state.started = false;
        env.state.extractStarted = false;
    }
}

export default {
    init(env) {
        initState(env, {
            symMode: false,
            lastEsc: 0,
            setupMode: null, // null=check, 'setup', 'extracting', 'skip', 'done'
        });
        // Runtime-only state — never trust persisted value
        env.state.started = false;
        env.state.extractStarted = false;
    },

    render(ctx, env) {
        var key = env.input.key;
        var text = env.input.text;

        // --- Bootstrap detection ---
        if (env.state.setupMode === null) {
            // Check if bash exists in our prefix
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

        // Start terminal on first full-screen render
        if (!env.state.started) {
            var shell = (env.state.setupMode === 'skip') ? '/system/bin/sh' : BASH_PATH;
            env.termStart(shell);
            env.state.started = true;
            env.timer(100);
        }

        // Check if terminal process died
        if (env.state.started && !env.termAlive()) {
            ctx.clear('#ffffff');
            ctx.setColor('#000000');
            ctx.setFont(FONT.body);
            centerText(ctx, '[process exited]', 380, env.w);
            centerText(ctx, 'Press Enter to restart', 410, env.w);
            if (key === 'Enter') {
                env.termStart('/system/bin/sh');
                env.state.started = true;
            }
            return;
        }

        // --- Input handling ---

        // SYM key toggles sym mode
        if (key === 'Sym') {
            env.state.symMode = true;
        }

        if (env.state.symMode && key && key !== 'Sym') {
            env.state.symMode = false;
            var lower = key.toLowerCase();

            if (lower === ' ') {
                // SYM + Space = Tab
                env.termKey('tab');
            } else if (NAV_MAP[lower]) {
                env.termKey(NAV_MAP[lower]);
            } else if (CTRL_MAP[lower]) {
                env.termCtrl(CTRL_MAP[lower]);
            }
        } else if (key === 'Enter') {
            env.termWrite('\r');
        } else if (key === 'Backspace') {
            env.termWrite('\x7f');
        } else if (key === 'Escape') {
            // Double-tap Escape = back to launcher
            var now = Date.now();
            if (now - env.state.lastEsc < 400) {
                env.back();
                return;
            }
            env.state.lastEsc = now;
            env.termWrite('\x1b');
        } else if (key === 'Back') {
            env.back();
            return;
        } else if (text && !env.state.symMode) {
            env.termWrite(text);
        }

        // Swipe for scrollback
        if (env.input.swipe && env.input.swipe.active) {
            if (env.input.swipe.dir === 'down') env.termScroll(5);
            if (env.input.swipe.dir === 'up') env.termScroll(-5);
        }

        // --- Render terminal ---
        // C-side renders the cell grid directly to framebuffer
        env.termRender();

        // Status bar at very bottom
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        var status = 'SYM: HJKL=\u2190\u2193\u2191\u2192  Space=Tab  C=^C  D=^D  Z=^Z';
        centerText(ctx, status, env.h - 6, env.w);
    },

    destroy(env) {
        env.termKill();
    }
};
