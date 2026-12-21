// Terminal emulator app with swipeable tab pager
// SYM key = modifier for terminal shortcuts

var AGENTS = require('_agents');
var CODEX_TITLES = require('_codex_titles');
var intents = require('./_intents.js');
var inlineW = require('./_inline_widgets.js');
var jobs = require('./_jobs.js');
var bell = require('./_termbell.js');

var KEYCODE = {
    A: 29, C: 31, D: 32, E: 33, G: 35,
    L: 40, N: 42, O: 43, P: 44, R: 46, T: 48,
    U: 49, V: 50, W: 51, Z: 54,
    SPACE: 62, ENTER: 66, BACKSPACE: 67,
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

// Arrows for letters with no Ctrl shortcut. l/u are intentionally absent —
// they carry Ctrl+L (clear) / Ctrl+U (clear line), which take priority.
var NAV_MAP = {
    h: 'left', j: 'down', k: 'up', m: 'pgdown',
};

// RShift + key → insert a character missing from the keyboard. t/g/o are
// intentionally absent — they carry Ctrl+T / Ctrl+G / Ctrl+O, which take
// priority (so ~ ` { are not on RShift; use the Alt layer for those).
var CHAR_MAP = {
    '.': '/', 'i': '|', 'b': '\\',
    'x': '(', 'q': ')', 'f': '[', 's': ']', 'y': '}',
    'n': '/',
};

var MAX_TABS = 16;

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
        case KEYCODE.G: return 'g';
        case KEYCODE.L: return 'l';
        case KEYCODE.N: return 'n';
        case KEYCODE.O: return 'o';
        case KEYCODE.P: return 'p';
        case KEYCODE.R: return 'r';
        case KEYCODE.T: return 't';
        case KEYCODE.U: return 'u';
        case KEYCODE.W: return 'w';
        case KEYCODE.Z: return 'z';
        default: return '';
    }
}

// Every http(s) URL on the screen, a link wrapped over several rows joined
// back into one. Returns the URLs in screen order; urls.cut[i] is true when
// URL i runs off a row with no continuation (maybe cut short), urls.spans[i]
// lists the cells it covers: [{row, c0, c1}] (c1 exclusive), one per row.
function findUrls(screen) {
    if (!screen) return [];
    var full = '';
    var at = [];            // per UTF-16 unit of full: row * 65536 + col, or -1
    var pendingUrl = false;
    var urlIndent = 0;
    function append(text, row, col) {
        // Hosts emit one Unicode scalar per cell: count columns by code point.
        var chars = Array.from(text);
        for (var i = 0; i < chars.length; i++) {
            full += chars[i];
            for (var u = 0; u < chars[i].length; u++) at.push(row * 65536 + col + i);
        }
    }
    for (var r = 0; r < screen.rows; r++) {
        var line = screen.lines[r] || '';
        var trimmed = line.replace(/\s+$/, '');

        if (pendingUrl) {
            var lead = /^\s*/.exec(trimmed)[0].length;
            append(trimmed.slice(lead), r, lead);
        } else {
            append(trimmed, r, 0);
        }

        // If a URL-like token reaches the row end, treat the next row as a wrap
        // continuation and avoid inserting a separator that would break the URL.
        // The next row must be bare URL text: a URL that exactly fills its row
        // and is followed by a newline looks the same, and gluing the next
        // line on ("...state=abcPaste code here") breaks the OAuth state.
        // TUIs that indent a block (Gemini CLI prints its OAuth URL two
        // columns in) indent every wrapped row the same, so a continuation may
        // carry exactly the indent of the row the URL started on. A plain
        // terminal wrap of the same indented line continues at column 0.
        var endsWithUrlRun = /https?:\/\/\S*$/.test(trimmed);
        if (!pendingUrl && endsWithUrlRun) urlIndent = /^ */.exec(trimmed)[0].length;
        var rowWrapped = Array.from(trimmed).length >= screen.cols - 1;
        var next = (screen.lines[r + 1] || '').replace(/\s+$/, '');
        var contRe = urlIndent > 0 ? new RegExp('^(?: {' + urlIndent + '})?\\S+$') : /^\S+$/;
        var inUrl = !!trimmed && (pendingUrl || endsWithUrlRun) && rowWrapped;
        pendingUrl = inUrl && contRe.test(next);

        // A URL that fills its row but whose next row is not a continuation
        // may be cut off: a paged TUI view (agy with the keyboard up shows
        // "(1-15 of 38 lines)") or the screen bottom. Mark it with \x01 (which
        // ends a URL_REGEX match) so callers never auto-open a partial link.
        if (!pendingUrl) {
            full += inUrl ? '\x01' : ' ';
            at.push(-1);
        }
    }
    var urls = [];
    urls.cut = [];
    urls.spans = [];
    var match;
    URL_REGEX.lastIndex = 0;
    while ((match = URL_REGEX.exec(full)) !== null) {
        urls.push(match[0]);
        urls.cut.push(full.charAt(match.index + match[0].length) === '\x01');
        var spans = [], cur = null;
        for (var k = match.index; k < match.index + match[0].length; k++) {
            var p = at[k];
            if (p < 0) continue;
            var row = Math.floor(p / 65536), col = p % 65536;
            if (cur && cur.row === row && col <= cur.c1) { if (col + 1 > cur.c1) cur.c1 = col + 1; continue; }
            cur = { row: row, c0: col, c1: col + 1 };
            spans.push(cur);
        }
        urls.spans.push(spans);
    }
    return urls;
}

// Tappable links: every http(s) URL on the screen is a hit zone over its
// cells (each row of a wrapped one), underlined. A tap does not open it: it
// puts the URL in the same Open / Dismiss banner as a URL the program sent.
// Built in termUrls from the screen the frame draws; rows an inline widget
// covers get none. The id is the URL's first cell, so it is stable while the
// text stays put (a retained row card keeps its zones until its deps change).
var TERM_LINK_PREFIX = 'term_link:';
var TERM_LINK_MAX = 48;      // zone budget (128 a frame, shared with the chrome)
var _termLinks = null;       // {tab, rows: {row: [{c0, c1, id}]}, urls: {id: url}}

function isTermLinkHit(hit) {
    return typeof hit === 'string' && hit.indexOf(TERM_LINK_PREFIX) === 0;
}

function termLinksOf(urls, screen, tab) {
    var out = { tab: tab, rows: {}, urls: {} };
    var covered = {};
    var places = inlineW.scanWidgets(screen && screen.lines, screen && screen.cols);
    for (var pi = 0; pi < places.length; pi++) {
        var p = places[pi], n = p.modal ? (p.rows || 3) : p.rows;
        for (var cr = p.row; cr < p.row + n; cr++) covered[cr] = true;
    }
    var count = 0;
    for (var i = 0; i < urls.length && count < TERM_LINK_MAX; i++) {
        var spans = urls.spans && urls.spans[i];
        if (!spans || !spans.length) continue;
        var skip = false;
        for (var j = 0; j < spans.length; j++) if (covered[spans[j].row]) skip = true;
        if (skip) continue;
        var id = TERM_LINK_PREFIX + spans[0].row + ':' + spans[0].c0;
        // Prose punctuation after a link ("see https://x.org/a.") is not part
        // of it: drop it from the URL and its last cells (URLs are ASCII).
        var url = urls[i].replace(/[.,;:!?]+$/, '');
        var drop = urls[i].length - url.length;
        out.urls[id] = url;
        for (j = 0; j < spans.length && count < TERM_LINK_MAX; j++, count++) {
            var sp = spans[j];
            var c1 = j === spans.length - 1 ? sp.c1 - drop : sp.c1;
            if (c1 > sp.c0) (out.rows[sp.row] = out.rows[sp.row] || []).push({ c0: sp.c0, c1: c1, id: id });
        }
    }
    return out;
}

// The links on one screen row of `tab` ([] when none).
function termRowLinks(tab, row) {
    return (_termLinks && _termLinks.tab === tab && _termLinks.rows[row]) || null;
}

// Underline each link on a row and register its zones (row-local cells).
function drawRowLinks(ctx, env, links, x, ly, cellW, cellH) {
    if (!links) return;
    var t = Math.max(1, Math.round(cellH / 10));
    for (var i = 0; i < links.length; i++) {
        var l = links[i];
        var lx = x + l.c0 * cellW, lw = (l.c1 - l.c0) * cellW;
        ctx.fillRect(lx, ly + cellH - t, lw, t);
        env.hitZone(lx, ly, lw, cellH, l.id);
    }
}

// Inline widgets (widget-in-Claude): scan the screen for a lone
//   vibe://<spec>?<params>  line and render the real widget inline.
// Detection + render live in _inline_widgets.js so the testbed harness can
// exercise the same code with a synthetic screen.
// Renders inline widgets and modal launch-chips (draw-only; chip taps are
// handled by openModalHit in onInput).
function drawInlineWidgets(ctx, env, x, y, w, h, tab, screen) {
    if (!screen) return;
    ctx.setFont(TERM_FONT, 'mono');
    var m = ctx.measureText('M');
    var cellH = m.height + TERM_CELL_LEAD;
    var geom = { x: x, y: y, w: w, h: h, cellH: cellH, tab: tab, cols: screen.cols };

    inlineW.renderInlineWidgets(ctx, env, screen.lines, geom);
    inlineW.renderModalChips(ctx, env, screen.lines, geom);
}

// A URL the terminal spots on its own (the OSC 9;9;open-url= / xdg-open
// passthrough, an OAuth link in the output) is NEVER opened without a tap.
// Anything in the PTY can print one -- a remote host over ssh, a file being
// cat'ed -- and any scheme is allowed (tel:, intent:, custom app links), so
// the user has to see the full URL and say yes. termUrls makes it s.linkUrl
// and the confirm banner under the header (drawLinkConfirm) offers
// Open / Dismiss.
var LINK_MAX_LINES = 5;

// The URL broken into at most `max` rows of maxW pixels; the last row ends in
// an ellipsis when the URL runs longer. URLs have no spaces: break by char.
function wrapUrl(ctx, url, maxW, max) {
    var out = [], pos = 0;
    url = String(url || '');
    while (pos < url.length && out.length < max) {
        var lo = 1, hi = url.length - pos;
        while (lo < hi) {
            var mid = (lo + hi + 1) >> 1;
            if (ctx.measureText(url.substr(pos, mid)).width <= maxW) lo = mid; else hi = mid - 1;
        }
        out.push(url.substr(pos, lo));
        pos += lo;
    }
    if (pos < url.length && out.length) {
        var last = out[out.length - 1];
        while (last.length > 1 && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1);
        out[out.length - 1] = last + '…';
    }
    return out;
}

function linkConfirmLines(ctx, env, s) {
    if (!s.linkUrl) return null;
    ctx.save();
    ctx.setFont(FONT.small);
    var lines = wrapUrl(ctx, s.linkUrl, env.w - PAD * 2, LINK_MAX_LINES);
    ctx.restore();
    return lines;
}

function linkConfirmButtonH(env) {
    return Math.max(48, uiMinTouchPx(env));
}

// Banner height for the current s.linkUrl (0 without one); the same
// arithmetic drawLinkConfirm lays out with.
function linkConfirmHeight(ctx, env, s) {
    var lines = linkConfirmLines(ctx, env, s);
    if (!lines) return 0;
    return GAP + FONT.small + GAP + lines.length * (FONT.small + 4) + GAP +
           linkConfirmButtonH(env) + GAP + RULE;
}

// "Open this link?" + the full URL + [Open] [Dismiss], under the header.
// Static (no blink, no timer): it stays until the user answers.
function drawLinkConfirm(ctx, env, s, y) {
    var lines = linkConfirmLines(ctx, env, s);
    if (!lines) return y;
    var lineH = FONT.small + 4;
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText(truncateText(ctx, 'Open this link from the terminal?', env.w - PAD * 2), PAD, y + GAP);
    y += GAP + FONT.small + GAP;
    ctx.setFont(FONT.small);
    for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], PAD, y + i * lineH);
    y += lines.length * lineH + GAP;
    var width = Math.floor((env.w - PAD * 2 - GAP) / 2);
    var height = linkConfirmButtonH(env);
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Open', PAD, y, width, height, 'open_link', { filled: true });
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Dismiss', PAD + width + GAP, y, width, height, 'link_dismiss');
    y += height + GAP;
    ctx.setColor(THEME.ink);
    ctx.fillRect(0, y, env.w, RULE);
    return y + RULE;
}

var VIBE_PREFIX = '/data/data/com.vibe.os/files/usr';
var BASH_PATH = VIBE_PREFIX + '/bin/bash';
var BOOTSTRAP_SD = '/sdcard/berry-os/vibe/bootstrap-aarch64.tar.gz';
var TERM_FONT = FONT.small;
// Per-row leading added to the glyph height for the mono cell. Kept tight so
// the grid packs more rows and leaves less trailing space under the last line.
var TERM_CELL_LEAD = 2;
var CODEX_SESSIONS_DIR = '/data/data/com.vibe.os/files/home/.codex/sessions';
var KINDLE_ALPINE_SHELL = '/mnt/us/extensions/berrry-os/bin/berrry-alpine-shell';
var KINDLE_CODEX_SHELL = '/mnt/us/extensions/berrry-os/bin/berrry-codex-shell';
var KINDLE_CLAUDE_SHELL = '/mnt/us/extensions/berrry-os/bin/berrry-claude-shell';
var KINDLE_FX_SHELL = '/mnt/us/extensions/berrry-os/bin/berrry-fx-shell';
var KINDLE_SH = '/bin/sh';

// (Claude Code's TUI glyphs — ⏵ auto-accept, ⏸ plan, ⏺ record, ✻ spinner, ⎿ tree
// corner — all render natively now via the bundled fallback chain in engine/raster.c:
// NotoSansSymbols2 for the Misc-Technical media controls, and a 2.6KB Noto CJK
// subset for the dentistry-block U+23BF. No glyph remapping needed.)

// Agent hand-off: in memory through lib/_agents.js (handoff/takeHandoff);
// the old .agent-handoff.json is read only while the legacy triggers are on.
var AGENT_HANDOFF = '.agent-handoff.json';
var AGENT_RUNNER_STATUS = 'agent-track/terminal-runner.json';
var RESUME_SETTLE_MS = 250;  // wait for shell prompt before typing
var AGENT_DETECT_MS = 600000;
var AGENT_DETECT_SCAN_MS = 1500;
var AGENT_STATUS_WRITE_MS = 2500;
// Re-publish each live agent tab's job at least this often. service.jobs drops
// an agent job not refreshed within 90s (the terminal stopped rendering, so
// nobody knows if the agent is still there) and owns the native keepalive.
var AGENT_JOB_HEARTBEAT_MS = 30000;
var TERMINAL_PAGER_MIN_H = 900;

function isKindleTerminal(env) {
    return !!(env && env.system && env.system.platform === 'kindle');
}
function hasLocalCommands(env) {
    return !!(env && env.capabilities && env.capabilities.localCommands);
}
// A host with its own login shell (the Mac: env.system.shell, a real PTY).
// No bootstrap to install, no Android bash to fall back to.
function hostShell(env) {
    var sh = env && env.system && env.system.shell;
    return sh && env.capabilities && env.capabilities.pty ? String(sh) : '';
}
function ownShell(env) {
    return isKindleTerminal(env) || hasLocalCommands(env) || !!hostShell(env);
}

function terminalProfile(env) {
    return env && env.system && env.system.terminalProfile ? String(env.system.terminalProfile) : '';
}

