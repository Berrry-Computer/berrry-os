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
        .replace(/^\s*\u2022\s+/, '')  // assistant prose bullet before widget boxes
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
function scanWidgets(lines) {
    var out = [];
    if (!lines) return out;
    for (var r = 0; r < lines.length; r++) {
        var box = parseWidgetBox(lines, r);
        if (box) {
            out.push({ kind: 'box', row: box.top, rows: box.rows, spec: box.spec, params: box.params, modal: box.modal });
            r = box.bottom;
            continue;
        }
        var url = parseWidgetUrl(lines[r]);
        if (url) {
            // Reserved height belongs on the placement, not in the renderer:
            // the terminal's focus test reads it too, and when only the
            // renderer knew it, `rows` came back undefined here and every
            // height comparison against a url-form widget was NaN -- so a
            // url-form widget could never take the keyboard, only taps.
            // A modal url reserves nothing (it draws as a launch chip).
            var urows = 1;  // the url row itself
            if (!url.full) {
                for (var ur = r + 1; ur < lines.length; ur++) {
                    if (lines[ur] && trim(lines[ur]) !== '') break;
                    urows++;
                }
            }
            out.push({ kind: 'url', row: r, rows: urows, spec: url.spec, params: url.params, modal: url.full });
        }
    }
    return out;
}

// lines: array of screen-row strings. geom: {x, y, w, h, cellH, tab, focusRow}.
// Renders every detected widget inline; returns the count rendered.
function renderInlineWidgets(ctx, env, lines, geom) {
    var places = scanWidgets(lines);
    var count = 0;

    // Focus is published OUT OF BAND, never as a param, and it is resolved in a
    // pre-pass so it is already correct for the first child drawn.
    //
    // params are the child's instance identity -- the owner tag on every zone
    // it registers is spec|params, and its state is keyed the same way -- so a
    // param that flips while the user interacts RENAMES the widget mid-gesture.
    // As a param, focus broke the first tap on every inline widget: the zone
    // was registered by the unfocused instance, the tap made the terminal focus
    // that row, and the addressed compare at delivery then looked for an owner
    // that no longer existed and skipped the child. Nothing had declined the
    // event, so it did not bubble either -- it was dropped, and only the second
    // tap ever worked. The same rename also handed the child a fresh state
    // object, discarding whatever had been typed into it.
    var focusEmbedId = null;
    for (var fi = 0; fi < places.length; fi++) {
        var fp = places[fi];
        if (fp.modal) continue;
        if (geom.focusRow === fp.row) {
            focusEmbedId = 'terminal:inline:' + geom.tab + ':' + fp.row + ':' + fp.spec;
        }
    }
    publishEmbedFocus(env, focusEmbedId);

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
        ctx.clear('#FFFFFF');                  // hide the url/box text underneath
        ctx.unclip();
        env.render(renderSpec, { x: geom.x, y: wy, w: geom.w, h: wh, embedded: true, params: params });
        var result = takeEmbedResult(env, embedId);
        if (result && geom.tab != null && env.termWrite) {
            var value = result && result.value != null ? result.value : result;
            env.termWrite(String(value) + '\r', geom.tab);
        }

        // Card border on top, so it survives the child clearing its background.
        ctx.setColor('#000000');
        ctx.setLineWidth(RULE);
        ctx.strokeRect(geom.x, wy, geom.w, wh);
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
// decoupled from the URL row so it can't collide with the input. Returns the
// tapped placement {spec, params} this frame, or null. The terminal owns the
// actual fullscreen overlay + dismiss; here we only draw the chip + hit-test.
function renderModalChips(ctx, env, lines, geom) {
    var places = scanWidgets(lines);
    var tapped = null;
    for (var pi = 0; pi < places.length; pi++) {
        var p = places[pi];
        if (!p.modal) continue;
        var wy = geom.y + p.row * geom.cellH;
        if (wy >= geom.y + geom.h) continue;
        var rows = p.rows ? p.rows : 3;  // box footprint, or 3 for the url modal flag
        var wh = rows * geom.cellH;
        if (wy + wh > geom.y + geom.h) wh = geom.y + geom.h - wy;
        if (wh < geom.cellH) continue;

        var id = 'berrry_modal_' + p.row;
        var down = (env.input.pressed === id);

        ctx.clip(geom.x, wy, geom.w, wh); ctx.clear('#FFFFFF'); ctx.unclip();
        ctx.setColor('#000000');
        ctx.setLineWidth(RULE);
        if (down) ctx.fillRect(geom.x, wy, geom.w, wh);
        else ctx.strokeRect(geom.x, wy, geom.w, wh);

        ctx.setColor(down ? '#FFFFFF' : '#000000');
        ctx.setFont(FONT.body);
        var label = '>> open ' + shortSpec(p.spec);
        ctx.fillText(label, geom.x + 14, wy + Math.floor((wh - FONT.body) / 2));

        env.hitZone(geom.x, wy, geom.w, wh, id);
        if (env.input.hit === id) tapped = { spec: p.spec, params: p.params };
    }
    return tapped;
}

module.exports = {
    parseWidgetUrl: parseWidgetUrl,
    parseWidgetBox: parseWidgetBox,
    scanWidgets: scanWidgets,
    shortSpec: shortSpec,
    renderInlineWidgets: renderInlineWidgets,
    renderModalChips: renderModalChips
};
