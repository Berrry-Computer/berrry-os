// Clipboard provider for the claude_bridge CLI.
//
//   python3 scripts/vibe-data clipboard get
//   python3 scripts/vibe-data --raw '{"provider":"clipboard","method":"set","args":{"text":"hi"}}'
//
// Exists so a shell-side caller can hand a long string (an OAuth code, a URL)
// to a program running in the terminal without typing it key by key.

module.exports = {
    get: function (env) {
        var text = env.clipboard && env.clipboard.get ? env.clipboard.get() : null;
        return { text: text, length: text ? text.length : 0 };
    },

    // Paste straight into the terminal's active tab (no Ctrl+V keypress).
    paste: function (env, args) {
        var text = args && typeof args.text === 'string' ? args.text : '';
        if (!text) throw new Error('paste needs text');
        if (!env.cacheShared) throw new Error('cacheShared unavailable');
        env.cacheShared('_pasteReq', { text: text, ts: Date.now(), raw: !!(args && args.raw) });
        return { ok: true, length: text.length };
    },

    set: function (env, args) {
        var text = args && typeof args.text === 'string' ? args.text : '';
        if (!env.clipboard || !env.clipboard.set) throw new Error('clipboard unavailable');
        env.clipboard.set(text);
        return { ok: true, length: text.length };
    }
};