function fileExists(env, path) {
    if (env.fileExists) return !!env.fileExists(path);
    var st = env.fs && env.fs.stat ? env.fs.stat(path) : null;
    return !!st;
}

function makeTermFrame() {
    return { screens: {}, alive: {} };
}

function termFrameKey(tab) {
    return String(tab == null ? 0 : tab);
}

function frameTermAlive(frame, env, tab) {
    var key = termFrameKey(tab);
    if (frame && frame.alive && frame.alive[key] !== undefined) return !!frame.alive[key];
    var alive = !!env.termAlive(tab);
    if (frame && frame.alive) frame.alive[key] = alive;
    return alive;
}

function setFrameTermAlive(frame, tab, alive) {
    if (!frame || !frame.alive) return;
    var key = termFrameKey(tab);
    frame.alive[key] = !!alive;
    if (!alive && frame.screens) frame.screens[key] = null;
}

function clearFrameTermScreen(frame, tab) {
    if (!frame || !frame.screens) return;
    delete frame.screens[termFrameKey(tab)];
}

function terminalSelection(env, tab) {
    var selected = env.cache && env.cache('_terminalSelection');
    return selected && selected.tab === tab ? selected : null;
}

function clearTerminalSelection(env, frame, tab) {
    if (env.cache) env.cache('_terminalSelection', null);
    clearFrameTermScreen(frame, tab);
}

function frameTermScreen(frame, env, tab) {
    var key = termFrameKey(tab);
    if (frame && frame.screens && frame.screens[key] !== undefined) return frame.screens[key];
    var screen = env.termGetLines(tab); // Keep draining live output while showing a selection snapshot.
    var selected = terminalSelection(env, tab);
    if (selected) screen = selected.screen;
    if (frame && frame.screens) frame.screens[key] = screen || null;
    return screen;
}

function frameTermStart(frame, env, shell, tab) {
    clearTerminalSelection(env, frame, tab);
    env.termStart(shell, tab);
    setFrameTermAlive(frame, tab, true);
    clearFrameTermScreen(frame, tab);
}

function frameTermKill(frame, env, tab) {
    clearTerminalSelection(env, frame, tab);
    env.termKill(tab);
    setFrameTermAlive(frame, tab, false);
}

function frameTermResize(frame, env, cols, rows, tab) {
    clearTerminalSelection(env, frame, tab);
    env.termResize(cols, rows, tab);
    clearFrameTermScreen(frame, tab);
}

function frameTermWrite(frame, env, data, tab) {
    env.termWrite(data, tab);
    clearFrameTermScreen(frame, tab);
}

function frameTermPaste(frame, env, data, tab) {
    if (env.termPaste) env.termPaste(data, tab);
    else env.termWrite(data, tab);
    clearFrameTermScreen(frame, tab);
}

function frameTermKey(frame, env, key, tab) {
    env.termKey(key, tab);
    clearFrameTermScreen(frame, tab);
}

function frameTermCtrl(frame, env, key, tab) {
    env.termCtrl(key, tab);
    clearFrameTermScreen(frame, tab);
}

// A full-screen app (alternate screen: agy, less, vim) has no scrollback, and
// the Minimal Phone has no arrow keys, so a vertical swipe goes to the app:
// wheel events when it asked for mouse reports, else Shift+Up/Down: agy's
// pager ignores plain arrows (they move a selection), vim pages with them.
// amount > 0 = back toward older lines = wheel/Shift+Up.
function appScroll(frame, env, amount, tab) {
    var scr = frameTermScreen(frame, env, tab);
    if (!scr || !(scr.altScreen || scr.mouse) || scr.scrolled) return false;
    var up = amount > 0, n = Math.abs(amount), seq = '';
    if (scr.mouse) {
        var code = up ? 64 : 65;
        var col = Math.floor((scr.cols || 80) / 2) + 1, row = Math.floor((scr.rows || 24) / 2) + 1;
        var ev = scr.mouseSgr ? '\x1b[<' + code + ';' + col + ';' + row + 'M'
            : '\x1b[M' + String.fromCharCode(32 + code, 32 + col, 32 + row);
        for (var w = Math.max(1, Math.round(n / 3)); w > 0; w--) seq += ev;
        frameTermWrite(frame, env, seq, tab);
    } else {
        n = Math.min(n, scr.rows || n);
        for (var k = 0; k < n; k++) seq += up ? '\x1b[1;2A' : '\x1b[1;2B';
        frameTermWrite(frame, env, seq, tab);
    }
    return true;
}

function frameTermScroll(frame, env, amount, tab) {
    if (appScroll(frame, env, amount, tab)) return;
    env.termScroll(amount, tab);
    clearFrameTermScreen(frame, tab);
}

