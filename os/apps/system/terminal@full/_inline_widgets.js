// Inline widgets for the widget-in-Claude loop.
//
// Two shapes, both detected by scanning the terminal screen buffer (the same
// trick as https:// URL detection) and rendered as real Vibe widgets inline:
//
// 1) Single line: the widget self-reserves from the blank rows printed below
//    it — its height is exactly the run of blank lines the caller left, so it
//    can only ever cover rows that were actually set aside (never live text
//    below, like Claude's input box). There is no row-count argument.
//      berrry://<spec>?<k>=<v>&...             (fills the blank rows below it)
//      berry://... is accepted too.
//    `vibe://` is still accepted as an alias.
//
// 2) Box DSL (self-reserving — the drawn lines ARE the reserved space):
//      +- berrry ---------+
//      +- berry ----------+ is accepted too.
//      | @ app.ask@full   |     spec
//      | ? q=Hi           |     one param per line (url-encoded, never wraps)
//      | ? a=Yes          |
//      |                  |     filler -> counts toward height
//      +------------------+
//    Height = (bottom row - top row + 1). Fall back gracefully: if the host
//    isn't there or the spec is bad, the user just sees a labeled box.
//
// Underscore keys are presentation-only and ignored; everything else becomes the
// child widget's params. params._embedId is the reply stream: the child emits a
// generic result and the terminal converts it to PTY input.
//
// Kept separate from the terminal so the testbed harness can drive the exact
// same parse + render code with a synthetic screen (no live PTY needed).

var URL_RE = /^(?:berr?ry|vibe):\/\/(\S+)$/;
var SPEC_SAFE_RE = /^[a-z0-9.@+_-]+$/i;

// Box markers. Top carries the keyword; bottom is a plain rule. Content lines
// tag the spec with "@" and each param with "?", one per line so nothing on a
// line is long enough to wrap (a wrapped line would break single-row matching).
// Markers, deliberately tolerant so an occasionally-mangled render (a wrapped
// line that dropped its trailing border, stray spacing) still parses instead of
// falling back to raw text. They stay scoped: a box only exists between a
// `berrry`/`berry` top marker and a `+--+` bottom rule, and the spec must pass
// specSafe(), so the loose tag matches can't run away on ordinary terminal text.
var BOX_TOP_RE = /^\+[-\s]*berr?ry(\s+modal)?[-\s]*\+?$/;  // group1 set -> modal
var BOX_BOT_RE = /^\+-+\+?$/;                              // bottom rule (trailing + optional)

function trim(s) {
    return (s || '')
        .replace(/^\s*[\u2022\u25cf\u23fa]\s+/, '')  // assistant bullet (• ● ⏺) before widget boxes
        .replace(/^\s+|\s+$/g, '');
}

function decode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }

// Inner text of a box content row, border pipes + padding stripped.
function boxInner(ln) {
    return trim(ln.replace(/^\|+/, '').replace(/\|+$/, ''));
}

function specSafe(spec) {
    return !!spec && SPEC_SAFE_RE.test(spec) && spec.indexOf('..') < 0 && spec.indexOf('/') < 0;
}

// --- Single-line form ---
function parseWidgetUrl(line) {
    if (!line) return null;
    var m = URL_RE.exec(trim(line));
    if (!m) return null;
    var rest = m[1];
    var q = rest.indexOf('?');
    var spec = q < 0 ? rest : rest.substring(0, q);
    var query = q < 0 ? '' : rest.substring(q + 1);
    if (!specSafe(spec)) return null;
    var params = {};
    var full = false;
    if (query) {
        var pairs = query.split('&');
        for (var i = 0; i < pairs.length; i++) {
            if (!pairs[i]) continue;
            var eq = pairs[i].indexOf('=');
            var k = eq < 0 ? pairs[i] : pairs[i].substring(0, eq);
            var v = eq < 0 ? '' : pairs[i].substring(eq + 1);
            try { k = decodeURIComponent(k); v = decodeURIComponent(v); } catch (e) {}
            // Underscore keys are presentation-only (not child params). _rows=full
            // is the mode flag that routes to the fullscreen modal launch chip —
            // which reserves NO rows, so a one-line url can render with zero blank
            // lines below it (unlike the inline form, which fills reserved blanks).
            if (k === '_rows' && v === 'full') { full = true; continue; }
            if (k.charAt(0) !== '_') { params[k] = v; }
        }
    }
    return { spec: spec, params: params, full: full };
}

