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

export default {
    icon(ctx, env) {
        var w = env.w, h = env.h, pad = 6;
        ctx.clear('#FFFFFF');
        ctx.setColor('#000000');
        // Terminal window
        ctx.strokeRect(pad, pad, w - pad * 2, h - pad * 2);
        ctx.fillRect(pad, pad, w - pad * 2, 10);
        // Prompt
        ctx.setFont(12);
        ctx.fillText('>_', pad + 6, pad + 26);
    },

    init(env) {
        initState(env, {
            symMode: false,
            started: false,
            lastEsc: 0,
        });

        // Terminal gets started on first render, not in init
        // (init also runs when loaded as icon)
    },

    render(ctx, env) {
        var key = env.input.key;
        var text = env.input.text;

        // Start terminal on first full-screen render
        if (!env.state.started) {
            var shell = '/data/data/com.vibe.os/files/usr/bin/bash';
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