function shellQuote(s) {
    return "'" + s.replace(/'/g, "'\\''") + "'";
}

function fxAgentArguments(h) {
    var args = ['fx'];
    if (!(h.prompt || '').length && !(h.action === 'resume' && h.sessionId)) return args.concat(['--help']);
    args.push('ask');
    if (h.action === 'resume' && h.sessionId) args.push('--resume', h.sessionId);
    return args.concat(['--', h.prompt || '']);
}

// argv for env.termExecute, or null to type the command into the shell.
// Fx on every host that has it; claude/codex on a host with its own login
// shell (the Mac: a fresh `$SHELL -l -i -c` per hand-off, so a slow rc never
// races the typed command, and the tab is a shell again when the agent exits).
function execArgv(env, h) {
    if (!env.termExecute) return null;
    if (h.provider === 'fx') return fxAgentArguments(h);
    if (hostShell(env) && (h.provider === 'claude' || h.provider === 'codex' || h.provider === 'grok')) return AGENTS.agentArgv(env, h);
    return null;
}

function buildAgentCommand(h) {
    var provider = h.provider || 'claude';
    var action = h.action || 'resume';
    // A plain command in a fresh tab (Settings > GitHub sign-in).
    if (provider === 'shell') return h.command || '';
    var id = h.sessionId || '';
    var prompt = h.prompt || '';
    var cwd = h.cwd || '';
    var promptArg = prompt.length > 0 ? ' ' + shellQuote(prompt) : '';
    var cdArg = cwd.length > 0 ? ' --cd ' + shellQuote(cwd) : '';

    if (provider === 'fx') {
        var resume = action === 'resume' && id ? ' --resume ' + shellQuote(id) : '';
        if (!prompt.length && !resume) return 'fx --help';
        return 'fx ask' + resume + ' -- ' + shellQuote(prompt);
    }

    if (provider === 'codex') {
        if (action === 'resume' && id) {
            return 'codex resume' + cdArg + ' ' + shellQuote(id) + promptArg;
        }
        if (action === 'new') {
            return 'codex' + cdArg + promptArg;
        }
        return 'codex' + cdArg + promptArg;
    }

    if (provider === 'grok') {
        var prefix = cwd ? 'cd ' + shellQuote(cwd) + ' && ' : '';
        return prefix + ['grok'].concat(AGENTS.grokArgs(h).map(shellQuote)).join(' ');
    }

    if (provider === 'antigravity') {
        // agy mints its own conversation id; -i runs the prompt and stays interactive.
        var acd = cwd.length > 0 ? 'cd ' + shellQuote(cwd) + ' && ' : '';
        var ai = prompt.length > 0 ? ' -i ' + shellQuote(prompt) : '';
        if (action === 'resume' && id) return acd + 'agy --conversation ' + shellQuote(id) + ai;
        return acd + 'agy' + ai;
    }

    if (action === 'new') {
        return 'claude --session-id ' + shellQuote(id) + promptArg;
    }
    return 'claude --resume ' + shellQuote(id) + promptArg;
}

function handleAgentHandoff(env, s, frame) {
    var tab = s.activeTab || 0;
    // --- Agent session hand-off ---
    // app.claude writes JSON. Terminal maps provider:id to a live tab.
    var agentHandoff = readAgentHandoff(env);
    if (agentHandoff && (agentHandoff.sessionId || agentHandoff.action === 'new')) {
        var sessionTabs = env.cacheShared('sessionTabs') || {};
        var sessId = agentHandoff.sessionId;
        var tabKey = (agentHandoff.provider || 'claude') + ':' + (sessId || ('new:' + (agentHandoff.ts || Date.now())));
        var agentCmd = buildAgentCommand(agentHandoff);
        var existingTab = sessionTabs[tabKey];
        var existingAlive = existingTab != null && frameTermAlive(frame, env, existingTab);
        var freeSlot = -1;
        for (var fi = 0; freeSlot < 0 && fi < MAX_TABS; fi++) if (!frameTermAlive(frame, env, fi)) freeSlot = fi;
        if (existingAlive && agentHandoff.provider !== 'fx') {
            // Teleport — session already running in that tab. A prompt that
            // came with it (app.openin attaching a shared file) is pasted
            // into the running agent, not run: the user reads it and sends.
            setActiveTab(s, existingTab);
            tab = existingTab;
            if (agentHandoff.prompt) frameTermPaste(frame, env, agentHandoff.prompt, existingTab);
        } else if (!existingAlive && freeSlot < 0) {
            // Every tab is busy: typing the command into the current one would
            // land in whatever runs there. Park it behind Retry instead.
            if (!s.failedAgentLaunches) s.failedAgentLaunches = [];
            s.failedAgentLaunches.push({
                argv: execArgv(env, agentHandoff),
                cmd: agentCmd, tab: -1
            });
        } else {
            if (existingTab != null && !existingAlive) delete sessionTabs[tabKey];
            // Fx ask is one request per job. Reuse the tab, but run each new prompt.
            var slot = existingAlive ? existingTab : freeSlot;
            if (!frameTermAlive(frame, env, slot)) {
                frameTermStart(frame, env, getShell(s, env), slot);
                s.tabCount = tabCount(env, frame);
            }
            setActiveTab(s, slot);
            tab = slot;
            for (var oldKey in sessionTabs) if (sessionTabs[oldKey] === slot) delete sessionTabs[oldKey];
            sessionTabs[tabKey] = slot;  // record now so re-taps teleport
            if ((agentHandoff.provider === 'codex' || agentHandoff.provider === 'antigravity') && agentHandoff.action === 'new') {
                var detectSince = agentHandoff.ts || Date.now();
                if (!s.pendingAgentDetects) s.pendingAgentDetects = {};
                s.pendingAgentDetects[slot] = {
                    provider: agentHandoff.provider,
                    prompt: agentHandoff.prompt || '',
                    known: agentSessionCandidates(env, agentHandoff.provider, detectSince).map(function(it) { return it.id; }),
                    tab: slot,
                    tempKey: tabKey,
                    since: detectSince,
                    until: detectSince + AGENT_DETECT_MS,
                    nextScanAt: Date.now() + 1000
                };
            }
            s.pendingResumeArgv = execArgv(env, agentHandoff);
            s.pendingResumeCmd = agentCmd;
            s.pendingResumeTab = slot;
            s.pendingResumeAt = Date.now() + RESUME_SETTLE_MS;
            env.timer(RESUME_SETTLE_MS);
        }
        env.cacheShared('sessionTabs', sessionTabs);
    }
    if (s.pendingResumeCmd && Date.now() >= s.pendingResumeAt) {
        if (s.pendingResumeArgv && env.termExecute) {
            if (!env.termExecute(s.pendingResumeArgv, s.pendingResumeTab)) {
                if (!s.failedAgentLaunches) s.failedAgentLaunches = [];
                s.failedAgentLaunches.push({argv:s.pendingResumeArgv.slice(), tab:s.pendingResumeTab});
            }
        } else frameTermWrite(frame, env, s.pendingResumeCmd + '\r', s.pendingResumeTab);
        s.pendingResumeArgv = null;
        s.pendingResumeCmd = null;
        s.pendingResumeTab = null;
        s.pendingResumeAt = null;
    }
    return tab;
}

function retryAgentLaunch(env, s, frame) {
    var pending = s.failedAgentLaunches && s.failedAgentLaunches[0];
    if (!pending) return false;
    var tab = pending.tab;
    // Parked for want of a tab: the first one free now, else the current one
    // (a deliberate Retry, typically after Ctrl-C freed its shell).
    for (var i = 0; tab < 0 && i < MAX_TABS; i++) if (!frameTermAlive(frame, env, i)) tab = i;
    if (tab < 0) tab = s.activeTab || 0;
    setActiveTab(s, tab);
    if (!frameTermAlive(frame, env, tab)) {
        frameTermStart(frame, env, getShell(s, env), tab);
        s.tabCount = tabCount(env, frame);
    }
    if (pending.argv && env.termExecute) {
        if (env.termExecute(pending.argv, tab)) s.failedAgentLaunches.shift();
        return true;
    }
    // A shell command: same settle as a fresh launch before it is typed.
    s.failedAgentLaunches.shift();
    s.pendingResumeCmd = pending.cmd;
    s.pendingResumeTab = tab;
    s.pendingResumeAt = Date.now() + RESUME_SETTLE_MS;
    env.timer(RESUME_SETTLE_MS);
    return true;
}

function drawAgentLaunchFailure(ctx, env, s, y) {
    if (!s.failedAgentLaunches || !s.failedAgentLaunches.length) return y;
    ctx.setFont(FONT.small);
    var waiting = s.failedAgentLaunches[0].tab < 0 ? 'all ' + MAX_TABS + ' tabs busy, free one and Retry' : 'Retry when ready';
    var message = 'Agent not started (' + s.failedAgentLaunches.length + '): ' + waiting + '.';
    ctx.fillText(truncateText(ctx, message, env.w - PAD * 2), PAD, y + GAP);
    y += FONT.small + GAP * 2;
    var width = (env.w - PAD * 2 - GAP) / 2;
    var height = Math.max(48, uiMinTouchPx(env));
    drawButton(ctx, env, 'Retry agent', PAD, y, width, height, 'agent_retry');
    drawButton(ctx, env, 'Discard', PAD + width + GAP, y, width, height, 'agent_discard');
    return y + height + GAP;
}

// "Tab N needs input": the first other live tab an agent rang
// (service.term_bell, lib/_termbell.js). The active tab's own mark is cleared
// as it is drawn (termTick), so the banner only ever names a tab you are not
// looking at. Tap = switch to it.
function bellTab(env, s, frame) {
    var m = bell.marks(env), list = aliveTabs(env, frame);
    for (var i = 0; i < list.length; i++) {
        if (list[i] !== s.activeTab && m[String(list[i])]) return { tab: list[i], pos: i, mark: m[String(list[i])] };
    }
    return null;
}

function bellBannerText(b) {
    return bell.MARK + ' Tab ' + (b.pos + 1) + ' needs input' + (b.mark.msg ? ': ' + b.mark.msg : '');
}

function bellBannerHeight(ctx, env, b) {
    if (!b) return 0;
    ctx.save();
    ctx.setFont(FONT.small, 'bold');
    var th = ctx.measureText('Mg').height;
    ctx.restore();
    return Math.max(uiMinTouchPx(env), th + GAP * 2);
}

function drawBellBanner(ctx, env, b, y) {
    if (!b) return y;
    var h = bellBannerHeight(ctx, env, b);
    ctx.setColor(THEME.ink);
    ctx.fillRect(0, y, env.w, h);
    ctx.setColor(THEME.bg);
    ctx.setFont(FONT.small, 'bold');
    var th = ctx.measureText('Mg').height;
    ctx.fillText(truncateText(ctx, bellBannerText(b), env.w - PAD * 2), PAD, y + Math.floor((h - th) / 2));
    ctx.setColor(THEME.ink);
    env.hitZone(0, y, env.w, h, 'bell_go');
    return y + h;
}

function parseCodexRolloutName(fn) {
    var m = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(fn);
    if (!m) return null;
    // Codex names rollouts in LOCAL time (rollout-2026-12-28T21-39-59 is
    // 05:39:59Z in PST); read as UTC every new session looked hours old and
    // the detector never bound one.
    var ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    if (!ts) return null;
    return { id: m[7], ts: ts };
}

function addCodexDateDir(out, seen, root, ms, utc) {
    var d = new Date(ms);
    if (!d || isNaN(d.getTime())) return;
    var y = utc ? d.getUTCFullYear() : d.getFullYear();
    var m = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
    var day = utc ? d.getUTCDate() : d.getDate();
    var path = root + '/' + y + '/' + pad2(m) + '/' + pad2(day);
    if (!seen[path]) {
        seen[path] = true;
        out.push(path);
    }
}

function codexSessionCandidateDirs(env, sinceMs) {
    var root = AGENTS.sessionsDir(env, 'codex') || CODEX_SESSIONS_DIR;
    var now = Date.now();
    var start = (sinceMs || now) - 60000;
    var offsets = [-86400000, 0, 86400000];
    var dirs = [];
    var seen = {};
    for (var i = 0; i < offsets.length; i++) {
        addCodexDateDir(dirs, seen, root, start + offsets[i], false);
        addCodexDateDir(dirs, seen, root, now + offsets[i], false);
        addCodexDateDir(dirs, seen, root, start + offsets[i], true);
        addCodexDateDir(dirs, seen, root, now + offsets[i], true);
    }
    return dirs;
}

function codexSessionCandidates(env, sinceMs) {
    if (!env.fs || !env.fs.readDirStat) return [];
    var candidates = [];
    var minTs = (sinceMs || 0) - 60000;
    var dirs = codexSessionCandidateDirs(env, sinceMs);
    for (var di = 0; di < dirs.length; di++) {
        var ddir = dirs[di];
        var files = env.fs.readDirStat(ddir) || [];
        for (var fi = 0; fi < files.length; fi++) {
            if (files[fi].isDir) continue;
            var parsed = parseCodexRolloutName(files[fi].name);
            if (!parsed || parsed.ts < minTs) continue;
            candidates.push({ id: parsed.id, ts: parsed.ts, path: ddir + '/' + files[fi].name });
        }
    }
    return candidates;
}

function agentSessionCandidates(env, provider, since) {
    return provider === 'antigravity' ? AGENTS.antigravitySessions(env) : codexSessionCandidates(env, since);
}

function resolvePendingAgentSession(env, s, frame) {
    var pending = s.pendingAgentDetects || {};
    // The old singleton detector could bind another tab's newest file.
    s.pendingAgentDetect = null;
    var now = Date.now();
    for (var slot in pending) {
        var p = pending[slot];
        var map = env.cacheShared('sessionTabs') || {};
        if (!frameTermAlive(frame, env, p.tab) || now >= p.until || map[p.tempKey] !== p.tab) {
            delete pending[slot]; continue;
        }
        if (now < p.nextScanAt) continue;
        p.nextScanAt = now + AGENT_DETECT_SCAN_MS;
        var candidates = agentSessionCandidates(env, p.provider, p.since).filter(function(it) {
            if ((p.known || []).indexOf(it.id) >= 0 || map[p.provider + ':' + it.id] != null) return false;
            if (p.provider === 'codex' && p.prompt) {
                var title = CODEX_TITLES.title(env, it.path, it.ts, null);
                var prompt = p.prompt.split('\n')[0].trim();
                if (prompt.length > 80) prompt = prompt.slice(0, 77) + '...';
                return title.found && title.title === prompt;
            }
            return true;
        });
        // Never guess between multiple new conversations.
        if (candidates.length !== 1) continue;
        var competing = Object.keys(pending).some(function(k) {
            return k !== slot && pending[k].provider === p.provider &&
                (p.provider === 'antigravity' || !p.prompt || !pending[k].prompt || pending[k].prompt === p.prompt);
        });
        if (competing) continue;
        AGENTS.bindTab(env, p.tab, p.provider, candidates[0].id);
        delete pending[slot];
    }
    s.pendingAgentDetects = pending;
    if (Object.keys(pending).length) env.timer(AGENT_DETECT_SCAN_MS);
}

function normalizeHandoff(h) {
    h.provider = h.provider || 'claude';
    h.action = h.action || 'resume';
    h.sessionId = h.sessionId == null ? '' : String(h.sessionId);
    h.prompt = h.prompt == null ? '' : String(h.prompt);
    h.cwd = h.cwd == null ? '' : String(h.cwd);
    h.command = typeof h.command === 'string' ? h.command : '';
    return h;
}

// In memory first (lib/_agents.js handoff(): the in-app producers and the
// control protocol's terminal.handoff). The file is the old way in, read
// only while the legacy triggers are on (__bcpLegacyFiles): it sits on
// shared storage any app can write, so it may not name a shell command.
function readAgentHandoff(env) {
    var mem = AGENTS.takeHandoff(env);
    if (mem) return normalizeHandoff(mem);
    if (typeof __bcpLegacyFiles === 'function' && !__bcpLegacyFiles()) return null;
    var raw = env.fs.read(AGENT_HANDOFF);
    var text = raw != null ? raw.replace(/^\s+|\s+$/g, '') : '';
    if (!text) return null;
    env.fs.write(AGENT_HANDOFF, '');
    try {
        var h = JSON.parse(text);
        if (!h || typeof h !== 'object') return null;
        if (h.provider === 'shell') {
            env.log('agent handoff: a shell command from ' + AGENT_HANDOFF + ' refused');
            return null;
        }
        delete h.command;
        h.provider = h.provider || 'claude';
        h.action = h.action || 'resume';
        h.sessionId = h.sessionId || '';
        h.prompt = h.prompt || '';
        h.command = typeof h.command === 'string' ? h.command : '';
        return h;
    } catch (e) {
        env.log('bad agent handoff json: ' + e);
        return null;
    }
}

function drawTermLines(ctx, env, x, y, w, h, tabId, screen, frame) {
    if (!screen) screen = frameTermScreen(frame, env, tabId);
    if (!screen) return;

    ctx.setFont(TERM_FONT, 'mono');
    ctx.setColor(THEME.ink);
    var m = ctx.measureText('M');
    var cellW = m.width;
    var cellH = m.height + TERM_CELL_LEAD;

    var cols = Math.floor(w / cellW);
    var rows = Math.floor(h / cellH);
    if (cols < 1) cols = 1;
    if (rows < 1) rows = 1;

    if (cols !== screen.cols || rows !== screen.rows) {
        frameTermResize(frame, env, cols, rows, tabId);
        cols = Math.min(cols, screen.cols);
        rows = Math.min(rows, screen.rows);
    }

    var selected = !!terminalSelection(env, tabId);
    var drawRows = Math.min(screen.rows, rows);

    for (var r = 0; r < drawRows; r++) {
        var isCursorRow = !selected && screen.cursorVisible && screen.cursorRow === r && !screen.scrolled;
        drawTermRow(ctx, screen.lines[r], screen.attrs[r], x, y + r * cellH, cols, cellW, cellH,
                    selected, isCursorRow ? screen.cursorCol : -1);
        if (!selected) drawRowLinks(ctx, env, termRowLinks(tabId, r), x, y + r * cellH, cellW, cellH);
    }
}

// One terminal row at (x, ly): inverse cells, an optional cursor cell, text.
// Shared by the live screen and the scrollback texture (drag scrolling).
var ATTR_INVERSE = 2;
function drawTermRow(ctx, text, rowAttrs, x, ly, cols, cellW, cellH, selected, cursorCol) {
    // Hosts emit one Unicode scalar per cell, including wide-cell padding.
    var line = Array.from(text || '');
    if (cursorCol >= 0) ctx.fillRect(x + cursorCol * cellW, ly, cellW, cellH);
    if (selected && line.length) ctx.fillRect(x, ly, Math.min(cols, line.length) * cellW, cellH);
    if (rowAttrs && !selected) {
        for (var c = 0; c < cols; c++) {
            if (rowAttrs[c] & ATTR_INVERSE) ctx.fillRect(x + c * cellW, ly, cellW, cellH);
        }
    }
    for (var c = 0; c < line.length && c < cols; c++) {
        var ch = line[c];
        var isInverse = selected || (rowAttrs && (rowAttrs[c] & ATTR_INVERSE));
        var isCursor = c === cursorCol;
        if (ch === ' ' && !isInverse && !isCursor) continue;
        if (isInverse || isCursor) ctx.setColor(THEME.bg);
        ctx.fillText(ch, x + c * cellW, ly);
        if (isInverse || isCursor) ctx.setColor(THEME.ink);
    }
}

// --- Drag scrolling (scrollback follows the finger) -------------------------
//
// A vertical drag on the terminal body scrolls the scrollback by whole lines.
// What the finger moves depends on the layer cadence:
//
//   VSYNC (Android GL, iOS)   the first drag event asks for one render; its
//                             layout() probes up to a screen of scrollback
//                             above and below (termScroll and back) and adds
//                             those rows as cards above/below the live ones
//                             in the body group (termTree). Every further
//                             drag event only moves the body group's cy with
//                             ui.to() -- no JS render; the still view group
//                             clips it under the header. On release the PTY
//                             view scrolls by the nearest whole line, the
//                             body settles onto that line boundary, and the
//                             layout after the settle shows the scrolled
//                             screen with the body back at rest, in one frame.
//   INK (Kindle, Minimal)     nothing is drawn while the finger is down; the
//                             release scrolls by the lines dragged and repaints
//                             once. Only the rows that changed get new cards.
//
// A fling (kernel 'swipe') scrolls by what the finger moved, at least the old
// 12 lines, and cuts (no settle).
// Drags that start on a zone (header, keyboard, joystick, an inline widget)
// or run horizontally are left to the existing handlers.
var SB_SETTLE_MS = 140;
var SB_FLING_LINES = 12;
var _termRect = null;       // body geometry from the last render
var _sb = null;             // live drag-scroll gesture

function sbLayered(env) {
    var L = env.layers;
    return !!(L && typeof L.to === 'function' && uiTreeMode(env) &&
              !isEmbedded(env) && layersAnimate(env));
}

// How far termScroll(k) really moved the view: the largest j <= |k| for which
// the new screen is the old one shifted by j rows (the C side clamps at both
// ends of the scrollback and does not report its offset). -1 = no shift fits
// (output arrived in between).
function sbShift(prev, next, k) {
    var n = Math.min(prev.length, next.length), ak = Math.abs(k);
    for (var j = ak; j >= 0; j--) {
        var ok = true;
        for (var r = 0; r + j < n && ok; r++) {
            ok = k > 0 ? next[r + j] === prev[r] : next[r] === prev[r + j];
        }
        if (ok) return j;
    }
    return -1;
}

// Up to `limit` rows above (dir 1) or below (dir -1) the view, and the view
// put back where it was. Returns {lines, attrs}, top to bottom.
function sbProbe(env, tab, orig, dir, limit) {
    var rows = orig.lines.length;
    var step = Math.max(1, Math.floor(rows / 2));
    var cur = orig, moved = 0;
    while (moved < limit) {
        var k = Math.min(step, limit - moved);
        env.termScroll(dir * k, tab);
        var next = env.termGetLines(tab);
        if (!next || !next.lines) break;
        var j = sbShift(cur.lines, next.lines, dir * k);
        if (j < 0) j = k;
        moved += j;
        cur = next;
        if (j < k) break;
    }
    // Back to the original view. At the bottom the C clamp makes it exact.
    if (!orig.scrolled) env.termScroll(-1000000, tab);
    else if (moved) env.termScroll(-dir * moved, tab);
    var out = { lines: [], attrs: [] };
    if (moved <= 0) return out;
    var from = dir > 0 ? 0 : rows - moved;
    for (var r = from; r < from + moved; r++) {
        out.lines.push(cur.lines[r] || '');
        out.attrs.push(cur.attrs ? cur.attrs[r] : null);
    }
    return out;
}

function sbDiscard(env) {
    _sb = null;
}

// layout() side: the live gesture for this tab, its scrollback probed on the
// first frame of the drag; a settle that has run out ends it here, so the
// scrolled screen and the body back at rest land in the same frame.
function sbTreeGesture(env, tab, screen) {
    var g = _sb;
    if (!g || !g.layered) return null;
    if (g.tab !== tab || !sbLayered(env)) { sbDiscard(env); return null; }
    if (g.settleUntil && Date.now() >= g.settleUntil) { sbDiscard(env); return null; }
    if (g.built || !g.pending) return g;
    g.pending = false;
    var R = _termRect;
    var above = sbProbe(env, tab, screen, 1, screen.rows);
    var below = screen.scrolled ? sbProbe(env, tab, screen, -1, screen.rows) : { lines: [], attrs: [] };
    g.A = above.lines.length; g.B = below.lines.length;
    // Nothing to scroll to: the gesture goes on unlayered (scrolls on release).
    if (!g.A && !g.B) { g.layered = false; return null; }
    g.above = above; g.below = below; g.screen = screen; g.cellH = R.cellH;
    g.built = true;
    sbMove(env, 0);
    return g;
}

function sbClampDy(g, dy) {
    if (!g.built) return dy;
    return Math.max(-g.B * g.cellH, Math.min(g.A * g.cellH, dy));
}

function sbMove(env, duration) {
    var g = _sb;
    if (!g || !g.built || _bodyRest === null) return;
    var dy = g.lines != null ? g.lines * g.cellH : sbClampDy(g, g.dy);
    _bodyDy = dy;
    ui.to(env, 'body', { cy: _bodyRest + dy, duration: duration });
}

// onInput side. Returns undefined when the event is not a drag scroll.
function sbInput(env, s, frame, tab, ev) {
    var input = env.input || {};
    var kind = ev && ev.kind;
    if (kind !== 'drag' && kind !== 'dragend') return undefined;
    var drag = input.drag;
    var R = _termRect;
    if (!drag || !R) return undefined;
    // The release arrives as 'dragend' or as a 'drag' with drag.ended set.
    var release = kind === 'dragend' || !!drag.ended;
    if (!release && !drag.active) return undefined;
    var gid = input.touch && input.touch.gestureId != null ? input.touch.gestureId : -1;
    var g = _sb;
    if (g && g.settleUntil && !release) {
        // A new finger while the last one settles: the view is already scrolled.
        sbDiscard(env);
        g = null;
    }
    if (g && g.gid !== gid) { sbDiscard(env); g = null; }
    var dx = (drag.x || 0) - (drag.startX || 0), dy = (drag.y || 0) - (drag.startY || 0);
    if (!g) {
        if ((input.pressed && input.pressed !== 'term_body' && !isTermLinkHit(input.pressed)) || s.menuOpen || terminalSelection(env, tab)) return undefined;
        if (drag.startY < R.y || drag.startY >= R.y + R.h) return undefined;
        g = _sb = { gid: gid, tab: tab, dy: dy, horizontal: Math.abs(dx) > Math.abs(dy),
                    layered: false, pending: false, built: false };
        if (!g.horizontal && !release && sbLayered(env)) {
            g.layered = true;
            g.pending = true;
            return true;        // one render builds the cards
        }
    }
    if (g.horizontal) {
        if (release) _sb = null;
        return undefined;
    }
    g.dy = dy;
    if (!release) {
        if (g.built) sbMove(env, 0);
        return false;           // the card moves on its own; INK draws nothing
    }
    // Release: scroll by the nearest whole line of what the finger moved.
    var cellH = R.cellH || 1;
    var lines = Math.round(sbClampDy(g, dy) / cellH);
    if (lines) frameTermScroll(frame, env, lines, tab);
    if (g.built) {
        // Settle onto the line boundary (or back home for a short drag).
        g.lines = lines;
        sbMove(env, SB_SETTLE_MS);
        g.settleUntil = Date.now() + SB_SETTLE_MS;
        env.timeout(SB_SETTLE_MS + 20);
        return false;
    }
    sbDiscard(env);
    return !!lines || g.layered;
}

function termScreenHasText(screen) {
    if (!screen || !screen.lines) return false;
    for (var i = 0; i < screen.lines.length; i++) {
        var line = screen.lines[i] || '';
        if (line.replace(/\s+/g, '').length > 0) return true;
    }
    return false;
}

function compactScreenText(screen) {
    if (!screen || !screen.lines) return '';
    var out = [];
    for (var i = 0; i < screen.lines.length; i++) {
        var line = String(screen.lines[i] || '').replace(/\s+$/g, '');
        if (line.replace(/\s+/g, '').length > 0) out.push(line);
    }
    return out.join('\n');
}

function isAgentFooterLine(line) {
    line = String(line || '').replace(/^\s+|\s+$/g, '');
    if (!line) return true;
    if (/^gpt-[^ ]+\s+.*[·]\s+\//.test(line)) return true;
    if (/^[a-z0-9._-]+\s+default\s+[·]\s+\//i.test(line)) return true;
    if (/^\d+% context/i.test(line)) return true;
    if (/^cwd\s+/i.test(line)) return true;
    return false;
}

function lastVisibleLine(text) {
    var lines = String(text || '').split('\n');
    var fallback = '';
    for (var i = lines.length - 1; i >= 0; i--) {
        var line = lines[i].replace(/^\s+|\s+$/g, '');
        if (!line) continue;
        if (!fallback) fallback = line;
        if (isAgentFooterLine(line)) continue;
        return line.length > 120 ? line.substring(0, 117) + '...' : line;
    }
    return fallback.length > 120 ? fallback.substring(0, 117) + '...' : fallback;
}

function classifyAgentScreen(text, changed) {
    var lower = String(text || '').toLowerCase();
    if (/device auth|device-auth|login|log in|sign in|authenticate|api key|oauth|browser/.test(lower)) return 'auth';
    if (/approval|allow|deny|continue\?|y\/n|yes\/no|press enter|waiting for input/.test(lower)) return 'waiting';
    if (/error|failed|exception|denied|blocked/.test(lower)) return 'blocked';
    if (changed || /esc to interrupt|interrupt|thinking|running|executing|applying|editing|writing|reading/.test(lower)) return 'working';
    return 'waiting';
}

function agentTrackName(provider, id, tab) {
    provider = provider || 'agent';
    id = id || '';
    var shortId = id;
    var parts = id.split(':');
    if (parts.length > 1) shortId = parts[parts.length - 1];
    if (shortId.length > 10) shortId = shortId.substring(0, 4) + '..' + shortId.substring(shortId.length - 4);
    return provider.charAt(0).toUpperCase() + provider.slice(1) + (shortId ? ' ' + shortId : ' tab ' + tab);
}

// Age since the tab's screen last changed, as the job strip shows it ("4m").
function agentJobAge(sinceMs, now) {
    var sec = Math.max(0, Math.floor((now - sinceMs) / 1000));
    if (sec < 60) return sec + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm';
    return Math.floor(sec / 3600) + 'h';
}

// One background job per live agent tab (docs/background-jobs.md). service.jobs
// reads these to drive the foreground service + wake lock; the launcher strip
// and app.jobs display them. Debounced per tab: re-set on a state change or
// every AGENT_JOB_HEARTBEAT_MS so the service's staleness check stays fed.
function publishAgentJobs(env, tracks, now) {
    if (!env.cacheShared) return;
    var seen = {};
    for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        var jobId = 'agent:' + t.key;
        seen[jobId] = true;
        var age = agentJobAge(t.lastVisibleChange, now);
        var detail = bell.jobDetail(env, t.index, t.state + ' ' + age);
        var existing = jobs.get(env, jobId);
        var stale = !existing || now - (existing.updatedAt || 0) >= AGENT_JOB_HEARTBEAT_MS;
        if (!stale && existing.meta && existing.meta.agentState === t.state && existing.detail === detail) continue;
        jobs.set(env, jobId, {
            kind: 'agent',
            label: t.provider + ': ' + t.short,
            detail: detail,
            progress: null,
            state: t.state === 'working' ? 'running' : 'waiting',
            wake: t.state === 'working',
            owner: 'app.terminal@full()',
            meta: { tab: t.index, agentState: t.state }
        });
    }
    // Tabs whose process is gone: drop their jobs.
    var mine = jobs.byKind(env, 'agent');
    for (var j = 0; j < mine.length; j++) {
        if (!seen[mine[j].id] && mine[j].owner === 'app.terminal@full()') jobs.remove(env, mine[j].id);
    }
}

function publishTerminalAgentStatus(env, s, activeTab, frame) {
    if (!env.fs || !env.fs.write || !env.cacheShared) return;
    var now = Date.now();
    var sessionTabs = env.cacheShared('sessionTabs') || {};
    var prev = env.cache('terminalAgentStatusPrev') || {};
    var tracks = [];
    var nextPrev = {};
    var working = 0, waiting = 0, auth = 0, blocked = 0;

    for (var key in sessionTabs) {
        var tab = sessionTabs[key];
        if (tab == null || !frameTermAlive(frame, env, tab)) continue;
        var parts = String(key).split(':');
        var provider = parts.shift() || 'agent';
        var id = parts.join(':');
        var screen = frameTermScreen(frame, env, tab);
        var text = compactScreenText(screen);
        var sig = text.substring(Math.max(0, text.length - 800));
        var old = prev[key] || {};
        var changed = old.sig && old.sig !== sig;
        var lastChanged = changed || !old.lastChanged ? now : old.lastChanged;
        var state = classifyAgentScreen(text, changed);
        var detail = lastVisibleLine(text);
        var trackName = agentTrackName(provider, id, tab);
        if (state === 'working') working++;
        else if (state === 'auth') auth++;
        else if (state === 'blocked') blocked++;
        else waiting++;

        nextPrev[key] = { sig: sig, lastChanged: lastChanged };
        tracks.push({
            id: 'local:' + key,
            source: 'local',
            provider: provider,
            session: provider,
            index: tab,
            name: trackName,
            key: key,
            short: trackName.indexOf(' ') > 0 ? trackName.slice(trackName.indexOf(' ') + 1) : trackName,
            state: state,
            status: state,
            detail: detail,
            command: provider,
            path: '/storage/emulated/0/berry-os',
            active: tab === activeTab,
            lastVisibleChange: lastChanged,
            keepAliveUntil: state === 'working' ? now + 600000 : 0
        });
    }

    var payload = {
        ok: true,
        ts: now,
        runner: {
            foreground: tracks.length > 0,
            wakeLock: working > 0,
            active: tracks.length,
            working: working,
            waiting: waiting,
            auth: auth,
            blocked: blocked
        },
        windows: tracks,
        tracks: tracks
    };
    var json = JSON.stringify(payload);
    var lastJson = env.cache('terminalAgentStatusJson') || '';
    var lastWrite = env.cache('terminalAgentStatusWriteAt') || 0;
    if (json !== lastJson || now - lastWrite > AGENT_STATUS_WRITE_MS) {
        env.fs.write(AGENT_RUNNER_STATUS, json);
        env.cache('terminalAgentStatusJson', json);
        env.cache('terminalAgentStatusWriteAt', now);
    }
    env.cache('terminalAgentStatusPrev', nextPrev);

    // Keepalive moved to service.jobs: it reads these jobs and is the only
    // caller of agentRunnerSync/agentRunnerStop.
    publishAgentJobs(env, tracks, now);
}

function termLooksNewborn(screen) {
    if (!screen || termScreenHasText(screen)) return false;
    return screen.cursorRow <= 1 && screen.cursorCol <= 1;
}

var BLANK_RESCUE_MS = 6000;

function rescueBlankShell(env, s, tabId, screen, frame) {
    s.blankSince = s.blankSince || {};
    s.blankRescue = s.blankRescue || {};
    var key = String(tabId);

    if (termScreenHasText(screen)) {
        delete s.blankSince[key];
        delete s.blankRescue[key];
        return false;
    }

    if (!termLooksNewborn(screen)) {
        return false;
    }

    var now = Date.now();
    if (!s.blankSince[key]) s.blankSince[key] = now;
    if (ownShell(env)) {
        s.blankRescue[key] = s.blankRescue[key] || now;
        return true;
    }
    // A first start after an update (node warming the codex proxy, a cold
    // /sdcard) can take a few seconds before bash prints anything. Typing the
    // exec line into a shell that is only slow lands it in the tty buffer,
    // it runs once bash is up, and the replacement bash came up without its
    // first prompt (seen on the A142): the tab looked frozen. Only a shell
    // still blank after BLANK_RESCUE_MS is treated as dead.
    if (!s.blankRescue[key] && now - s.blankSince[key] > BLANK_RESCUE_MS) {
        frameTermWrite(frame, env, 'exec "${PREFIX:-/data/data/com.vibe.os/files/usr}/bin/bash" --rcfile "${HOME:-/sdcard/berry-os}/.profile" -i\r', tabId);
        s.blankRescue[key] = now;
        env.timer(250);
        return true;
    }

    env.timer(250);
    return false;
}

// Slots with a live PTY, in order. Slots are PTY ids and never renumber, so a
// closed (or exited) middle tab leaves a gap; the title, pager, swipe and
// RS+digit all count positions in this list, not slot numbers.
function aliveTabs(env, frame) {
    var list = [];
    for (var i = 0; i < MAX_TABS; i++) {
        if (frameTermAlive(frame, env, i)) list.push(i);
    }
    return list;
}

function tabCount(env, frame) {
    return Math.max(aliveTabs(env, frame).length, 1);
}

// Position of the active tab among the live ones (0 when none is live yet).
function tabPos(env, s, frame) {
    var i = aliveTabs(env, frame).indexOf(s.activeTab);
    return i < 0 ? 0 : i;
}

// Step to the live tab `delta` positions away; false at either end.
function stepTab(env, s, frame, delta) {
    var list = aliveTabs(env, frame);
    var next = list[list.indexOf(s.activeTab) + delta];
    if (next == null) return false;
    setActiveTab(s, next);
    return true;
}

// Kill the active tab and land on its right neighbour (else the left one).
// The last tab is not closed: the screen would just respawn a shell.
function closeActiveTab(env, s, frame) {
    var list = aliveTabs(env, frame);
    if (list.length < 2) return false;
    var tab = s.activeTab;
    var i = list.indexOf(tab);
    frameTermKill(frame, env, tab);
    AGENTS.forgetTab(env, tab);   // the same path as the control protocol's terminal.close
    setActiveTab(s, i + 1 < list.length ? list[i + 1] : list[Math.max(0, i - 1)]);
    s.tabCount = list.length - 1;
    return true;
}

function setActiveTab(s, tab) {
    if (tab == null || tab < 0) tab = 0;
    if (tab >= MAX_TABS) tab = MAX_TABS - 1;
    // Nothing to blur here: an inline widget on the tab we just left stops
    // rendering, and the runtime drops focus whose owner did not render.
    s.activeTab = tab;
}

function syncTabs(env, s, frame) {
    var count = tabCount(env, frame);
    s.tabCount = count;

    var active = s.activeTab;
    if (active == null || active < 0 || active >= MAX_TABS) {
        setActiveTab(s, 0);
        active = 0;
    }

    if (frameTermAlive(frame, env, active)) return s.activeTab;

    for (var i = 0; i < MAX_TABS; i++) {
        if (frameTermAlive(frame, env, i)) {
            setActiveTab(s, i);
            return s.activeTab;
        }
    }

    setActiveTab(s, 0);
    return s.activeTab;
}

// Right-side header actions for the current state. Same {label,id} shape the
// stdlib drawHeader consumes; ids match the existing env.input.hit dispatch.
function headerActions(env, s) {
    var acts = [];
    if (s.tabCount < MAX_TABS) acts.push({ label: 'New tab', id: 'new_tab' });
    if (s.tabCount > 1) acts.push({ label: 'Close tab', id: 'close_tab' });
    acts.push({ label: 'Keyboard', id: 'keyboard_btn' });
    // A visible Paste: RS+V needs the right Shift, which the Minimal Phone
    // does not always report as such (a sign-in code ended up as a typed "v").
    if (env.clipboard && env.clipboard.get) acts.push({ label: 'Paste', id: 'paste_btn' });
    // Always there in skip mode: it is the only way back to the full install
    // (without the archive it opens the setup screen, which says where to
    // put it).
    if (!ownShell(env) && (s.setupMode === 'skip' || fileExists(env, BOOTSTRAP_SD))) acts.push({ label: 'Reinstall', id: 'reinstall_bs' });
    if (bell.soundSupported(env)) acts.push({ label: bell.soundOn(env) ? 'Mute alerts' : 'Alert sound', id: 'bell_sound' });
    acts.push({ label: 'Info', id: 'info_btn' });
    return acts;
}

// Right edge of the Back chevron + label, using drawHeader's own metrics.
function headerBackRight(ctx, env) {
    ctx.setFont(FONT.back);
    var iconSz = uiIconSize(env, FONT.back, { min: FONT.back, max: Math.round(FONT.back * 1.8), px: true });
    return PAD + iconSz + Math.floor(GAP / 2) + ctx.measureText('Back').width;
}

// Header action button height. drawHeader sizes its own action buttons from
// the font (FONT.back + 14, i.e. 61px at uiScale 2.6) with an unscaled 12px
// h-pad, which lands under the physical touch minimum on a dense phone. The
// strip is drawn locally (drawTerminalHeader) so the height follows
// uiTouchSize and the widths follow measured text.
function headerActionH(env) {
    return uiTouchSize(env, 48);
}

// True when all action buttons fit the header band beside Back + title, using
// the same buttonWidth() metrics drawTerminalHeader lays out with, so the
// inline/overflow decision matches what actually gets drawn.
function headerActionsFit(ctx, env, title, acts) {
    var W = env.w;
    var backW = headerBackRight(ctx, env);
    ctx.setFont(FONT.title, 'bold');
    var titleW = ctx.measureText(title).width;
    ctx.setFont(FONT.back);
    var total = 0;
    for (var i = 0; i < acts.length; i++) {
        total += buttonWidth(ctx, acts[i].label);
        if (i > 0) total += GAP;
    }
    var avail = (W - PAD) - (backW + GAP + titleW + GAP);
    return total <= avail;
}

// Back chrome, band and rule still come from stdlib drawHeader; only the right
// side actions and the title placement beside them are laid out here, so the
// buttons can carry a real touch-sized height and text-measured width. Returns
// the content-top y, exactly like drawHeader.
function drawTerminalHeader(ctx, env, title, acts) {
    var slot = {};
    var headerY = drawHeader(ctx, env, title, { titleReserveOnly: true, titleSlot: slot });
    if (!slot.h) return headerY;  // embedded: drawHeader drew no chrome
    var W = env.w;
    var ruleY = headerY - GAP - RULE;          // the band the header owns
    var ah = Math.min(headerActionH(env), ruleY);
    var ay = Math.max(0, Math.min(ruleY - ah, Math.round(slot.y + slot.h / 2 - ah / 2)));

    ctx.setFont(FONT.back);
    var ar = W - PAD;
    for (var i = 0; i < acts.length; i++) {
        var act = acts[i];
        if (!act) continue;
        var aw = act.icon ? ah : buttonWidth(ctx, act.label);
        var ax = ar - aw;
        var ap = pressing(env, ax, ay, aw, ah);
        ctx.setColor(THEME.ink);
        if (ap) { ctx.fillRect(ax, ay, aw, ah); ctx.setColor(THEME.bg); }
        if (act.icon) {
            drawIcon(ctx, act.icon, ax, ay, aw, ah);
        } else {
            var am = ctx.measureText(act.label);
            ctx.fillText(act.label, ax + Math.floor((aw - am.width) / 2),
                ay + Math.floor((ah - am.height) / 2));
        }
        ctx.setColor(THEME.ink);
        if (act.id) env.hitZone(ax, ay, aw, ah, act.id);
        ar = ax - GAP;
    }

    // Title centered in the band left of the strip (drawHeader's rule, redone
    // here because the strip it reserved is not the one that got drawn).
    var bandL = headerBackRight(ctx, env) + GAP;  // sets FONT.back, so re-set below
    ctx.setFont(FONT.title, 'bold');
    var bandW = Math.max(0, ar - bandL);
    var titleText = truncateText(ctx, title, bandW);
    var tm = ctx.measureText(titleText);
    ctx.setColor(THEME.ink);
    ctx.fillText(titleText, bandL + Math.floor((bandW - tm.width) / 2), slot.y);
    return headerY;
}

function showTerminalPager(env, s) {
    return s.tabCount > 1 && env.h >= TERMINAL_PAGER_MIN_H;
}

// Overflow dropdown: a right-anchored panel listing the actions as rows. Drawn
// last so it overlays the terminal; item hitZones register last so they win
// over anything beneath. A full-screen scrim zone behind it dismisses on an
// outside tap. Items reuse the same ids, so the normal hit dispatch handles them.
function drawHeaderMenu(ctx, env, acts, headerY) {
    var W = env.w;
    env.hitZone(0, 0, W, env.h, 'menu_scrim');
    // Rows are touch targets: at least uiTouchSize tall, and wide enough for
    // the labels at the current scale (600x800 keeps the old 52/220).
    ctx.setFont(FONT.body);
    var labelW = 0;
    for (var mi = 0; mi < acts.length; mi++) labelW = Math.max(labelW, ctx.measureText(acts[mi].label).width);
    var rowH = Math.max(52, headerActionH(env));
    var menuW = Math.max(220, Math.ceil(labelW) + PAD * 2);
    var pad = GAP;
    var menuH = acts.length * rowH + pad * 2;
    var mx = W - PAD - menuW, my = headerY;
    ctx.setColor(THEME.bg); ctx.fillRect(mx, my, menuW, menuH);
    ctx.setColor(THEME.ink); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(mx, my, menuW, menuH); ctx.setLineWidth(1);
    ctx.setFont(FONT.body);
    for (var i = 0; i < acts.length; i++) {
        var ry = my + pad + i * rowH;
        var pressed = pressing(env, mx, ry, menuW, rowH);
        if (pressed) { ctx.fillRect(mx, ry, menuW, rowH); ctx.setColor(THEME.bg); }
        ctx.fillText(acts[i].label, mx + PAD, ry + Math.floor((rowH - FONT.body) / 2));
        if (pressed) ctx.setColor(THEME.ink);
        if (i < acts.length - 1) ctx.fillRect(mx, ry + rowH, menuW, RULE);
        env.hitZone(mx, ry, menuW, rowH, acts[i].id);
    }
}

// Where the full install comes from, in words a user can act on: the folder
// as a file manager shows it on the phone's own storage.
var BOOTSTRAP_NAME = 'bootstrap-aarch64.tar.gz';
var BOOTSTRAP_FOLDER = 'berry-os/vibe/';

// Setup choices. Every gap is a fraction of the measured line height, so the
// small hint under a button never runs into the next button on a dense
// screen (a fixed 28px gap did at DPI 420). Install is drawn disabled, with
// no hit zone, until the archive is there. s.setupFrom === 'skip' means the
// user came back here from Reinstall: "Basic shell only" and Back return to
// the shell they had.
function drawSetupScreen(ctx, env) {
    var s = env.state;
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var y = drawHeader(ctx, env, 'Terminal setup');
    var W = env.w;
    var bw = W - PAD * 2;
    var ready = fileExists(env, BOOTSTRAP_SD);

    // Centred, wrapped paragraph; returns nothing, advances y.
    function para(text, size, bold) {
        ctx.setFont(size, bold ? 'bold' : undefined);
        var lh = textHeight(ctx);
        var lines = wrapText(ctx, text, bw);
        for (var i = 0; i < lines.length; i++) {
            centerText(ctx, lines[i], y, W);
            y += lh + Math.round(lh * 0.3);
        }
    }
    function gap(size, k) { ctx.setFont(size); y += Math.round(textHeight(ctx) * k); }

    ctx.setFont(FONT.body);
    var bh = Math.max(uiTouchSize(env, 64), textHeight(ctx) + PAD * 2);

    y += PAD;
    para(s.setupFrom === 'skip' ? 'Basic shell in use.' : 'Shell environment not found.', FONT.body, true);
    para('The full install adds bash, git, node and the Claude, Codex and other agents.', FONT.body);
    gap(FONT.body, 0.8);

    ctx.setFont(FONT.body);
    if (ready) {
        drawButton(ctx, env, 'Install full environment', PAD, y, bw, bh, 'btn_sd');
    } else {
        // Disabled: dashed frame, no zone. The label stays black (e-ink: no
        // gray text); the hint below says why it cannot be tapped.
        // strokeRect ignores the dash; a closed polyline honours it.
        ctx.setLineWidth(uiLine(env, 2));
        ctx.setLineDash([uiPx(env, 8), uiPx(env, 6)]);
        ctx.strokePolyline([PAD, y, PAD + bw, y, PAD + bw, y + bh, PAD, y + bh], true);
        ctx.setLineDash([]);
        ctx.setLineWidth(1);
        var lbl = truncateText(ctx, 'Install full environment', bw - GAP * 2);
        var lm = ctx.measureText(lbl);
        ctx.fillText(lbl, PAD + Math.floor((bw - lm.width) / 2), y + Math.floor((bh - lm.height) / 2));
    }
    y += bh;
    gap(FONT.small, 0.5);
    para(ready ? BOOTSTRAP_NAME + ' found in ' + BOOTSTRAP_FOLDER + '.'
               : 'Copy ' + BOOTSTRAP_NAME + ' to the ' + BOOTSTRAP_FOLDER + ' folder on the phone storage first.',
         FONT.small);
    gap(FONT.body, 0.8);

    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Basic shell only', PAD, y, bw, bh, 'btn_sh');
    y += bh;
    gap(FONT.small, 0.5);
    para('No git and no agents. You can install later from the menu at the top right: Reinstall.', FONT.small);
}

// Back to the setup screen from Reinstall: kill every tab first, so the
// extraction gets tab 0 to itself.
function startBootstrapInstall(env, s, frame) {
    for (var ti = 0; ti < MAX_TABS; ti++) frameTermKill(frame, env, ti);
    s.setupMode = 'extracting';
    s.setupFrom = null;
    s.extractStarted = false;
    s.started = false;
    s.menuOpen = false;
    env.cacheShared('sessionTabs', null);
}

function drawExtractingScreen(ctx, env) {
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var y = drawHeader(ctx, env, 'Installing...');
    var frame = makeTermFrame();

    if (!env.state.extractStarted) {
        // Prefer vibe-os bash (accepts --rcfile from terminal.c). Fall back to
        // /system/bin/sh for first-time install when bash doesn't exist yet.
        frameTermStart(frame, env, fileExists(env, BASH_PATH) ? BASH_PATH : '/system/bin/sh', 0);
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
            frameTermWrite(frame, env, cmds[i] + '\r', 0);
        }
        env.timer(500);
    }

    var statusH = 30;
    var screen = frameTermScreen(frame, env, 0);
    drawTermLines(ctx, env, PAD, y, env.w - PAD * 2, env.h - y - statusH, 0, screen, frame);

    ctx.setFont(FONT.small);
    centerText(ctx, 'Press Enter when done', env.h - statusH + GAP, env.w);
}

function getShell(s, env) {
    if (hasLocalCommands(env)) return 'berrry-local';
    if (hostShell(env)) return hostShell(env);
    if (isKindleTerminal(env)) {
        if (terminalProfile(env) === 'codex' && fileExists(env, KINDLE_CODEX_SHELL)) {
            return KINDLE_CODEX_SHELL;
        }
        if (terminalProfile(env) === 'claude' && fileExists(env, KINDLE_CLAUDE_SHELL)) {
            return KINDLE_CLAUDE_SHELL;
        }
        if (terminalProfile(env) === 'fx' && fileExists(env, KINDLE_FX_SHELL)) {
            return KINDLE_FX_SHELL;
        }
        return fileExists(env, KINDLE_ALPINE_SHELL) ? KINDLE_ALPINE_SHELL : KINDLE_SH;
    }
    if (s.setupMode === 'skip') return '/system/bin/sh';
    return BASH_PATH;
}

// Shortcut reference content as a flat op list so it can be measured and
// scrolled. h = section heading, r = row, g = blank gap.
var INFO_OPS = [
    ['h', 'Right Shift = Ctrl'],
    ['r', 'RS + letter  ->  Ctrl-letter'],
    ['g'],
    ['h', 'Claude Code'],
    ['r', 'RS+Bksp   Esc (cancel / dismiss)'],
    ['r', 'RS+T  todos      RS+O  verbose'],
    ['r', 'RS+R  history    RS+G  cancel'],
    ['r', 'Alt+Space  Shift+Tab (mode cycle)'],
    ['r', 'Alt+Enter  newline (multiline)'],
    ['g'],
    ['h', 'Shell'],
    ['r', 'RS+C ^C   RS+D ^D   RS+Z ^Z'],
    ['r', 'RS+A start    RS+E end'],
    ['r', 'RS+U clear ln RS+W del word'],
    ['r', 'RS+L clear    RS+R search'],
    ['r', 'RS+P prev     RS+N next'],
    ['g'],
    ['h', 'Tabs / Paste'],
    ['r', 'RS+V paste       RS+Space Tab'],
    ['r', 'RS+1..4 tab    swipe L/R tab'],
    ['g'],
    ['h', 'Arrows / Scroll'],
    ['r', 'RS+H left  RS+J down  RS+K up'],
    ['r', 'RS+L right (full-screen apps)'],
    ['r', 'RS+M page dn   swipe up/dn scroll'],
    ['g'],
    ['h', 'Symbols (missing keys)'],
    ['r', 'RS+N /   RS+. /   RS+I |'],
    ['r', 'RS+B \\   RS+X (   RS+Q )'],
    ['r', 'RS+F [   RS+S ]   RS+Y }'],
];

function infoOpHeight(op) {
    if (op[0] === 'h') return FONT.body + 6;
    if (op[0] === 'r') return FONT.small + 4;
    return GAP;
}

// Group the flat op list into sections (heading + its rows + trailing gap) so
// pagination never splits a section across pages.
function infoSections() {
    var secs = [], cur = null;
    for (var i = 0; i < INFO_OPS.length; i++) {
        var op = INFO_OPS[i];
        if (op[0] === 'h') { cur = [op]; secs.push(cur); }
        else if (cur) cur.push(op);
    }
    return secs;
}

function sectionHeight(sec) {
    var h = 0;
    for (var i = 0; i < sec.length; i++) h += infoOpHeight(sec[i]);
    return h;
}

function drawInfoScreen(ctx, env) {
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var top = drawHeader(ctx, env, 'Shortcuts');
    var pagerIndicatorH = uiCompactPagerHeight(env);
    var pagerH = pagerIndicatorH + GAP;
    var viewY = top + GAP;
    var viewH = env.h - viewY - pagerH;

    // Greedily pack whole sections into pages that fit the viewport.
    var secs = infoSections();
    var pages = [], cur = [], curH = 0;
    for (var i = 0; i < secs.length; i++) {
        var sh = sectionHeight(secs[i]);
        if (cur.length && curH + sh > viewH) { pages.push(cur); cur = []; curH = 0; }
        cur.push(secs[i]); curH += sh;
    }
    if (cur.length) pages.push(cur);

    var pg = env.state.infoPage || 0;
    if (pg >= pages.length) pg = pages.length - 1;
    if (pg < 0) pg = 0;

    env.state.infoPage = pg;

    var y = viewY;
    var page = pages[pg] || [];
    for (var s = 0; s < page.length; s++) {
        var sec = page[s];
        for (var o = 0; o < sec.length; o++) {
            var op = sec[o];
            if (op[0] === 'h') { drawCaps(ctx, env, op[1], PAD, y + infoOpHeight(op) - FONT.label - 4); }
            else if (op[0] === 'r') { ctx.setFont(FONT.small); ctx.fillText(op[1], PAD + GAP, y); }
            y += infoOpHeight(op);
        }
    }

    // Page indicator + chevrons (no-ops when there's a single page).
    drawPageIndicator(ctx, env, pg, pages.length, PAD, env.h - GAP - pagerIndicatorH, env.w - PAD * 2, pagerIndicatorH);
}

function inputHasValue(input) {
    if (!input) return false;
    if (input.hit || input.pressed || input.key || input.text || input.rawText) return true;
    if (input.touch && (input.touch.active || input.touch.down)) return true;
    if (input.swipe && input.swipe.active) return true;
    if (input.drag && (input.drag.active || input.drag.ended)) return true;
    return false;
}

// (assignInputObject / applyInputEvent used to be copied in here, byte for
// byte, from the stdlib. Deleting the copy is the point: the local loop that
// used them is what dropped the claim.)

function terminalJoystickKey(input, env) {
    input = input || {};
    if (input.pressed !== 'kbd:joy') return '';
    var drag = input.drag || {};
    if (!drag.ended) return '';
    var dx = (drag.x || 0) - (drag.startX || 0);
    var dy = (drag.y || 0) - (drag.startY || 0);
    var adx = Math.abs(dx);
    var ady = Math.abs(dy);
    var threshold = Math.max(18, Math.floor(Math.min(env.w || 0, env.h || 0) * 0.02));
    if (adx < threshold && ady < threshold) return '';
    if (adx >= ady) return dx < 0 ? 'left' : 'right';
    return dy < 0 ? 'up' : 'down';
}

function infoPageCount(env) {
    var pagerIndicatorH = uiCompactPagerHeight(env);
    var pagerH = pagerIndicatorH + GAP;
    var viewY = (env.state._headerY || 0) + GAP;
    var viewH = env.h - viewY - pagerH;
    var secs = infoSections();
    var pages = 0, curH = 0, curAny = false;
    for (var i = 0; i < secs.length; i++) {
        var sh = sectionHeight(secs[i]);
        if (curAny && curH + sh > viewH) {
            pages++;
            curH = 0;
            curAny = false;
        }
        curH += sh;
        curAny = true;
    }
    if (curAny) pages++;
    return Math.max(1, pages);
}

function handleInfoInput(env, s) {
    if (backPressed(env)) {
        s.showInfo = false;
        s.keyboardOpen = false;
        env.hideKeyboard && env.hideKeyboard();
        // claimed(): closing the info overlay is a sub-view dismissal. A bare
        // `true` only means "repaint", so the Back would ALSO reach the nav
        // stack and take the terminal with it.
        return claimed();
    }
    var pages = infoPageCount(env);
    var pg = s.infoPage || 0;
    var next = pg;
    var sw = env.input.swipe;
    if (sw && sw.active) {
        if (sw.dir === 'left' && next < pages - 1) next++;
        else if (sw.dir === 'right' && next > 0) next--;
    }
    if (env.input.hit === '_page_next' && next < pages - 1) next++;
    if (env.input.hit === '_page_prev' && next > 0) next--;
    if (next !== pg) {
        s.infoPage = next;
        return true;
    }
    return false;
}

function openModalHit(env, tab, hit, frame) {
    if (!hit || hit.indexOf('berrry_modal_') !== 0 || !env.cacheShared) return false;
    var row = parseInt(hit.slice('berrry_modal_'.length), 10);
    if (isNaN(row)) return false;
    var screen = frameTermScreen(frame, env, tab);
    var places = inlineW.scanWidgets(screen && screen.lines, screen && screen.cols);
    for (var i = 0; i < places.length; i++) {
        var p = places[i];
        if (p.modal && p.row === row) {
            env.hideKeyboard && env.hideKeyboard();
            env.cacheShared('_modalData', { spec: p.spec, params: p.params, tab: tab });
            env.cacheShared('_modalHdr', null);
            env.cacheShared('_modalActionFired', null);
            // Belt-and-suspenders: also pass the payload inline on the navigate
            // params so modal_host can recover even if the cacheShared read comes
            // back empty (older builds / no active widget on the write path).
            // navigate serializes params to ~1KB; a bare spec + small params fit,
            // and the full copy still rides in cacheShared for the common case.
            env.navigate('app.modal_host@full()', {
                k: '_modalData', spec: p.spec, params: p.params, tab: tab
            });
            return true;
        }
    }
    return false;
}

// Keys reach the terminal only when nothing else holds focus: the runtime
// routes a key to the focused widget, and an inline widget takes focus when the
// user taps it. The terminal used to track that itself (inlineFocusRow: which
// screen row held a widget, was it still there, had it been tapped, was Escape
// pressed) and gate its own PTY writes on it -- bookkeeping that only ever
// described one host's children, and that every other host would have had to
// repeat. Deleted in step 6; see docs/input-event-system.md.
//
// Note the soft keyboard is still NOT auto-shown on a body tap. The Minimal
// Phone has an always-present hardware QWERTY; popping the soft panel here both
// annoys and breaks hardware modifiers -- the connected IME swallows
// right-shift(->Ctrl) and Alt combos before native sees them. Use the Keyboard
// button to show it explicitly.
function handleTerminalKeyInput(env, s, tab, frame) {
    var hit = env.input.hit;
    var key = env.input.key;
    var text = env.input.rawText || env.input.text;
    var sym = env.input.sym;
    var alt = env.input.alt;
    var ctrl = env.input.ctrl;
    var keyCode = env.input.keyCode;
    var rawKeyCode = env.input.rawKeyCode;
    var command = env.input.command;
    var mod = sym || command || ctrl;
    var keyHandled = false;

    if (key === 'SelectAll') {
        var snapshot = env.termGetLines && env.termGetLines(tab, true);
        // Older hosts lack the optional complete-text snapshot; don't silently
        // copy just the viewport while claiming to select all scrollback.
        if (snapshot && typeof snapshot.text === 'string' && env.cache) {
            env.cache('_terminalSelection', {tab:tab, screen:snapshot});
            clearFrameTermScreen(frame, tab);
        }
        return true;
    }
    if (key === 'Copy' || key === 'Cut') {
        var selected = terminalSelection(env, tab);
        if (selected && env.clipboard && env.clipboard.set) env.clipboard.set(selected.screen.text);
        // Terminal output is read-only: Cut copies without deleting output or
        // sending control bytes to the running command.
        return true;
    }
    if (terminalSelection(env, tab) && (key || text || (hit && hit.indexOf('kbd:') === 0))) {
        clearTerminalSelection(env, frame, tab);
        if (key === 'Escape') return true;
    }


    if (hit === 'kbd:hide') {
        s.keyboardOpen = false;
        env.hideKeyboard && env.hideKeyboard();
        keyHandled = true;
    }

    if (!keyHandled) {
        var joyKey = terminalJoystickKey(env.input, env);
        if (joyKey) {
            frameTermKey(frame, env, joyKey, tab);
        } else if (key === 'Paste') {
            var pasted = env.clipboard && env.clipboard.get ? env.clipboard.get() : null;
            if (typeof pasted === 'string' && pasted.length) frameTermPaste(frame, env, normalizeClipboardPaste(pasted), tab);
        } else if (hit && hit.indexOf('kbd:ctrl-') === 0) {
            frameTermCtrl(frame, env, hit.slice('kbd:ctrl-'.length), tab);
        } else if (key === 'SelectLeft' || key === 'SelectRight' || key === 'SelectHome' || key === 'SelectEnd' || key === 'SelectUp' || key === 'SelectDown') {
            var modified = {SelectLeft:'D', SelectRight:'C', SelectHome:'H', SelectEnd:'F', SelectUp:'A', SelectDown:'B'};
            frameTermWrite(frame, env, '\x1b[1;2' + modified[key], tab);
        } else if (key === 'ArrowLeft') {
            frameTermKey(frame, env, 'left', tab);
        } else if (key === 'ArrowRight') {
            frameTermKey(frame, env, 'right', tab);
        } else if (key === 'ArrowUp') {
            frameTermKey(frame, env, 'up', tab);
        } else if (key === 'ArrowDown') {
            frameTermKey(frame, env, 'down', tab);
        } else if (key === 'Tab') {
            frameTermKey(frame, env, 'tab', tab);
        } else if (key === 'BackTab') {
            frameTermWrite(frame, env, '\x1b[Z', tab);
        } else if (key === 'PageUp') {
            frameTermKey(frame, env, 'pgup', tab);
        } else if (key === 'PageDown') {
            frameTermKey(frame, env, 'pgdown', tab);
        } else if (key === 'Home') {
            frameTermKey(frame, env, 'home', tab);
        } else if (key === 'End') {
            frameTermKey(frame, env, 'end', tab);
        } else if (key === 'Delete') {
            frameTermKey(frame, env, 'delete', tab);
        } else if (key === 'Escape') {
            // The on-screen keyboard's Esc is a key for the program (Claude,
            // Codex and Fx use it to cancel / go back); keep the keyboard up.
            frameTermWrite(frame, env, '\x1b', tab);
        } else if (alt && keyCode === KEYCODE.SPACE) {
            frameTermWrite(frame, env, '\x1b[Z', tab);
        } else if (alt && (key === 'Enter' || keyCode === KEYCODE.ENTER)) {
            frameTermWrite(frame, env, '\n', tab);
        } else if (mod && keyCode === KEYCODE.BACKSPACE) {
            frameTermWrite(frame, env, '\x1b', tab);
        } else if (mod && keyCode) {
            if (keyCode >= KEYCODE.DIGIT_1 && keyCode <= KEYCODE.DIGIT_4) {
                var nth = keyCode - KEYCODE.DIGIT_1;
                var live = aliveTabs(env, frame);
                if (nth < live.length) {
                    setActiveTab(s, live[nth]);
                } else if (nth === live.length && live.length < MAX_TABS) {
                    for (var fi = 0; fi < MAX_TABS; fi++) {
                        if (live.indexOf(fi) < 0) {
                            frameTermStart(frame, env, getShell(s, env), fi);
                            setActiveTab(s, fi);
                            s.tabCount = live.length + 1;
                            break;
                        }
                    }
                }
            } else if (keyCode === KEYCODE.V) {
                var lower = resolveShortcutKey(key);
                pasteSeq++;
                // Key and clipboard content stay out of logcat unless the
                // user turned verbose logs on (a paste is often a token).
                var verbose = verboseLogs(env);
                if (verbose) env.log('paste trigger #' + pasteSeq + ' key=' + key + ' keyCode=' + keyCode + ' rawKeyCode=' + rawKeyCode + ' lower=' + lower + ' alt=' + alt + ' sym=' + sym + ' command=' + command + ' ctrl=' + ctrl);
                var clip = env.clipboard && env.clipboard.get ? env.clipboard.get() : null;
                if (clip) {
                    if (verbose) env.log('paste value #' + pasteSeq + ' len=' + clip.length + ' prefix=' + clip.slice(0, 24));
                    clip = normalizeClipboardPaste(clip);
                    frameTermPaste(frame, env, clip, tab);
                } else {
                    env.log('clipboard.get() returned empty for trigger #' + pasteSeq);
                }
            } else if (keyCode === KEYCODE.SPACE) {
                frameTermKey(frame, env, 'tab', tab);
            } else {
                var resolved = resolveShortcutKey(key);
                var cc = ctrlCharForKeyCode(keyCode);
                // RS+L is Ctrl+L (clear) in a shell, but a full-screen app
                // (agy's [Previous] [Done]) needs a right arrow and there is
                // no other chord for it.
                var navScr = resolved === 'l' ? frameTermScreen(frame, env, tab) : null;
                if (navScr && navScr.altScreen) {
                    frameTermKey(frame, env, 'right', tab);
                } else if (cc) {
                    frameTermCtrl(frame, env, cc, tab);
                } else if (NAV_MAP[resolved]) {
                    frameTermKey(frame, env, NAV_MAP[resolved], tab);
                } else if (CHAR_MAP[resolved]) {
                    frameTermWrite(frame, env, CHAR_MAP[resolved], tab);
                }
            }
        } else if (key === 'Enter') {
            frameTermWrite(frame, env, '\r', tab);
        } else if (key === 'Backspace' && !text) {
            frameTermWrite(frame, env, '\x7f', tab);
        } else if (keyCode === KEYCODE.N && text === 'N') {
            frameTermWrite(frame, env, '/', tab);
        } else if (text && !mod) {
            frameTermWrite(frame, env, text, tab);
        }
    }

    return keyHandled || !!(hit || key || text || mod);
}

// iOS reports the real keyboard (env.system.keyboardInset is the docked
// keyboard's height whatever we asked for). When the user hides it (the iPad's
// hide key, a swipe down), it was up and now is not: drop keyboardOpen, or the
// next frame that asks again (any scroll repaints) pops it straight back up. A
// tap on the output opens it again on purpose.
function noteKeyboardDismissed(env, s) {
    if (!(env.capabilities && env.capabilities.ios)) return;
    var up = ((env.system && env.system.keyboardInset) || 0) > 0;
    var was = env.scratch('_kbUp');
    if (up === !!was) return;
    env.scratch('_kbUp', up);
    if (!up && was) s.keyboardOpen = false;
}

// The soft keyboard is re-requested every frame while it is open. Embedded
// (a split pane beside an app) only while the pane holds focus: a tap on the
// host app blurs it, and re-asking here would pop the keyboard straight back.
function wantsKeyboard(env, s) {
    noteKeyboardDismissed(env, s);
    return !!(s.keyboardOpen && env.showKeyboard && (!env.embedded || hasFocus(env)));
}

// Translate a completed tap into a mouse press/release for the Grok TUI.
// Let Berrry handle links, menus, gestures, and the keyboard as usual.
function grokTap(env, frame, tab, ev) {
    var r = _termRect, t = ev && ev.touch;
    if (!t || ev.kind !== 'tap' || !r || r.tab !== tab || terminalSelection(env, tab)) return false;
    var col = Math.floor((t.x - r.x) / r.cellW) + 1;
    var row = Math.floor((t.y - r.y) / r.cellH) + 1;
    if (!(col > 0 && row > 0 && col <= r.cols && row <= r.rows)) return false;
    var scr = frameTermScreen(frame, env, tab);
    if (!scr || !scr.mouse || !scr.mouseSgr || scr.scrolled) return false;
    if (!AGENTS.tabSessions(env, tab).some(function(a) { return a.provider === 'grok'; })) return false;
    var seq = '\x1b[<0;' + col + ';' + row;
    frameTermWrite(frame, env, seq + 'M' + seq + 'm', tab);
    return true;
}

function handleTerminalInput(env, frame, ev) {
    var s = env.state;
    if (!s || !inputHasValue(env.input)) return false;
    if (s.setupMode === null) {
        s.setupMode = ownShell(env) ? 'done' : (fileExists(env, BASH_PATH) ? 'done' : 'setup');
    }

    var key = env.input.key;
    var hit = env.input.hit;

    if (s.setupMode === 'setup') {
        var fromSkip = s.setupFrom === 'skip';
        // Reached from Reinstall in skip mode: Back returns to the basic
        // shell (claimed, a sub-view), not out of the terminal.
        if (fromSkip && backPressed(env)) { s.setupMode = 'skip'; s.setupFrom = null; return claimed(); }
        if (!fromSkip && handleBack(env)) return true;
        if ((hit === 'btn_sd' || key === '1') && fileExists(env, BOOTSTRAP_SD)) {
            if (fromSkip) startBootstrapInstall(env, s, frame);
            else s.setupMode = 'extracting';
            return true;
        }
        if (hit === 'btn_sh' || key === '2') { s.setupMode = 'skip'; s.setupFrom = null; return true; }
        return false;
    }
    if (s.setupMode === 'extracting') {
        if (handleBack(env)) {
            // claimed(): stepping back to the setup prompt is a sub-view move,
            // not an exit.
            frameTermKill(frame, env, 0);
            s.setupMode = 'setup';
            s.extractStarted = false;
            return claimed();
        }
        if (key === 'Enter') {
            frameTermKill(frame, env, 0);
            s.setupMode = 'done';
            s.started = false;
            s.extractStarted = false;
            return true;
        }
        return false;
    }

    if (s.showInfo) {
        return handleInfoInput(env, s);
    }

    var keyboardHit = hit && hit.indexOf('kbd:') === 0;
    var tab = syncTabs(env, s, frame);
    var changed = false;

    if (!hit && !s.menuOpen && grokTap(env, frame, tab, ev)) return true;
    if (hit === 'agent_retry') { retryAgentLaunch(env, s, frame); return true; }
    if (hit === 'agent_discard') {
        if (s.failedAgentLaunches) s.failedAgentLaunches.shift();
        return true;
    }
    if (hit === 'bell_go') {
        var rung = bellTab(env, s, frame);
        if (rung) { setActiveTab(s, rung.tab); bell.viewed(env, rung.tab); }
        return true;
    }
    if (hit === 'bell_sound') {
        s.menuOpen = false;
        bell.setSound(env, !bell.soundOn(env));
        return true;
    }
    if (hit === 'hdr_menu') { s.menuOpen = !s.menuOpen; return true; }
    if (hit === 'menu_scrim') { s.menuOpen = false; return true; }
    if (s.menuOpen && key === 'Escape') { s.menuOpen = false; return claimed(); }
    // The only way a terminal-spotted URL leaves the app: the user's tap on
    // the banner's Open. Dismiss remembers it so the same URL is not offered
    // again.
    if (hit === 'open_link' || hit === 'link_dismiss') {
        s.menuOpen = false;
        if (hit === 'open_link' && s.linkUrl) intents.openUrl(env, s.linkUrl);
        s.lastOpenedUrl = s.linkUrl;
        s.linkUrl = null;
        return true;
    }
    // A tapped link in the output: offered in the banner, never opened here.
    if (isTermLinkHit(hit) && ev && ev.kind === 'tap') {
        var tapped = _termLinks && _termLinks.urls[hit];
        s.menuOpen = false;
        if (tapped) s.linkUrl = tapped;
        return true;
    }
    if (hit === 'info_btn') {
        s.showInfo = true;
        s.menuOpen = false;
        s.infoPage = 0;
        return true;
    }
    // A tap on the output takes the keyboard focus (the zone is ours) and
    // opens the soft keyboard: on a touch-only host, and on iOS, where an
    // iPad can report a hardware keyboard while you type on the glass (iOS
    // shows only its shortcut bar when a real one is attached). Embedded (an
    // app's split pane, app.forthstation: no header, no keyboard button) any
    // tap opens it; full screen only a tap near the bottom, where the prompt
    // is, so reading and tapping the output above does not.
    if (hit === 'term_body' && ev && ev.kind === 'tap') {
        var touchOnly = env.system && env.system.hardwareKeyboard === false;
        var ios = env.capabilities && env.capabilities.ios;
        var ty = ev.touch && ev.touch.y != null ? ev.touch.y : env.input.touch && env.input.touch.y;
        var nearPrompt = env.embedded || !_termRect || ty == null || ty >= _termRect.y + _termRect.h * 0.6;
        if ((touchOnly || ios) && nearPrompt) {
            s.keyboardOpen = true;
            env.showKeyboard && env.showKeyboard('terminal');
        }
        return true;
    }
    if (hit === 'keyboard_btn') {
        s.menuOpen = false;
        s.keyboardOpen = true;
        env.showKeyboard && env.showKeyboard('terminal');
        env.timer(250);
        return true;
    }
    if (hit === 'reinstall_bs') {
        s.menuOpen = false;
        if (!fileExists(env, BOOTSTRAP_SD)) {
            // Skip mode without the archive: the setup screen says where to
            // put it. The basic shell keeps running underneath.
            s.setupFrom = 'skip';
            s.setupMode = 'setup';
            return true;
        }
        startBootstrapInstall(env, s, frame);
        return true;
    }
    if (hit === 'paste_btn') {
        s.menuOpen = false;
        var clipText = env.clipboard.get();
        if (typeof clipText === 'string' && clipText.length) frameTermPaste(frame, env, normalizeClipboardPaste(clipText), tab);
        return true;
    }
    if (hit === 'new_tab') {
        s.menuOpen = false;
        for (var i = 0; i < MAX_TABS; i++) {
            if (!frameTermAlive(frame, env, i)) {
                frameTermStart(frame, env, getShell(s, env), i);
                setActiveTab(s, i);
                s.tabCount = tabCount(env, frame);
                break;
            }
        }
        changed = true;
    }
    if (hit === 'close_tab') {
        s.menuOpen = false;
        if (_sb) sbDiscard(env);
        closeActiveTab(env, s, frame);
        changed = true;
    }

    var sw = env.input.swipe;
    if (sw && sw.active) {
        if (sw.dir === 'left' || sw.dir === 'right') {
            if (stepTab(env, s, frame, sw.dir === 'left' ? 1 : -1)) changed = true;
        } else if (sw.dir === 'down' || sw.dir === 'up') {
            // A fling: at least SB_FLING_LINES, more if the finger went further.
            var flingDy = sw.y != null && sw.startY != null ? Math.abs(sw.y - sw.startY) : 0;
            var flingLines = Math.max(SB_FLING_LINES,
                Math.round(flingDy / ((_termRect && _termRect.cellH) || 1e9)));
            if (_sb) sbDiscard(env);
            frameTermScroll(frame, env, sw.dir === 'down' ? flingLines : -flingLines, tab);
            changed = true;
        }
    }

    if (showTerminalPager(env, s)) {
        if (hit === '_page_next' && stepTab(env, s, frame, 1)) changed = true;
        if (hit === '_page_prev' && stepTab(env, s, frame, -1)) changed = true;
    }
    tab = syncTabs(env, s, frame);
    var selection = env.cache && env.cache('_terminalSelection');
    if (selection && (selection.tab !== tab || changed || (env.input.touch && env.input.touch.active))) {
        clearTerminalSelection(env, frame, tab);
    }

    var sbResult = sbInput(env, s, frame, tab, ev);
    if (sbResult !== undefined) return sbResult;

    if (openModalHit(env, tab, hit, frame)) return true;

    // Back with the soft keyboard up closes the keyboard and CLAIMS: the panel
    // is a sub-view, and the same rule that makes Escape leave a focused field
    // before it leaves the screen applies to it. With the keyboard already
    // down the event goes UNCLAIMED and the runtime pops for us -- calling
    // env.back() here as well popped two screens (invisible while the terminal
    // sat at depth 1, where the second pop is a no-op; from a modal or a
    // deeper stack it skipped a screen).
    if (backPressed(env) && !(keyboardHit && key === 'Escape')) {
        var wasOpen = s.keyboardOpen;
        s.keyboardOpen = false;
        env.hideKeyboard && env.hideKeyboard();
        return wasOpen ? claimed() : true;
    }

    if (!frameTermAlive(frame, env, 0)) {
        if (key === 'Enter') {
            frameTermStart(frame, env, getShell(s, env), tab);
            return true;
        }
        return changed;
    }

    if (handleTerminalKeyInput(env, s, tab, frame)) changed = true;
    if (wantsKeyboard(env, s)) env.showKeyboard('terminal');
    // An Escape that got this far (the keyboard's kbd:escape) went to the PTY:
    // claim it, or the runtime's default Back pops the terminal off the stack.
    if (key === 'Escape') return claimed(changed);
    return changed;
}

// Which screen shows: 'setup' / 'extracting' (bootstrap), 'info', or 'term'.
function termMode(env) {
    var s = env.state;
    if (s.setupMode === null) {
        s.setupMode = ownShell(env) ? 'done' : (fileExists(env, BASH_PATH) ? 'done' : 'setup');
    }
    if (s.setupMode === 'setup' || s.setupMode === 'extracting') return s.setupMode;
    return s.showInfo ? 'info' : 'term';
}

// Per-frame side effects of the terminal screen, before anything is drawn
// (layout() on the retained path, render() on the painted one): tabs, the
// PTY of tab 0, remote paste, agent handoff/status, the soft keyboard.
function termTick(env) {
    var s = env.state;
    var frame = makeTermFrame();
    var tab = syncTabs(env, s, frame);

    // Start terminal in tab 0 if no live PTY (covers first render and post-hot-reload)
    if (!frameTermAlive(frame, env, 0)) {
        frameTermStart(frame, env, getShell(s, env), 0);
        s.started = true;
        if (!s.tabCount || s.tabCount < 1) s.tabCount = 1;
        tab = syncTabs(env, s, frame);
        if (!isKindleTerminal(env)) env.timer(100);
    }

    // --- Remote paste (shell-driven) ---
    // The clipboard provider publishes {text, ts}; pasting this way avoids
    // the key-by-key path entirely, which matters for long strings a
    // program is waiting on (an OAuth code) typed from outside the app.
    var pasteReq = env.cacheShared ? env.cacheShared('_pasteReq') : null;
    if (pasteReq && pasteReq.text && pasteReq.ts !== s.lastPasteTs) {
        s.lastPasteTs = pasteReq.ts;
        // raw:true writes the bytes straight through, so control characters
        // (Ctrl-U to clear a line, Enter) act instead of arriving as literal
        // text inside a bracketed-paste wrapper.
        if (pasteReq.raw) frameTermWrite(frame, env, pasteReq.text, tab);
        else frameTermPaste(frame, env, normalizeClipboardPaste(pasteReq.text), tab);
        env.cacheShared('_pasteReq', null);
    }

    tab = handleAgentHandoff(env, s, frame);
    resolvePendingAgentSession(env, s, frame);
    // The tab in front is the one the user sees: its bell mark is read.
    bell.viewed(env, tab);
    publishTerminalAgentStatus(env, s, tab, frame);

    if (wantsKeyboard(env, s)) env.showKeyboard('terminal');
    termUrls(env, s, tab, frameTermAlive(frame, env, tab) ? frameTermScreen(frame, env, tab) : null);
    return { frame: frame, tab: tab };
}

// URL detection: an open-url request from the PTY, or an OAuth link in the
// output, becomes s.linkUrl -- the confirm banner -- and nothing more. Runs
// in termTick, before the header is laid out, so the banner shows on the
// same frame.
function termUrls(env, s, tab, screen) {
    if (!intents.canOpenUrl(env)) {
        // Nowhere to hand it (Kindle): drain the request, offer nothing.
        if (env.termConsumeOpenUrl) env.termConsumeOpenUrl(tab);
        s.linkUrl = null;
        _termLinks = null;
        return;
    }
    var pendingOpenUrl = env.termConsumeOpenUrl ? env.termConsumeOpenUrl(tab) : null;
    var nowMs = Date.now();
    // A link already offered before this code loaded counts as handled.
    if (s.authLatch === undefined) s.authLatch = !!s.lastOpenedUrl;
    if (!pendingOpenUrl) pendingOpenUrl = AGENTS.grokLoginUrl(env, tab, screen);
    if (pendingOpenUrl && pendingOpenUrl !== s.lastOpenedUrl && pendingOpenUrl !== s.linkUrl) {
        s.linkUrl = pendingOpenUrl;
        s.lastUrl = pendingOpenUrl;
        s.programUrlAt = nowMs;
        s.authLatch = true;
    }

    // Screen-scan fallback for programs that only print their OAuth link.
    // A TUI draws a long link over several frames, so scanning every frame
    // offered each partial prefix (agy: three in 100 ms, the last one cut
    // short). Offer only a link that is unchanged for URL_SETTLE_MS and not
    // cut off, and never when the program sent one itself (xdg-open / OSC):
    // that copy is exact.
    var URL_SETTLE_MS = 800;
    var urls = findUrls(screen);
    _termLinks = termLinksOf(urls, screen, tab);
    if (urls.length > 0) {
        var lastUrl = urls[urls.length - 1];
        var isAuth = lastUrl.indexOf('/oauth') >= 0 || lastUrl.indexOf('/login') >= 0 ||
             lastUrl.indexOf('/authorize') >= 0 || lastUrl.indexOf('/auth') >= 0;
        // authLatch: one banner per sign-in link on screen. The keyboard
        // opening (to paste the code) resizes the PTY, the TUI redraws the
        // link at the new width, and the rescan saw a "new" URL and offered
        // it again every time the user came back.
        if (isAuth && !s.authLatch && !urls.cut[urls.length - 1] && lastUrl !== s.lastOpenedUrl && lastUrl !== s.linkUrl) {
            if (s.scanUrl !== lastUrl) {
                s.scanUrl = lastUrl;
                s.scanUrlAt = nowMs;
                env.timeout(URL_SETTLE_MS + 100);
            } else if (nowMs - s.scanUrlAt >= URL_SETTLE_MS) {
                s.linkUrl = lastUrl;
                s.authLatch = true;
            }
        }
        if (isAuth) s.noAuthSince = 0;
        s.lastUrl = lastUrl;
    }
    // Re-arm only after the sign-in link has been gone a while: a TUI
    // redraw can blank the screen for a frame or two.
    if (!(urls.length > 0 && /\/(oauth|login|authorize|auth)/.test(urls[urls.length - 1]))) {
        if (!s.noAuthSince) s.noAuthSince = nowMs;
        else if (nowMs - s.noAuthSince > 3000) s.authLatch = false;
    }
}

// --- Retained tree ------------------------------------------------------------
//
//   z 100  chrome (header + agent banner), pager     fixed
//   z 200  overflow menu                              fixed, while open
//   view   still group under the header, clips the body to termH
//    body  group inside it; a drag moves its cy (sbMove), nothing repaints
//     z 0  one card per non-blank row ('r'+n), scrollback rows while a drag
//          lasts ('sa'+i above, 'sb'+i below), modal chips
//     *    inline widgets: retained children hung under body (their own
//          cards), a border card above each (z 50)
//
// Blank rows get no card: render() clears the base white, and that is what
// shows through the body wherever nothing is declared.
var TERM_VIEW = 'root/term/view';
var TERM_BODY = 'root/term/body';
var _bodyDy = 0, _bodyRest = null;

function termRowNode(key, y, W, line, attrs, cursorCol, selected, R, links) {
    var text = line || '';
    var inverse = false;
    if (attrs && !selected) for (var c = 0; c < R.cols && !inverse; c++) inverse = !!(attrs[c] & ATTR_INVERSE);
    if (cursorCol < 0 && !inverse && !(selected && text.length) && !/\S/.test(text)) return null;
    if (selected) links = null;
    return ui.canvas({
        key: key, parent: TERM_BODY, x: 0, y: y, w: W, h: R.cellH, zones: !!links,
        deps: [text, attrs ? Array.prototype.join.call(attrs, ',') : '', cursorCol, selected, R.cols, R.cellW, R.cellH,
               links ? JSON.stringify(links) : ''],
        transition: _UI_CUT,
        draw: function (c, env) {
            c.setFont(TERM_FONT, 'mono');
            c.setColor(THEME.ink);
            drawTermRow(c, text, attrs, GAP, 0, R.cols, R.cellW, R.cellH, selected, cursorCol);
            drawRowLinks(c, env, links, GAP, 0, R.cellW, R.cellH);
        }
    }).enter({ opacity: 1, scale: 1 });
}

function termTree(env, t) {
    var s = env.state, W = env.w, frame = t.frame, tab = t.tab;
    var nodes = [];

    // Header: the same decision and pixels as render() (drawTerminalHeader).
    var profile = terminalProfile(env);
    var titleBase = profile === 'codex' ? 'Codex' : (profile === 'claude' ? 'Claude' : (profile === 'fx' ? 'Fx' : 'Terminal'));
    var pos = tabPos(env, s, frame);
    var title = s.tabCount > 1 ? titleBase + ' ' + (pos + 1) + '/' + s.tabCount : titleBase;
    var acts = headerActions(env, s);
    var mc = env._ctx;
    mc.save();
    var overflow = !headerActionsFit(mc, env, title, acts);
    mc.setFont(TERM_FONT, 'mono');
    var cellM = mc.measureText('M');
    mc.restore();
    if (!overflow) s.menuOpen = false;
    var failures = s.failedAgentLaunches ? s.failedAgentLaunches.length : 0;
    var headerY = uiHeaderHeight(env);
    var chromeY = headerY;
    if (failures) headerY += FONT.small + GAP * 2 + Math.max(48, uiMinTouchPx(env)) + GAP;
    var linkY = headerY;
    headerY += linkConfirmHeight(mc, env, s);
    var rung = bellTab(env, s, frame);
    var bellY = headerY;
    headerY += bellBannerHeight(mc, env, rung);
    s._headerY = headerY;
    var shown = overflow ? [{ icon: 'menu', id: 'hdr_menu' }] : acts;
    nodes.push(ui.canvas({
        key: 'chrome', x: 0, y: 0, w: W, h: headerY, z: 100, zones: true,
        deps: [title, JSON.stringify(shown), failures, s.linkUrl || '', W, rung ? bellBannerText(rung) : ''],
        transition: _UI_CUT,
        draw: function (c) {
            drawTerminalHeader(c, env, title, shown);
            drawAgentLaunchFailure(c, env, s, chromeY);
            drawLinkConfirm(c, env, s, linkY);
            drawBellBanner(c, env, rung, bellY);
        }
    }).enter({ opacity: 1, scale: 1 }));

    var keyboardInset = env.system && env.system.keyboardInset ? env.system.keyboardInset : 0;
    keyboardInset = Math.max(0, Math.min(env.h - headerY, keyboardInset));
    var usableH = env.h - keyboardInset;
    var pagerIndicatorH = uiCompactPagerHeight(env);
    var showPager = showTerminalPager(env, s);
    var pagerH = showPager ? pagerIndicatorH : 0;
    var termH = Math.max(0, usableH - headerY - pagerH);
    var cellW = cellM.width, cellH = cellM.height + TERM_CELL_LEAD;
    s._termCellH = cellH;

    var screen = frameTermAlive(frame, env, tab) ? frameTermScreen(frame, env, tab) : null;
    var msg = null;
    var bodyNodes = [];
    if (screen) {
        // drawTermLines' resize, then draw what the screen has now
        var cols = Math.max(1, Math.floor((W - GAP * 2) / cellW));
        var rows = Math.max(1, Math.floor(termH / cellH));
        if (cols !== screen.cols || rows !== screen.rows) {
            frameTermResize(frame, env, cols, rows, tab);
            cols = Math.min(cols, screen.cols);
            rows = Math.min(rows, screen.rows);
        }
        _termRect = { x: GAP, y: headerY, w: W - GAP * 2, h: termH, tab: tab,
                      cellW: cellW, cellH: cellH, cols: cols, rows: rows };
        if (rescueBlankShell(env, s, tab, screen, frame) || termLooksNewborn(screen)) msg = 'Starting shell...';

        var g = sbTreeGesture(env, tab, screen);
        var shot = g && g.built ? g.screen : screen;   // a drag shows the screen it started on
        var selected = !!terminalSelection(env, tab);
        var covered = {};
        if (!selected) termInline(env, shot, tab, W, headerY, termH, cellH, covered, nodes, bodyNodes);
        var drawRows = Math.min(shot.rows, rows);
        for (var r = 0; r < drawRows; r++) {
            if (covered[r]) continue;
            var isCursorRow = !selected && shot.cursorVisible && shot.cursorRow === r && !shot.scrolled;
            bodyNodes.push(termRowNode('r' + r, r * cellH, W, shot.lines[r], shot.attrs[r],
                                       isCursorRow ? shot.cursorCol : -1, selected, _termRect,
                                       shot === screen ? termRowLinks(tab, r) : null));
        }
        if (g && g.built) {
            var i;
            for (i = 0; i < g.A; i++)
                bodyNodes.push(termRowNode('sa' + i, (i - g.A) * cellH, W, g.above.lines[i], g.above.attrs[i], -1, false, _termRect));
            for (i = 0; i < g.B; i++)
                bodyNodes.push(termRowNode('sb' + i, (rows + i) * cellH, W, g.below.lines[i], g.below.attrs[i], -1, false, _termRect));
        }
    } else {
        _termRect = null;
        msg = 'Press Enter to start shell';
    }

    // A tap on the output (under the rows: a link row's own zone wins) is
    // term_body: near the prompt it opens the soft keyboard
    // (handleTerminalInput). render() registers the same zone when painted.
    nodes.push(ui.group({ key: 'tapbody', x: 0, y: headerY, w: W, h: Math.max(1, termH),
                          hit: 'term_body', transition: _UI_CUT }, []).enter({ opacity: 1, scale: 1 }));
    nodes.push(ui.group({ key: 'view', x: 0, y: headerY, w: W, h: Math.max(1, termH),
                          clip: { x: 0, y: 0, w: W, h: Math.max(1, termH) }, transition: _UI_CUT }, [])
               .enter({ opacity: 1, scale: 1 }));
    var rest = Math.max(1, termH) / 2;
    nodes.push(ui.group({ key: 'body', parent: TERM_VIEW, x: 0, y: 0, w: W, h: Math.max(1, termH),
                          driven: 'cy', transition: _UI_CUT }, []).enter({ opacity: 1, scale: 1 }));
    // The body sits at rest unless a drag holds it (sbMove); a moved rest
    // (keyboard, banner) or a drag that ended goes straight back.
    if (!_sb && (_bodyDy || _bodyRest !== rest)) {
        if (_bodyRest !== null) ui.to(env, 'body', { cy: rest, duration: 0 });
        _bodyDy = 0;
    }
    _bodyRest = rest;
    for (var b = 0; b < bodyNodes.length; b++) if (bodyNodes[b]) nodes.push(bodyNodes[b]);

    if (msg) nodes.push(ui.canvas({
        key: 'msg', x: 0, y: headerY + 40, w: W, h: FONT.body * 2, z: 10, deps: [msg, W],
        transition: _UI_CUT,
        draw: function (c) { c.setFont(FONT.body); c.setColor(THEME.ink); centerText(c, msg, 0, W); }
    }).enter({ opacity: 1, scale: 1 }));

    if (showPager) {
        var py = usableH - pagerIndicatorH;
        // ui.pagerIndicator, not a cached ui.canvas around drawPageIndicator:
        // on VSYNC the filled dot is a layer card, declared only while the
        // canvas redraws, so a deps-cached canvas left every dot empty.
        nodes.push(ui.pagerIndicator(env, {
            key: 'pager', page: pos, count: s.tabCount,
            x: PAD, y: py, w: W - PAD * 2, h: pagerIndicatorH, z: 100
        }));
    }

    if (overflow && s.menuOpen) nodes.push(ui.canvas({
        key: 'menu', x: 0, y: 0, w: W, h: env.h, z: 200, zones: true,
        deps: [JSON.stringify(acts), headerY, W, env.h],
        transition: _UI_CUT,
        draw: function (c) { drawHeaderMenu(c, env, acts, headerY); }
    }).enter({ opacity: 1, scale: 1 }));

    return ui.zstack({ key: 'term' }, nodes);
}

// Inline widgets and modal chips of the screen, as body nodes. Marks the rows
// they cover (no row cards there) and hands each widget's submitted result to
// its PTY, as renderInlineWidgets does on the painted path.
function termInline(env, screen, tab, W, headerY, termH, cellH, covered, nodes, bodyNodes) {
    var places = inlineW.scanWidgets(screen.lines, screen.cols);
    var geom = { x: GAP, y: headerY, w: W - GAP * 2, h: termH, cellH: cellH, tab: tab, cols: screen.cols };
    var line = uiLine(env, 2);
    for (var pi = 0; pi < places.length; pi++) {
        var p = places[pi];
        var r = inlineW.placeRect(p, geom);
        if (!r) continue;
        for (var cr = p.row; cr * cellH < r.y - headerY + r.h; cr++) covered[cr] = true;
        var by = r.y - headerY;
        if (p.modal) {
            (function (p, h) {
                bodyNodes.push(ui.canvas({
                    key: 'chip' + p.row, parent: TERM_BODY, x: GAP, y: by, w: geom.w, h: h, zones: true,
                    deps: [p.spec, p.row, geom.w, h, JSON.stringify(p.params || {})], transition: _UI_CUT,
                    draw: function (c) { inlineW.drawModalChip(c, env, p, 0, 0, geom.w, h); }
                }).enter({ opacity: 1, scale: 1 }));
            })(p, r.h);
            continue;
        }
        var params = {};
        for (var k in p.params) params[k] = p.params[k];
        var embedId = 'terminal:inline:' + tab + ':' + p.row + ':' + p.spec;
        params._embedId = embedId;
        writeEmbedReply(env, takeEmbedResult(env, embedId), tab);
        var renderSpec = p.spec.indexOf('(') >= 0 ? p.spec : p.spec + '()';
        nodes.push(ui.widget(renderSpec, { x: geom.x, y: r.y, w: geom.w, h: r.h, params: params,
                                           retained: true, parent: TERM_BODY }));
        (function (h) {
            bodyNodes.push(ui.canvas({
                key: 'wb' + p.row, parent: TERM_BODY, x: GAP, y: by, w: geom.w, h: h, z: 50,
                deps: [geom.w, h, line], transition: _UI_CUT,
                draw: function (c) {
                    c.setColor(THEME.ink); c.setLineWidth(line);
                    c.strokeRect(0, 0, geom.w, h); c.setLineWidth(1);
                }
            }).enter({ opacity: 1, scale: 1 }));
        })(r.h);
    }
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
            showInfo: false,
            menuOpen: false,
            keyboardOpen: false,
            infoPage: 0,
        });
        // sessionTabs (provider:sessionId -> tabIdx) lives in env.cacheShared
        // so it dies with the process — exactly when its underlying PTYs do.
        // Old persisted copy (from before env.cache existed) is purged here.
        if (env.state.sessionTabs) delete env.state.sessionTabs;
        // Touch-only device: the soft keyboard is the ONLY way to type, so
        // don't leave it hidden behind the menu -- open it with the app.
        if (env.system && env.system.hardwareKeyboard === false) {
            env.state.keyboardOpen = true;
        }
        // On hot reload, terminals survive in C — detect them
        var frame = makeTermFrame();
        var anyAlive = false;
        var aliveCount = 0;
        for (var i = 0; i < MAX_TABS; i++) {
            if (frameTermAlive(frame, env, i)) {
                anyAlive = true;
                aliveCount++;
            }
        }
        if (anyAlive) {
            // Hot reload — preserve state
            env.state.started = true;
            // syncTabs moves a dead activeTab onto the first live slot.
            env.state.tabCount = aliveCount;
        } else {
            env.state.started = false;
            env.state.activeTab = 0;
            env.state.tabCount = 1;
        }
        env.state.extractStarted = false;
    },

    // eachInputEvent, not a hand-rolled loop. The loop that used to live here
    // collapsed every handler result to a boolean -- `if (handleTerminalInput())
    // needsRender = true` -- so a claim could never leave this app. Every
    // claimed() below (menu, info overlay, soft keyboard, setup step) was
    // silently downgraded to "repaint", the Back stayed unclaimed, and closing
    // any of them also popped the terminal off the nav stack.
    onInput(events, env) {
        var frame = makeTermFrame();
        return eachInputEvent(env, events, function (env, ev) {
            // A second finger (or a revoked press) ends a drag scroll; the
            // cancel may carry nothing else handleTerminalInput would see.
            if (ev && ev.kind === 'cancel' && _sb) {
                var hadCards = _sb.layered;
                sbDiscard(env);
                if (hadCards) return true;
            }
            return handleTerminalInput(env, frame, ev);
        });
    },

    // Retained tree (uiTreeMode) for the terminal screen: header, rows,
    // inline widgets and chips are cards (termTree). Setup, extraction and
    // the info pages stay painted by render().
    layout(env) {
        if (!uiTreeMode(env) || termMode(env) !== 'term') return null;
        return termTree(env, termTick(env));
    },

    render(ctx, env) {
        var s = env.state;
        var mode = termMode(env);
        if (mode === 'setup') { drawSetupScreen(ctx, env); return; }
        if (mode === 'extracting') { drawExtractingScreen(ctx, env); return; }
        if (mode === 'info') { drawInfoScreen(ctx, env); return; }
        if (uiTreeMode(env)) { ctx.clear(THEME.bg); return; }

        var t = termTick(env), frame = t.frame, tab = t.tab;

        // --- Render ---
        ctx.clear(THEME.bg);
        ctx.setColor(THEME.ink);

        // Normal header bar: Back + title + right actions (New Tab / Reinstall
        // / Info). When they don't fit the band, collapse to a single hamburger
        // that opens an overflow dropdown (drawn last, below).
        var profile = terminalProfile(env);
        var titleBase = profile === 'codex' ? 'Codex' : (profile === 'claude' ? 'Claude' : (profile === 'fx' ? 'Fx' : 'Terminal'));
        var pos = tabPos(env, s, frame);
        var title = s.tabCount > 1 ? titleBase + ' ' + (pos + 1) + '/' + s.tabCount : titleBase;
        var acts = headerActions(env, s);
        var overflow = !headerActionsFit(ctx, env, title, acts);
        if (!overflow) s.menuOpen = false;
        var headerY = drawTerminalHeader(ctx, env, title,
            overflow ? [{ icon: 'menu', id: 'hdr_menu' }] : acts);
        headerY = drawAgentLaunchFailure(ctx, env, s, headerY);
        headerY = drawLinkConfirm(ctx, env, s, headerY);
        headerY = drawBellBanner(ctx, env, bellTab(env, s, frame), headerY);
        s._headerY = headerY;  // inline-focus tap math (next frame) needs the body top

        var keyboardInset = env.system && env.system.keyboardInset ? env.system.keyboardInset : 0;
        keyboardInset = Math.max(0, Math.min(env.h - headerY, keyboardInset));
        var usableH = env.h - keyboardInset;
        var pagerIndicatorH = uiCompactPagerHeight(env);
        var showPager = showTerminalPager(env, s);
        var pagerH = showPager ? pagerIndicatorH : 0;  // reserve bottom pager strip only on tall screens
        var termH = Math.max(0, usableH - headerY - pagerH);
        ctx.setFont(TERM_FONT, 'mono');
        s._termCellH = ctx.measureText('M').height + TERM_CELL_LEAD;

        var screen = null;
        if (isEmbedded(env)) {
            // Under the link / inline-widget zones (last match wins): a tap on
            // plain output focuses this pane (handleTerminalInput). The frame
            // says where the keys go.
            env.hitZone(0, headerY, env.w, termH, 'term_body');
            if (hasFocus(env)) {
                ctx.setLineWidth(RULE);
                ctx.strokeRect(1, headerY, env.w - 2, Math.max(0, termH - 1));
                ctx.setLineWidth(1);
            }
        } else {
            // Full screen: the same zone, so a tap near the prompt can open
            // the keyboard (handleTerminalInput); scrolling ignores it.
            env.hitZone(0, headerY, env.w, termH, 'term_body');
        }
        if (frameTermAlive(frame, env, tab)) {
            screen = frameTermScreen(frame, env, tab);
            drawTermLines(ctx, env, GAP, headerY, env.w - GAP * 2, termH, tab, screen, frame);
            var cellM = ctx.measureText('M');
            _termRect = { x: GAP, y: headerY, w: env.w - GAP * 2, h: termH, tab: tab,
                          cellW: cellM.width, cellH: s._termCellH,
                          cols: Math.max(1, Math.min(screen ? screen.cols : 1, Math.floor((env.w - GAP * 2) / cellM.width))),
                          rows: Math.max(1, Math.min(screen ? screen.rows : 1, Math.floor(termH / s._termCellH))) };
            if (rescueBlankShell(env, s, tab, screen, frame)) {
                ctx.setFont(FONT.body);
                ctx.setColor(THEME.ink);
                centerText(ctx, 'Starting shell...', headerY + 40, env.w);
            } else if (termLooksNewborn(screen)) {
                ctx.setFont(FONT.body);
                ctx.setColor(THEME.ink);
                centerText(ctx, 'Starting shell...', headerY + 40, env.w);
            }
            if (!terminalSelection(env, tab)) drawInlineWidgets(ctx, env, GAP, headerY, env.w - GAP * 2, termH, tab, screen);
        } else {
            _termRect = null;
            ctx.setFont(FONT.body);
            centerText(ctx, 'Press Enter to start shell', headerY + 40, env.w);
        }

        // Tab pager: short screens keep the rows for terminal output; swipe and
        // RS+1..4 still switch tabs.
        if (showPager) {
            drawPageIndicator(ctx, env, pos, s.tabCount, PAD, usableH - pagerIndicatorH, env.w - PAD * 2, pagerIndicatorH);
        }

        // Overflow menu overlay — drawn last so it sits above terminal + pager.
        if (overflow && s.menuOpen) drawHeaderMenu(ctx, env, acts, headerY);
    },

    destroy(env) {
        // Don't kill terminals here — they survive hot reload in C bridge
        // and are cleaned up automatically on app exit
    }
};