// --- Box form: starts at line i if it's a top marker; returns the span. ---
function parseWidgetBox(lines, i) {
    if (!lines) return null;
    var mtop = BOX_TOP_RE.exec(trim(lines[i]));
    if (!mtop) return null;
    var modal = !!mtop[1];
    var spec = null, params = {}, lastKey = null;
    for (var j = i + 1; j < lines.length; j++) {
        var ln = trim(lines[j]);
        // Screen-wrap stitch: a content row that began with '|' but didn't close
        // with '|' got soft-wrapped — glue following rows on until it closes.
        // Stop at a fresh tag / bottom rule so a border-less line can't swallow
        // the rest of the box.
        if (ln.charAt(0) === '|') {
            while (ln.charAt(ln.length - 1) !== '|' && j + 1 < lines.length) {
                var nxt = trim(lines[j + 1]);
                if (BOX_BOT_RE.test(nxt) || /^\|\s*[@?]/.test(nxt)) break;
                ln = ln + nxt;
                j++;
            }
        }
        if (BOX_BOT_RE.test(ln)) {
            if (!specSafe(spec)) return null;
            return { spec: spec, params: params, top: i, bottom: j, rows: j - i + 1, modal: modal };
        }
        var inner = boxInner(ln);
        if (!inner) continue;  // blank filler row
        var c0 = inner.charAt(0);
        if (c0 === '@') {
            // | @ spec |
            var sm = /^@\s*([a-z0-9][a-z0-9.@+_-]*)/i.exec(inner);
            if (sm) { spec = sm[1]; lastKey = null; }
        } else if (c0 === '?') {
            // | ? key=value |  — value runs to the close, may hold spaces, and
            // may be plain text or url-encoded.
            var pm = /^\?\s*([a-z0-9_]+)\s*=\s*([\s\S]*)$/i.exec(inner);
            if (pm && pm[1].charAt(0) !== '_') { params[pm[1]] = decode(pm[2]); lastKey = pm[1]; }
            else lastKey = null;
        } else if (lastKey) {
            // Continuation: a plain | text | row extends the previous value, so a
            // long question can be split across several short box lines (each
            // short enough that the host won't truncate it). Joined with a space.
            params[lastKey] = (params[lastKey] + ' ' + decode(inner)).replace(/\s+/g, ' ');
        }
    }
    return null;  // no closing rule found
}

// Scan a screen into placements: {kind, row, rows, spec, params, full}.
// Boxes win over single lines and consume their whole span.
function scanWidgets(lines, cols) {
    var out = [];
    if (!lines) return out;
    for (var r = 0; r < lines.length; r++) {
        var box = parseWidgetBox(lines, r);
        if (box) {
            out.push({ kind: 'box', row: box.top, rows: box.rows, spec: box.spec, params: box.params, modal: box.modal });
            r = box.bottom;
            continue;
        }
        // A TUI may wrap the query (including _rows=full) and repeat
        // its indent. Join before decoding, even across a split % escape.
        var token = trim(lines[r]);
        var end = r;
        if (cols && URL_RE.test(token) && token.indexOf('?') >= 0) {
            var indent = lines[r].indexOf(token);
            while (end + 1 < lines.length &&
                   Array.from(lines[end].replace(/\s+$/, '')).length >= cols - 1) {
                var next = /^( *)(\S+)\s*$/.exec(lines[end + 1] || '');
                if (/[?&]_rows=full$/.test(token) && next && next[2].charAt(0) !== "&") break;
                if (!next || (next[1].length && next[1].length !== indent) ||
                    !/^[a-z0-9._~%&=+,/:-]+$/i.test(next[2]) || next[2].indexOf('://') >= 0) break;
                token += next[2];
                end++;
            }
        }
        var url = parseWidgetUrl(token);
        if (url) {
            // Reserved height belongs on the placement, not in the renderer:
            // the terminal's focus test reads it too, and when only the
            // renderer knew it, `rows` came back undefined here and every
            // height comparison against a url-form widget was NaN -- so a
            // url-form widget could never take the keyboard, only taps.
            // A modal url reserves nothing (it draws as a launch chip).
            var urows = end - r + 1;
            if (!url.full) {
                for (var ur = end + 1; ur < lines.length; ur++) {
                    if (lines[ur] && trim(lines[ur]) !== '') break;
                    urows++;
                }
            }
            out.push({ kind: 'url', row: r, rows: urows, spec: url.spec, params: url.params, modal: url.full });
            r = end;
        }
    }
    return out;
}

