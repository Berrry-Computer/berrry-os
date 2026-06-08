// Inline widgets for the widget-in-Claude loop.
//
// Claude prints a lone line in its reply:
//   vibe://<spec>?<k>=<v>&...&_rows=N      (N rows tall; omit -> default 8)
//   vibe://<spec>?<k>=<v>&...&_rows=auto   (size to the child's natural height,
//                                           opt-in: the child must honor the
//                                           '_inlineMeasuring' measure pass)
// The terminal scans its screen buffer for that line (same trick as the
// https:// URL detection) and renders the real Vibe widget inline over the
// reserved rows via env.render. It's plain text, not a control sequence, so
// it survives Claude Code's renderer and lands in the PTY where we can find it.
//
// Underscore keys (_rows) are presentation-only; everything else becomes the
// child widget's params. params._replyTab carries the PTY tab so the widget
// can write the user's choice back to Claude (env.termWrite) — the reply stream.
//
// Kept separate from the terminal so the testbed harness can drive the exact
// same parse + render code with a synthetic screen (no live PTY needed).

var WIDGET_URL_RE = /^vibe:\/\/(\S+)$/;
var SPEC_SAFE_RE = /^[a-z0-9.@+_-]+$/i;
var DEFAULT_WIDGET_ROWS = 8;

function parseWidgetUrl(line) {
    if (!line) return null;
    var m = WIDGET_URL_RE.exec(line.replace(/^\s+|\s+$/g, ''));
    if (!m) return null;
    var rest = m[1];
    var q = rest.indexOf('?');
    var spec = q < 0 ? rest : rest.substring(0, q);
    var query = q < 0 ? '' : rest.substring(q + 1);
    // Spec safety: no path traversal, restricted charset.
    if (!SPEC_SAFE_RE.test(spec) || spec.indexOf('..') >= 0 || spec.indexOf('/') >= 0) {
        return null;
    }
    var params = {};
    var rows = DEFAULT_WIDGET_ROWS;
    if (query) {
        var pairs = query.split('&');
        for (var i = 0; i < pairs.length; i++) {
            if (!pairs[i]) continue;
            var eq = pairs[i].indexOf('=');
            var k = eq < 0 ? pairs[i] : pairs[i].substring(0, eq);
            var v = eq < 0 ? '' : pairs[i].substring(eq + 1);
            try { k = decodeURIComponent(k); v = decodeURIComponent(v); } catch (e) {}
            if (k === '_rows') {
                if (v === 'auto') {
                    rows = 'auto';   // measure the child for its natural height
                } else {
                    var n = parseInt(v, 10);
                    if (n > 0 && n < 100) rows = n;
                }
            } else if (k.charAt(0) !== '_') {
                params[k] = v;
            }
        }
    }
    return { spec: spec, params: params, rows: rows };
}

// lines: array of screen-row strings. geom: {x, y, w, h, cellH, tab}.
// Renders every detected widget inline; returns the count rendered.
function renderInlineWidgets(ctx, env, lines, geom) {
    if (!lines) return 0;
    var count = 0;
    for (var r = 0; r < lines.length; r++) {
        var wd = parseWidgetUrl(lines[r]);
        if (!wd) continue;

        var wy = geom.y + r * geom.cellH;
        if (wy >= geom.y + geom.h) continue;

        var params = {};
        for (var k in wd.params) params[k] = wd.params[k];
        if (geom.tab != null) params._replyTab = geom.tab;  // reply -> Claude's PTY
        // Keyboard focus: the terminal decides which inline widget (by row) owns
        // the keyboard. The focused child reads typed keys; others ignore them so
        // input doesn't double-land in both the PTY and the field. See terminal
        // index.js inline-focus block.
        params._focused = (geom.focusRow === r);

        // Widget-map keys carry a trailing param list, e.g. "app.x@full()".
        // The url spec is bare; values ride in opts.params, so append "()".
        var renderSpec = wd.spec.indexOf('(') >= 0 ? wd.spec : wd.spec + '()';

        // Height: explicit _rows is fixed; _rows=auto runs a measure pass — set a
        // shared flag, render once (the child reads the flag, publishes its
        // natural pixel height, and returns without drawing), then size to it.
        // Opt-in only, so widgets that don't honor the flag are never measured
        // (they'd render twice). Same frame, so no resize flicker.
        var rows = wd.rows;
        if (rows === 'auto') {
            var mkey = '_im:' + (geom.tab == null ? 'x' : geom.tab) + ':' + r;
            env.cacheShared('_inlineMeasuring', mkey);
            env.render(renderSpec, { x: geom.x, y: wy, w: geom.w, h: geom.cellH, embedded: true, params: params });
            env.cacheShared('_inlineMeasuring', null);
            var mh = env.cacheShared(mkey);
            env.cacheShared(mkey, null);
            rows = (mh && mh > 0) ? Math.ceil(mh / geom.cellH) + 1 : DEFAULT_WIDGET_ROWS;
        }

        var wh = rows * geom.cellH;
        if (wy + wh > geom.y + geom.h) wh = geom.y + geom.h - wy;  // clamp to area
        if (wh < geom.cellH) continue;

        ctx.clip(geom.x, wy, geom.w, wh);
        ctx.clear('#FFFFFF');                  // hide the url line + reserved blanks
        ctx.unclip();

        env.render(renderSpec, { x: geom.x, y: wy, w: geom.w, h: wh, embedded: true, params: params });

        // Card border on top, so it survives the child clearing its background.
        ctx.setColor('#000000');
        ctx.setLineWidth(RULE);
        ctx.strokeRect(geom.x, wy, geom.w, wh);
        count++;
    }
    return count;
}

module.exports = {
    parseWidgetUrl: parseWidgetUrl,
    renderInlineWidgets: renderInlineWidgets
};
