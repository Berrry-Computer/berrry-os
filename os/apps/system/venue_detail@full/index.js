// Venue detail page, shown as a real modal on the nav stack via app.modal_host
// (same plumbing the schedule/terminal use). The map stashes the tapped pin in
// cacheShared('_venueModal') and navigates to modal_host, which draws the Back +
// title chrome and renders this widget embedded below it.
//
//   params: name, label, lat, lon, src, url, website, dist_km (strings)
//
// "Show on map" publishes cacheShared('_venueGoto', {lat, lon}) and emits an
// embed result so modal_host pops back to the map, which then recenters.
// "Directions" publishes '_mapDirections' the same way: the map opens its
// route Overview on the venue.

var intents = require('../../../lib/_intents.js');

function webLink(value) {
  var url = String(value || '').trim();
  return /^https?:\/\/[^\s/]+(?:[/?#][^\s]*)?$/i.test(url) ? url : '';
}

function placeLinks(p) {
  return { website: webLink(p.website) || webLink(p.url), source: webLink(p.src) };
}

function wrapLines(ctx, text, maxW) {
  var words = (text || '').split(/\s+/);
  var lines = [], cur = '';
  for (var i = 0; i < words.length; i++) {
    var trial = cur ? cur + ' ' + words[i] : words[i];
    if (ctx.measureText(trial).width > maxW && cur) { lines.push(cur); cur = words[i]; }
    else cur = trial;
  }
  if (cur) lines.push(cur);
  return lines;
}

module.exports = {
  name: 'app.venue_detail',
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,

  // Retained tree (uiTreeMode): one canvas for the detail and its button.
  // Embedded in modal_host (the usual case) render() paints the same tree.
  layout: function (env) { return uiTreeMode(env) ? venueTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, venueTree(env));
  },

  // Input is handled here; render() is draw-only. The coordinates come from the
  // params render parsed, republished through env.cache.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var hit = (env.input || {}).hit;
      if (hit === 'vd_website' || hit === 'vd_source') {
        var links = placeLinks(env.params || {});
        return intents.openLink(env, hit === 'vd_website' ? links.website : links.source);
      }
      if (hit !== 'vd_center' && hit !== 'vd_dir') return false;
      var g = env.cache('vdGoto');
      if (!g || !env.cacheShared) return false;
      // Directions: the map under this modal opens its Overview on the venue.
      if (hit === 'vd_dir') env.cacheShared('_mapDirections', { lat: g.lat, lon: g.lon, name: g.name });
      else env.cacheShared('_venueGoto', { lat: g.lat, lon: g.lon });
      emitEmbedResult(env, { type: 'goto', value: g.name });
      return true;
    });
  }
};

function venueTree(env) {
  var p = env.params || {};
  var W = env.w, H = env.h;
  var links = placeLinks(p);
  var canLink = intents.canOpenLink(env);

  // Drive the modal header title (falls back to the spec name otherwise).
  if (env.cacheShared) env.cacheShared('_modalHdr', { title: p.name || 'Venue' });

  var lat = parseFloat(p.lat), lon = parseFloat(p.lon);
  var dist = (p.dist_km != null && p.dist_km !== '') ? parseFloat(p.dist_km) : null;
  // onInput reads the coordinates back from here.
  if (!isNaN(lat) && !isNaN(lon)) env.cache('vdGoto', { lat: lat, lon: lon, name: p.name || '' });

  return ui.zstack({ key: 'venue' }, [ui.canvas({
    key: 'body', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, p.name || '', p.label || '', p.lat || '', p.lon || '', p.src || '',
           links.website, canLink,
           p.dist_km == null ? '' : String(p.dist_km), (env.input || {}).pressed || null],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#000000');
      var x = PAD, maxW = W - 2 * PAD, y = GAP;

      // Name (title, wrapped, real bold)
      ctx.setFont(FONT.title, 'bold');
      var titleH = Math.ceil(FONT.title * 1.16);
      var nameLines = wrapLines(ctx, p.name || 'Venue', maxW);
      for (var i = 0; i < nameLines.length; i++) {
        ctx.fillText(nameLines[i], x, y);
        y += titleH;
      }
      y += GAP;

      // Act / time (body, wrapped)
      if (p.label) {
        ctx.setFont(FONT.body);
        var bodyH = Math.ceil(FONT.body * 1.16);
        var lines = wrapLines(ctx, p.label, maxW);
        for (var j = 0; j < lines.length; j++) { ctx.fillText(lines[j], x, y); y += bodyH; }
        y += GAP;
      }

      // Distance from the user's fix
      if (dist != null && !isNaN(dist)) {
        ctx.setFont(FONT.body);
        ctx.fillText((dist * 0.621).toFixed(1) + ' mi from you', x, y);
        y += Math.ceil(FONT.body * 1.16) + 2;
      }

      // Coordinates + source (small)
      ctx.setFont(FONT.small);
      var smH = Math.ceil(FONT.small * 1.16);
      if (!isNaN(lat) && !isNaN(lon)) { ctx.fillText(lat.toFixed(4) + ', ' + lon.toFixed(4), x, y); y += smH; }
      var linkH = uiTouchSize(env, 56, { min: 56, max: 96 });
      if (links.website && canLink) {
        drawButton(ctx, env, 'Website', x, y + GAP, maxW, linkH, 'vd_website', { size: FONT.body });
        y += linkH + GAP;
      }
      if (links.source && canLink && links.source !== links.website) {
        drawButton(ctx, env, truncateText(ctx, links.source, maxW - 2 * PAD), x, y + GAP,
                   maxW, linkH, 'vd_source', { size: FONT.small });
        y += linkH + GAP;
      } else if (p.src && (!canLink || links.source !== links.website)) {
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, p.src, maxW), x, y); y += smH;
      }

      // "Show on map" -> recenter the map + pop the modal.
      if (!isNaN(lat) && !isNaN(lon)) {
        var bw = Math.min(maxW, uiTouchSize(env, 260, { min: 260, max: 420 }));
        var bh = uiTouchSize(env, 56, { min: 56, max: 96 });
        var by = y + GAP * 2;
        drawButton(ctx, env, 'Directions', x, by, bw, bh, 'vd_dir', { filled: true, size: FONT.body });
        drawButton(ctx, env, 'Show on map', x, by + bh + GAP, bw, bh, 'vd_center', { size: FONT.body });
      }
    }
  }).enter({ opacity: 1, scale: 1 })]);
}