// lines: array of screen-row strings. geom: {x, y, w, h, cellH, tab}.
// Renders every detected widget inline; returns the count rendered.
function renderInlineWidgets(ctx, env, lines, geom) {
    var places = scanWidgets(lines, geom.cols);
    var count = 0;

    // Focus is not the terminal's business at all (step 6). Tapping an inline
    // widget focuses it because the runtime moves focus to whoever owns the
    // zone under the finger, and keys go there instead of into the PTY until
    // the user taps back out or presses Escape. This used to be a focused-row
    // number the terminal tracked, published here as an _embedId -- and before
    // that a _focused param, which renamed the child mid-tap (params are the
    // instance identity) so the first tap on every inline widget was dropped
    // and whatever had been typed was discarded with the old instance.
    for (var pi = 0; pi < places.length; pi++) {
        var p = places[pi];
        if (p.modal) continue;  // modal -> launch chip (renderModalChips), never inline

        var wy = geom.y + p.row * geom.cellH;
        if (wy >= geom.y + geom.h) continue;

        var params = {};
        for (var k in p.params) params[k] = p.params[k];
        var embedId = 'terminal:inline:' + geom.tab + ':' + p.row + ':' + p.spec;
        params._embedId = embedId;

        var renderSpec = p.spec.indexOf('(') >= 0 ? p.spec : p.spec + '()';

        // Height is always the *reserved* space, never a number the caller asked
        // for — that's the whole point: a widget can only cover rows that were
        // actually set aside for it, so it can never paint over live terminal
        // text below (e.g. Claude's input box). A box reserves intrinsically (its
        // drawn line count); the single-line url form reserves by the run of
        // contiguous blank rows the caller printed below it.
        var rows = p.rows;

        var wh = rows * geom.cellH;
        if (wy + wh > geom.y + geom.h) wh = geom.y + geom.h - wy;  // clamp to area
        if (wh < geom.cellH) continue;

        ctx.clip(geom.x, wy, geom.w, wh);
        ctx.clear(THEME.bg);                  // hide the url/box text underneath
        ctx.unclip();
        env.render(renderSpec, { x: geom.x, y: wy, w: geom.w, h: wh, embedded: true, params: params });
        writeEmbedReply(env, takeEmbedResult(env, embedId), geom.tab);

        // Card border on top, so it survives the child clearing its background.
        ctx.setColor(THEME.ink);
        ctx.setLineWidth(uiLine(env, 2));   // round 4: plain 2px edge
        ctx.strokeRect(geom.x, wy, geom.w, wh);
        ctx.setLineWidth(1);
        count++;
    }
    return count;
}

// Short, human title for a spec: app.buttonsheet@full -> buttonsheet.
function shortSpec(spec) {
    return spec.replace(/^app\./, '').replace(/@.*$/, '');
}

// Modal placements render as a small tappable launch chip in their (small) box
// footprint instead of inline — the real widget opens fullscreen on tap, fully
// decoupled from the URL row so it can't collide with the input. Draw-only:
// the chip registers a 'berrry_modal_<row>' hitZone and the terminal's
// onInput (openModalHit) opens the modal when that zone is tapped.
function renderModalChips(ctx, env, lines, geom) {
    var places = scanWidgets(lines, geom.cols);
    for (var pi = 0; pi < places.length; pi++) {
        var p = places[pi];
        if (!p.modal) continue;
        var r = placeRect(p, geom);
        if (!r) continue;
        ctx.clip(geom.x, r.y, geom.w, r.h); ctx.clear(THEME.bg); ctx.unclip();
        drawModalChip(ctx, env, p, geom.x, r.y, geom.w, r.h);
    }
}

// Where a placement sits in the body: {y, h} clamped to the area, or null
// when less than a row of it shows. A modal reserves its box footprint (3
// rows for the url flag); an inline widget exactly its reserved rows.
function placeRect(p, geom) {
    var wy = geom.y + p.row * geom.cellH;
    if (wy >= geom.y + geom.h) return null;
    var rows = p.modal ? (p.rows ? p.rows : 3) : p.rows;
    var wh = rows * geom.cellH;
    if (wy + wh > geom.y + geom.h) wh = geom.y + geom.h - wy;
    if (wh < geom.cellH) return null;
    return { y: wy, h: wh };
}

// The launch chip in a modal box's footprint (x, y, w, h): a compact
// tappable key at the top (filled while pressed) and, in the rows the box
// text took below it (an agent puts a blank line between every row, so the
// footprint runs tall), a plain summary of what the widget asks: the
// question, then the choices. The whole footprint is the 'berrry_modal_<row>'
// zone. The terminal's retained tree paints it into a card of its own
// (x = y = 0).
function drawModalChip(ctx, env, p, x, y, w, h) {
    var id = 'berrry_modal_' + p.row;
    var down = (env.input.pressed === id);
    var chipH = Math.min(h, Math.max(48, FONT.body + PAD * 2));
    ctx.setColor(THEME.bg); ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.ink);
    ctx.setLineWidth(uiLine(env, 2));
    if (down) ctx.fillRect(x, y, w, chipH);
    else ctx.strokeRect(x, y, w, chipH);
    ctx.setLineWidth(1);

    ctx.setColor(down ? '#FFFFFF' : '#000000');
    ctx.setFont(FONT.body, 'bold');
    var label = '>> open ' + shortSpec(p.spec);
    ctx.fillText(label, x + 14, y + Math.floor((chipH - FONT.body) / 2), w - 28);
    ctx.setColor(THEME.ink);

    var lines = chipSummary(p.params, env);
    ctx.setFont(FONT.body);
    var lh = FONT.body + 10, ly = y + chipH + 10;
    for (var i = 0; i < lines.length && ly + FONT.body <= y + h; i++, ly += lh) {
        ctx.fillText(lines[i], x + 14, ly, w - 28);
    }

    env.hitZone(x, y, w, h, id);
}

// What a modal widget asks, from its params: q first, then the choice labels
// (app.pick's l1..l8, app.ask's a..f), numbered. Specs and _keys are left out.
function chipSummary(params, env) {
    var out = [];
    if (!params) return out;
    // app.pick's f= file (data-relative JSON {q, options: [{spec, label}]}).
    if (params.f && env && env.fs) {
        var d = null;
        try { d = JSON.parse(env.fs.read(params.f) || 'null'); } catch (e) {}
        if (d) {
            if (d.q) out.push(String(d.q));
            var list = Array.isArray(d.options) ? d.options : [];
            for (var fi = 0; fi < list.length; fi++) out.push((fi + 1) + '  ' + list[fi].label);
            return out;
        }
    }
    if (params.q) out.push(String(params.q));
    var n = 0;
    for (var i = 1; i <= 8; i++) if (params['l' + i] != null) out.push(++n + '  ' + params['l' + i]);
    if (!n) {
        var keys = 'abcdef';
        for (var k = 0; k < keys.length; k++) if (params[keys[k]] != null) out.push(++n + '  ' + params[keys[k]]);
    }
    return out;
}

module.exports = {
    parseWidgetUrl: parseWidgetUrl,
    parseWidgetBox: parseWidgetBox,
    scanWidgets: scanWidgets,
    shortSpec: shortSpec,
    renderInlineWidgets: renderInlineWidgets,
    renderModalChips: renderModalChips,
    placeRect: placeRect,
    drawModalChip: drawModalChip
};
