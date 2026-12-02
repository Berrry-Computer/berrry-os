// Orrery: a solar-system clock.
//
// The planets sit where they really are now (mean longitude plus the equation
// of centre, J2000 elements); drag sideways to scrub time, pinch (or -/+) to
// spread the inner system out.
//
// The showcase is the layer tree. Nothing here computes a planet's screen
// position: every body is a layer hung under the layer that carries it.
//
//   view (clipped plate)
//   └─ body (pinch scales it)
//      └─ orb:<planet>      2x2 pivot on the sun, rotation = -longitude
//         └─ pl:<planet>    the planet, out along +x at the orbit radius
//            ├─ mo:<moon>   pivot on the planet, rotation = moon's angle
//            │  └─ mn:<moon>  the moon, counter-rotated by the same angle
//            ├─ up:<planet> pivot, counter-rotated by the orbit's angle
//            │  └─ lb:<planet>  the name, upright whatever the orbit does
//            └─ hit:<planet>  a bigger tap target riding with the planet
//
// Turning an orb carries its planet, moons and label with no repaint. In the
// planet's frame the sun is always at -x, so a texture lit from the left is
// lit from the sun at every longitude: day/night shading is geometry, baked
// once. A moon counter-rotated back into its planet's frame stays lit from
// the left too, and a label counter-rotated by its orbit stays upright. The
// counter-rotations use the same transition as the rotations they cancel,
// so they cancel on every frame of a glide (VSYNC), and INK lands both in
// the same single frame.
//
// The sun is an app GL program (env.layers.gl) bound to an image layer: an
// animated corona on colour panels (uniformTime + repeat, no JS per frame),
// a 1-bit engraved halftone of the same field on e-ink, drawn once a
// minute. Without appGl (Kindle, the host runner) it is a CPU canvas.
// Without a layer engine at all, render() paints the same scene flat.

var J2000 = Date.UTC(2000, 0, 1, 12, 0, 0);
var DAY = 86400000;
var MAX_OFFSET = 365.25 * 200;          // scrub at most two centuries
var ZOOM_MIN = 0.5, ZOOM_MAX = 8;
var GLIDE = { duration: 320, ease: 'ease', enterScale: 1, exitScale: 1 };
var CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };
var STILL = { opacity: 1, scale: 1 };
var SWEEP_MS = 900;                     // the opening sweep into place (VSYNC)
var ROOT = 'root/orr/';
function K(k) { return ROOT + k; }

// Standish (JPL) mean elements at J2000: mean longitude L0 and its rate per
// century, eccentricity e, longitude of perihelion w. a in AU, P in days.
// r: drawn radius in dp; col/night: LCD day and night tones.
var PLANETS = [
  { id: 'mercury', name: 'Mercury', a: 0.38710, P: 87.969,
    L0: 252.25032350, Lc: 149472.67411175, e: 0.20563593, w: 77.45779628,
    r: 5, col: '#B5AFA4', night: '#23242B' },
  { id: 'venus', name: 'Venus', a: 0.72333, P: 224.701,
    L0: 181.97909950, Lc: 58517.81538729, e: 0.00677672, w: 131.60246718,
    r: 7.5, col: '#EBD49A', night: '#2B2A2C' },
  { id: 'earth', name: 'Earth', a: 1.00000, P: 365.256,
    L0: 100.46457166, Lc: 35999.37244981, e: 0.01671123, w: 102.93768193,
    r: 8, col: '#3C7DD9', night: '#0E1A33',
    moons: [{ id: 'moon', name: 'Moon', r: 3, d: 6, luna: true }] },
  { id: 'mars', name: 'Mars', a: 1.52371, P: 686.980,
    L0: -4.55343205, Lc: 19140.30268499, e: 0.09339410, w: -23.94362959,
    r: 6, col: '#C9583F', night: '#2A1612',
    moons: [{ id: 'phobos', name: 'Phobos', r: 2, d: 3.5, P: 0.31891, L0: 35 },
            { id: 'deimos', name: 'Deimos', r: 2, d: 7, P: 1.26244, L0: 200 }] },
  // Galilean moons: Meeus's low-accuracy angles from superior conjunction,
  // which is close enough to Jupiter's anti-sun line for this frame.
  { id: 'jupiter', name: 'Jupiter', a: 5.20288, P: 4332.59,
    L0: 34.39644051, Lc: 3034.74612775, e: 0.04838624, w: 14.72847983,
    r: 14, col: '#D9AE7E', night: '#2A211A', bands: ['#B98458', '#EAD3B0', '#A87047', '#E6CBA2'],
    moons: [{ id: 'io', name: 'Io', r: 2.4, d: 3, u0: 163.8069, un: 203.4058646 },
            { id: 'europa', name: 'Europa', r: 2.2, d: 6.5, u0: 358.4140, un: 101.2916335 },
            { id: 'ganymede', name: 'Ganymede', r: 3, d: 10, u0: 5.7176, un: 50.2345180 },
            { id: 'callisto', name: 'Callisto', r: 2.8, d: 14, u0: 224.8092, un: 21.4879800 }] },
  { id: 'saturn', name: 'Saturn', a: 9.53667, P: 10759.2,
    L0: 49.95424423, Lc: 1222.49362201, e: 0.05386179, w: 92.59887831,
    r: 11, col: '#E4CB8F', night: '#29241A', ring: 1.95,
    moons: [{ id: 'titan', name: 'Titan', r: 2.8, d: 5, P: 15.945421, L0: 120 }] },
  { id: 'uranus', name: 'Uranus', a: 19.18916, P: 30688.5,
    L0: 313.23810451, Lc: 428.48202785, e: 0.04725744, w: 170.95427630,
    r: 9.5, col: '#9ED7DE', night: '#152326' },
  { id: 'neptune', name: 'Neptune', a: 30.06992, P: 60182,
    L0: -55.12002969, Lc: 218.45945325, e: 0.00859048, w: 44.96476227,
    r: 9.5, col: '#4568D6', night: '#0F1530' }
];

var DEG = Math.PI / 180;
function wrap180(a) { a = (a + 180) % 360; if (a < 0) a += 360; return a - 180; }
function clampN(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// Heliocentric ecliptic longitude, degrees, NOT wrapped (continuous in time).
function planetLon(p, d) {
  var L = p.L0 + p.Lc * d / 36525;
  var M = (L - p.w) * DEG, e = p.e;
  var C = (2 * e - e * e * e / 4) * Math.sin(M) + 1.25 * e * e * Math.sin(2 * M);
  return L + C / DEG;
}

// A moon's angle in its planet's frame (math sense, degrees, the sun at 180).
function moonAngle(m, planetDeg, d) {
  if (m.luna) {
    // Geocentric longitude of the Moon, then into Earth's rotating frame.
    var lon = 218.316 + 13.176396 * d + 6.289 * Math.sin((134.963 + 13.064993 * d) * DEG);
    return lon - planetDeg;
  }
  if (m.un != null) return m.u0 + m.un * (d + 8544.5);
  return m.L0 + 360 * d / m.P;
}

// ---- time and view ---------------------------------------------------------

var _live = null;       // {days} while a drag scrubs (VSYNC)
var _pinch = null;      // {k} while fingers pinch (VSYNC)
var _rot = {};          // last rotation declared per layer: glides take the short way

function offsetDays(env) {
  return _live ? _live.days : (env.state.offset || 0);
}
function viewTime(env) {
  return Date.now() + offsetDays(env) * DAY;
}
// What the scene shows changes once a minute while it follows the clock.
function sceneMinute(env) {
  return Math.floor(viewTime(env) / 60000);
}

function inkMode(env) {
  return env.layers ? !layersAnimate(env) : isEinkSlow(env);
}

// ---- geometry --------------------------------------------------------------

function headerTop(env) {
  var sl = uiHeaderSlots(env, 'Orrery');
  return Math.max(sl.top, sl.back ? sl.back.y + sl.back.h : 0);
}

function geom(env) {
  var W = env.w, H = env.h, u = uiScale(env);
  var top = headerTop(env);
  var bh = uiTouchSize(env, 52, { min: 52, max: 80 });
  var fh = GAP + Math.round(FONT.title * 1.35) + Math.round(FONT.small * 1.4) + GAP + bh + PAD;
  var PH = Math.max(120, H - top - fh);
  var cx = Math.round(W / 2), cy = Math.round(PH / 2);
  var fit = Math.min(W, PH) / 2;
  // body sizes in dp follow the panel's density, capped by the plate
  var k = Math.max(0.8, Math.min(u, fit / 260));
  var dialR = Math.round(fit - GAP - 10 * k);
  var sunR = Math.round(Math.max(10, fit * 0.085));
  var half = Math.round(sunR * 2);              // the sun card: disk + corona
  var rIn = Math.round(sunR * 1.6);
  var rOut = dialR - Math.round(30 * k);        // room for Neptune's label inside the dial
  return { W: W, H: H, u: k, top: top, PH: PH, fh: fh, bh: bh, footY: H - fh,
           cx: cx, cy: cy, dialR: dialR, sunR: sunR, half: half, rIn: rIn, rOut: rOut };
}

// Orbit radius: half ordinal, half log distance, so the inner planets do not
// crowd and the outer ones still read as far. Zoom spreads it from the sun.
function orbitR(G, i, zoom) {
  var ln0 = Math.log(PLANETS[0].a), ln7 = Math.log(PLANETS[7].a);
  var t = 0.55 * (i / 7) + 0.45 * (Math.log(PLANETS[i].a) - ln0) / (ln7 - ln0);
  return Math.round(G.rIn + (G.rOut - G.rIn) * t * zoom);
}

// Zoomed in, the outer orbits leave the plate: they are left out of the
// tree (and the flat paint) rather than drawn over the dial.
function onPlate(G, i, zoom, ink) {
  return orbitR(G, i, zoom) + planetTex(G, PLANETS[i], ink).ext <= G.dialR - 12 * G.u;
}

function bodyPx(G, r) { return Math.max(1.5, r * G.u); }
function inkBodyPx(G, r, ink) { return ink ? Math.max(r * G.u, 3) : bodyPx(G, r); }

// Texture side for a planet: the disk, or the ring for Saturn.
function planetTex(G, p, ink) {
  var pr = inkBodyPx(G, p.r, ink);
  var ext = p.ring ? pr * p.ring : pr;
  return { pr: pr, ext: ext, ts: Math.ceil(ext * 2 + 4) };
}

function moonDist(G, p, m, ink) {
  var t = planetTex(G, p, ink);
  return t.ext + m.d * G.u;
}

function systemExtent(G, p, ink) {
  var t = planetTex(G, p, ink), e = t.ext;
  var ms = p.moons || [];
  for (var i = 0; i < ms.length; i++) e = Math.max(e, moonDist(G, p, ms[i], ink) + inkBodyPx(G, ms[i].r, ink));
  return e;
}

// ---- drawing ---------------------------------------------------------------

var LCD = { space: '#0A1428', dial: '#B39056', dialDim: '#6C5A3A', ring: '#3E4C6B',
            label: '#E9DDBF', sel: '#FFC857', star: '#C9D3E8' };

// Deterministic star field, same every frame.
function stars(n, W, H) {
  var out = [], s = 1234567;
  function rnd() { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }
  for (var i = 0; i < n; i++) out.push([rnd() * W, rnd() * H, rnd()]);
  return out;
}

// The plate: background, the ecliptic dial, the engraved frame. Plate-local.
function drawPlate(c, G, ink) {
  var W = G.W, PH = G.PH, cx = G.cx, cy = G.cy, R = G.dialR, k = G.u;
  c.setAntialias(true);
  if (ink) {
    c.setColor('#FFFFFF'); c.fillRect(0, 0, W, PH);
    c.setColor('#000000');
    // engraved border: a heavy rule and a hairline inside it
    var m = Math.round(GAP / 2);
    c.setLineWidth(RULE); c.strokeRect(m, m, W - m * 2, PH - m * 2);
    c.setLineWidth(1); c.strokeRect(m + 4, m + 4, W - m * 2 - 8, PH - m * 2 - 8);
  } else {
    c.setColor(LCD.space); c.fillRect(0, 0, W, PH);
    var st = stars(Math.round(W * PH / 2600), W, PH);
    for (var i = 0; i < st.length; i++) {
      var dx = st[i][0] - cx, dy = st[i][1] - cy;
      if (dx * dx + dy * dy < G.half * G.half * 1.6) continue;
      c.setAlpha(0.25 + st[i][2] * 0.6);
      c.setColor(LCD.star);
      c.fillRect(Math.round(st[i][0]), Math.round(st[i][1]), st[i][2] > 0.85 ? 2 : 1, st[i][2] > 0.85 ? 2 : 1);
    }
    c.setAlpha(1);
  }
  // Ecliptic dial: longitude 0 (the vernal equinox) at the right, counter-
  // clockwise like the planets. Ticks every 5 deg, longer every 30 with a label.
  var fg = ink ? '#000000' : LCD.dial;
  c.setColor(fg);
  c.setLineWidth(ink ? RULE : Math.max(1, Math.round(k)));
  c.drawCircle(cx, cy, R);
  c.setLineWidth(1);
  c.drawCircle(cx, cy, R - Math.round(10 * k));
  c.setFont(Math.max(14, Math.round(FONT.tiny * Math.min(k, 1.4))));
  for (var deg = 0; deg < 360; deg += 5) {
    var a = deg * DEG, ca = Math.cos(a), sa = -Math.sin(a);
    var len = deg % 30 === 0 ? 10 * k : 5 * k;
    c.setLineWidth(deg % 30 === 0 ? (ink ? RULE : Math.max(1, Math.round(k))) : 1);
    c.drawLine(cx + ca * R, cy + sa * R, cx + ca * (R - len), cy + sa * (R - len));
    if (deg % 90 === 0) {
      // on the dial band itself, in a cartouche: the orbits stay inside it
      var tx = deg + '°', tm = c.measureText(tx), tw = tm.width, th = tm.height;
      var lx = cx + ca * (R - 5 * k) - tw / 2, ly = cy + sa * (R - 5 * k) - th / 2;
      c.setColor(ink ? '#FFFFFF' : LCD.space);
      c.fillRect(Math.round(lx - 4), Math.round(ly - 2), Math.round(tw + 8), Math.round(th + 4));
      c.setColor(fg);
      c.fillText(tx, Math.round(lx), Math.round(ly));
    }
  }
  c.setLineWidth(1);
  c.setAntialias(false);
}

// Orbit circles, under the body (they scale with a pinch).
function drawRings(c, G, ink, zoom) {
  c.setAntialias(true);
  // RULE on e-ink (a 1px circle breaks up on the panel), hairlines on colour
  c.setColor(ink ? '#000000' : LCD.ring);
  c.setLineWidth(ink ? RULE : Math.max(1, Math.round(G.u * 0.75)));
  for (var i = 0; i < PLANETS.length; i++) {
    if (!onPlate(G, i, zoom, ink)) break;
    c.drawCircle(G.cx, G.cy, orbitR(G, i, zoom));
  }
  c.setLineWidth(1);
  c.setAntialias(false);
}

// Hatch the half of a disk facing away from (dx, dy) -- the night side --
// with 45-degree lines, clipped analytically to the half disk.
function hatchNight(c, cx, cy, r, dx, dy, step) {
  var ux = Math.SQRT1_2, uy = Math.SQRT1_2, nx = -uy, ny = ux;
  var ud = ux * dx + uy * dy, nd = nx * dx + ny * dy;
  for (var k = -r + step / 2; k < r; k += step) {
    var L = Math.sqrt(Math.max(0, r * r - k * k)), t0 = -L, t1 = L;
    // night: (k n + t u) . d <= 0
    if (Math.abs(ud) < 1e-6) { if (k * nd > 0) continue; }
    else if (ud > 0) t1 = Math.min(t1, -k * nd / ud);
    else t0 = Math.max(t0, -k * nd / ud);
    if (t1 - t0 < 1) continue;
    c.drawLine(cx + nx * k + ux * t0, cy + ny * k + uy * t0, cx + nx * k + ux * t1, cy + ny * k + uy * t1);
  }
}

// Half disk facing direction a (radians, screen space).
function halfDisk(c, cx, cy, r, a) {
  c.beginPath();
  c.arc(cx, cy, r, a - Math.PI / 2, a + Math.PI / 2, false);
  c.closePath();
  c.fill('nonzero');
}

// One body lit from direction (dx, dy) (unit, screen space): features, then
// the night overlay, then a highlight. Seen from the ecliptic north pole, so
// Jupiter's bands and Saturn's ring are concentric circles.
function drawBody(c, p, cx, cy, pr, dx, dy, ink, G) {
  var sunA = Math.atan2(dy, dx), nightA = sunA + Math.PI;
  c.setAntialias(true);
  if (p.ring) {
    var r0 = pr * 1.3, r1 = pr * p.ring, n = Math.max(2, Math.round((r1 - r0) / 2.5));
    for (var pass = 0; pass < 2; pass++) {
      if (pass) {
        // the planet's shadow on the ring, behind it from the sun (texture
        // space only: in the flat painter the clip would not be axis-aligned)
        if (dx > -0.999) break;
        c.clip(Math.round(cx), Math.round(cy - pr), Math.ceil(r1 + 2), Math.ceil(pr * 2));
      }
      for (var ri = 0; ri <= n; ri++) {
        var rr = r0 + (r1 - r0) * ri / n;
        c.setLineWidth(ri === 2 ? 1 : Math.max(1, Math.round(G.u)));
        if (ink) c.setColor('#000000');
        else c.setColor(pass ? '#2B2418' : (ri === 2 ? '#7E6E4E' : ri % 2 ? '#CDB57E' : '#E9D7A6'));
        if (!ink || ri % 2 === 0 || pass) c.drawCircle(cx, cy, rr);
      }
      if (pass) c.unclip();
    }
    c.setLineWidth(1);
  }
  if (ink) {
    c.setColor('#FFFFFF'); c.fillCircle(cx, cy, pr);
    c.setColor('#000000');
    if (p.bands && pr >= 8) {
      c.setLineWidth(1);
      c.drawCircle(cx, cy, pr * 0.42); c.drawCircle(cx, cy, pr * 0.68);
    }
    if (pr < 5) halfDisk(c, cx, cy, pr, nightA);
    else {
      c.setLineWidth(pr >= 8 ? 2 : 1);
      hatchNight(c, cx, cy, pr, dx, dy, pr >= 8 ? 4 : 3);
    }
    c.setLineWidth(pr >= 6 ? RULE : 1);
    c.drawCircle(cx, cy, pr);
    c.setLineWidth(1);
  } else {
    c.setColor(p.col || '#BBBBBB'); c.fillCircle(cx, cy, pr);
    if (p.bands) {
      for (var b = 0; b < p.bands.length; b++) {
        c.setColor(p.bands[b]); c.setLineWidth(Math.max(1, Math.round(pr * 0.09)));
        c.drawCircle(cx, cy, pr * (0.3 + 0.17 * b));
      }
      c.setLineWidth(1);
    }
    if (p.id === 'earth' && pr >= 4) {
      c.setColor('#5E9E4E'); c.fillCircle(cx + pr * 0.35, cy + pr * 0.25, pr * 0.32);
      c.fillCircle(cx - pr * 0.3, cy - pr * 0.4, pr * 0.22);
      c.setColor('#F2F6FA'); c.fillCircle(cx, cy, pr * 0.2);   // the north polar cap
    }
    if (p.id === 'mars' && pr >= 3) { c.setColor('#F4EDE6'); c.fillCircle(cx, cy, pr * 0.22); }
    c.setColor(p.night || '#111111'); c.setAlpha(0.82);
    halfDisk(c, cx, cy, pr + 0.5, nightA);
    c.setAlpha(0.28); c.setColor('#FFFFFF');
    c.fillCircle(cx + dx * pr * 0.4, cy + dy * pr * 0.4, pr * 0.4);
    c.setAlpha(1);
  }
  c.setAntialias(false);
}

var MOON_STYLE = { col: '#C9C6C0', night: '#1B1C22' };
function drawMoon(c, cx, cy, mr, dx, dy, ink) {
  c.setAntialias(true);
  if (ink) {
    c.setColor('#FFFFFF'); c.fillCircle(cx, cy, mr);
    c.setColor('#000000'); halfDisk(c, cx, cy, mr, Math.atan2(dy, dx) + Math.PI);
    c.setLineWidth(1); c.drawCircle(cx, cy, mr);
  } else {
    c.setColor(MOON_STYLE.col); c.fillCircle(cx, cy, mr);
    c.setColor(MOON_STYLE.night); c.setAlpha(0.8);
    halfDisk(c, cx, cy, mr + 0.5, Math.atan2(dy, dx) + Math.PI);
    c.setAlpha(1);
  }
  c.setAntialias(false);
}

// How far out from the planet's centre the label's centre goes so an upright
// lw x lh box clears the system: its support distance toward the outward
// direction (longitude lon, degrees), plus a gap.
// -> {d, dy}: d along the outward axis (planet frame), dy straight down in
// the upright frame. Outward when it fits inside the dial; else the label
// hangs below its own planet (inward it would sit beside a neighbour and
// read as that planet's name).
function labelPlace(G, p, ink, lon, lw, lh, R) {
  var a = lon * DEG, half = Math.abs(Math.cos(a)) * lw / 2 + Math.abs(Math.sin(a)) * lh / 2;
  var ext = systemExtent(G, p, ink) + 3 * G.u;
  var D = Math.round(ext + half);
  if (R + D + half <= G.dialR - 12 * G.u) return { d: D, dy: 0 };
  return { d: 0, dy: Math.round(ext + lh / 2) };
}

function labelFont(G) { return Math.max(14, Math.round(FONT.tiny * Math.min(G.u, 1.5))); }

function drawLabel(c, text, x, y, w, h, ink, sel) {
  var fs = h - 6;
  c.setFont(fs);
  var tw = c.measureText(text).width, tx = Math.round(x + (w - tw) / 2), ty = y + 3;
  if (ink) {
    c.setColor(sel ? '#000000' : '#FFFFFF'); c.fillRect(x, y, w, h);
    c.setColor(sel ? '#FFFFFF' : '#000000');
    c.fillText(text, tx, ty);
  } else {
    c.setColor(sel ? LCD.sel : LCD.label);
    c.fillText(text, tx, ty);
    if (sel) c.fillRect(tx, y + h - 2, Math.round(tw), 2);
  }
}

// CPU sun (no appGl): a glow and rays on colour, an engraved sun on e-ink.
// Centered at (cx, cy) with disk radius R; the card is 4R across.
function drawSunCpu(c, cx, cy, R, ink) {
  c.setAntialias(true);
  var n = 24, i, a, a0, a1, l;
  if (ink) {
    c.setColor('#000000');
    for (i = 0; i < n; i++) {
      a = i * 2 * Math.PI / n; l = R * (i % 2 ? 1.45 : 1.85);
      a0 = a - Math.PI / n * 0.55; a1 = a + Math.PI / n * 0.55;
      c.fillPolygon([cx + Math.cos(a0) * R * 1.08, cy + Math.sin(a0) * R * 1.08,
                     cx + Math.cos(a) * l, cy + Math.sin(a) * l,
                     cx + Math.cos(a1) * R * 1.08, cy + Math.sin(a1) * R * 1.08]);
    }
    c.setColor('#FFFFFF'); c.fillCircle(cx, cy, R * 1.08);
    c.setColor('#000000'); c.setLineWidth(RULE); c.drawCircle(cx, cy, R);
    c.setLineWidth(1); c.drawCircle(cx, cy, R * 0.72);
    // stipple between the two circles: limb darkening as engraving
    for (i = 0; i < 48; i++) {
      a = i * 2 * Math.PI / 48;
      c.fillCircle(cx + Math.cos(a) * R * 0.86, cy + Math.sin(a) * R * 0.86, Math.max(1, R * 0.05));
    }
  } else {
    for (i = 6; i >= 1; i--) {
      c.setAlpha(0.07 + 0.02 * (6 - i));
      c.setColor('#FF9A3C'); c.fillCircle(cx, cy, R * (1 + i * 0.16));
    }
    c.setAlpha(0.35); c.setColor('#FFB347');
    for (i = 0; i < n; i++) {
      a = i * 2 * Math.PI / n + 0.13; l = R * (i % 3 === 0 ? 1.95 : i % 2 ? 1.4 : 1.65);
      a0 = a - 0.05; a1 = a + 0.05;
      c.fillPolygon([cx + Math.cos(a0) * R, cy + Math.sin(a0) * R, cx + Math.cos(a) * l, cy + Math.sin(a) * l,
                     cx + Math.cos(a1) * R, cy + Math.sin(a1) * R]);
    }
    c.setAlpha(1);
    c.setColor('#F07A1A'); c.fillCircle(cx, cy, R);
    c.setColor('#FFB547'); c.fillCircle(cx, cy, R * 0.86);
    c.setColor('#FFE6A3'); c.fillCircle(cx, cy, R * 0.6);
  }
  c.setLineWidth(1);
  c.setAntialias(false);
}

// ---- footer ----------------------------------------------------------------

var WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dateText(env) {
  var off = offsetDays(env), d = new Date(viewTime(env));
  var s = WEEK[d.getDay()] + ' ' + d.getDate() + ' ' + MON[d.getMonth()] + ' ' + d.getFullYear();
  if (Math.abs(off) < 2) s += '  ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return s;
}

function offsetText(env) {
  var off = offsetDays(env);
  if (Math.abs(off) < 1 / 1440) return 'now';
  var sign = off < 0 ? '−' : '+', a = Math.abs(off);
  if (a < 2) return sign + Math.round(a * 24) + ' h';
  var y = Math.floor(a / 365.25), d = Math.round(a - y * 365.25);
  return sign + (y ? y + ' y ' : '') + d + ' d';
}

function infoText(env, ink) {
  var sel = env.state.sel, p = null;
  for (var i = 0; i < PLANETS.length; i++) if (PLANETS[i].id === sel) p = PLANETS[i];
  if (!p) return ink ? 'Drag sideways to move in time. Tap a planet.' : 'Drag sideways to scrub time · pinch to zoom';
  var lon = planetLon(p, (viewTime(env) - J2000) / DAY) % 360;
  if (lon < 0) lon += 360;
  var per = p.P < 1000 ? Math.round(p.P) + ' d' : (p.P / 365.25).toFixed(1) + ' y';
  var mc = (p.moons || []).length;
  return p.name + '  ' + p.a.toFixed(2) + ' AU · year ' + per + ' · ' + Math.round(lon) + '°' +
         (mc ? ' · ' + mc + (mc > 1 ? ' moons' : ' moon') : '');
}

function drawFooter(c, env, G, ink) {
  var W = G.W, y = G.footY;
  c.setColor('#FFFFFF'); c.fillRect(0, y, W, G.fh);
  c.setColor('#000000');
  c.fillRect(PAD, y, W - PAD * 2, RULE);
  var ly = y + GAP;
  c.setFont(FONT.title, 'bold');
  var off = offsetText(env);
  c.setFont(FONT.small);
  var ow = c.measureText(off).width;
  c.fillText(off, Math.round(W - PAD - ow), ly + Math.round((FONT.title - FONT.small) / 2) + 2);
  c.setFont(FONT.title, 'bold');
  c.fillText(dateText(env), PAD, ly, W - PAD * 3 - ow);
  ly += Math.round(FONT.title * 1.35);
  c.setFont(FONT.small);
  c.fillText(infoText(env, ink), PAD, ly, W - PAD * 2);
  var by = G.footY + G.fh - PAD - G.bh;
  var bw = Math.floor((W - PAD * 2 - GAP * 2) / 3);
  var z = env.state.zoom || 1;
  c.setFont(FONT.body);
  drawButton(c, env, '−  zoom', PAD, by, bw, G.bh, 'zoom_out', { ghost: z <= ZOOM_MIN });
  drawButton(c, env, 'Now', PAD + bw + GAP, by, bw, G.bh, 'now', { filled: Math.abs(offsetDays(env)) >= 1 / 1440 });
  drawButton(c, env, '+  zoom', PAD + (bw + GAP) * 2, by, bw, G.bh, 'zoom_in', { ghost: z >= ZOOM_MAX });
}

// ---- the sun as app GL -----------------------------------------------------

var _gl = null;   // module scope: the handles die with this JS context

function glLive(env) {
  return uiTreeMode(env) && hostSupports(env, 'appGl') && !!(env.layers && env.layers.gl) &&
         !!(env.layers.stats && env.layers.stats().gpu);
}

var SUN_VS =
  'attribute vec2 a_position;\n' +
  'varying vec2 v_uv;\n' +
  'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';

// Value noise + 4-octave fbm. Constant loop bound (GLSL ES 1.00).
var SUN_NOISE =
  'float hash(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }\n' +
  'float vnoise(vec2 p){ vec2 i=floor(p); vec2 f=fract(p); f=f*f*(3.0-2.0*f);\n' +
  '  float a=hash(i); float b=hash(i+vec2(1.0,0.0));\n' +
  '  float c=hash(i+vec2(0.0,1.0)); float d=hash(i+vec2(1.0,1.0));\n' +
  '  return mix(mix(a,b,f.x),mix(c,d,f.x),f.y); }\n' +
  'float fbm(vec2 p){ float s=0.0; float amp=0.5;\n' +
  '  for(int i=0;i<4;i++){ s+=amp*vnoise(p); p=p*2.03+vec2(1.7,9.2); amp*=0.5; }\n' +
  '  return s; }\n';

// The card is 4 sun radii across: the disk is r < 0.5 in p, the corona fades
// out by r = 1, so the square's edge and corners are pure background.
var SUN_FS =
  'precision highp float;\n' +
  'uniform float u_time; uniform vec4 u_bg;\n' +
  'varying vec2 v_uv;\n' + SUN_NOISE +
  'void main(){\n' +
  '  vec2 p=v_uv*2.0-1.0; float r=length(p); vec2 dir=p/max(r,1e-4);\n' +
  '  float t=u_time; float R=0.5;\n' +
  '  float ang=fbm(dir*2.6+vec2(t*0.05,-t*0.04));\n' +
  '  float flow=fbm(dir*5.0+vec2(0.0,r*3.0-t*0.45));\n' +
  '  float cor=exp(-max(r-R,0.0)*(5.5-3.0*ang))*(0.45+0.75*flow*ang);\n' +
  '  cor*=1.0-smoothstep(0.8,1.0,r);\n' +
  '  vec3 col=u_bg.rgb+vec3(1.0,0.55,0.18)*cor*1.1+vec3(1.0,0.85,0.5)*cor*cor*cor*0.6;\n' +
  '  float mu=sqrt(max(0.0,1.0-(r*r)/(R*R)));\n' +
  '  float gran=fbm(p*22.0+vec2(t*0.08,t*0.06));\n' +
  '  vec3 disk=mix(vec3(0.95,0.42,0.08),vec3(1.0,0.93,0.70),pow(mu,0.55));\n' +
  '  disk*=0.86+0.24*gran;\n' +
  '  float edge=1.0-smoothstep(R-0.012,R,r);\n' +
  '  col=mix(col,disk,edge);\n' +
  '  gl_FragColor=vec4(clamp(col,0.0,1.0),1.0);\n' +
  '}\n';

// The same field for a 1-bit panel: white plate, black ink. Corona rays and
// limb darkening are thresholded against a rotated dot screen (Portal's ink
// trick); the limb is a solid engraved ring. u_px = one pixel in p units.
var SUN_FS_INK =
  'precision highp float;\n' +
  'uniform float u_time; uniform float u_px;\n' +
  'varying vec2 v_uv;\n' + SUN_NOISE +
  'void main(){\n' +
  '  vec2 p=v_uv*2.0-1.0; float r=length(p); vec2 dir=p/max(r,1e-4);\n' +
  '  float t=u_time; float R=0.5;\n' +
  '  float ang=fbm(dir*2.6+vec2(t*0.05,-t*0.04));\n' +
  '  float rays=fbm(dir*7.0+vec2(t*0.03,0.0));\n' +
  '  float ray=smoothstep(0.4,0.68,rays)*exp(-max(r-R,0.0)*(4.0-2.0*ang));\n' +
  '  ray*=1.0-smoothstep(0.78,1.0,r);\n' +
  '  vec2 q=gl_FragCoord.xy;\n' +
  '  float screen=0.5+0.25*sin((q.x+q.y)*0.9)+0.25*sin((q.x-q.y)*0.9);\n' +
  '  float outside=step(R,r);\n' +
  '  float pen=step(screen,ray)*outside;\n' +
  '  float mu=sqrt(max(0.0,1.0-(r*r)/(R*R)));\n' +
  '  float limb=step(screen,(1.0-mu)*0.6)*(1.0-outside);\n' +
  '  float ring=step(R-3.0*u_px,r)*(1.0-outside);\n' +
  '  pen=max(pen,max(limb,ring));\n' +
  '  gl_FragColor=vec4(vec3(1.0-pen),1.0);\n' +
  '}\n';

function sunResources(env, size, ink) {
  var gl = env.layers && env.layers.gl;
  if (!gl || !gl.createProgram || !gl.createSurface) return null;
  if (_gl && _gl.size === size && _gl.ink === ink && _gl.program && _gl.surface && _gl.texture) return _gl;
  var surf = gl.createSurface(size, size);
  if (!surf) return null;
  var r = { size: size, ink: ink, surface: surf.surface, texture: surf.texture,
            program: gl.createProgram(SUN_VS, ink ? SUN_FS_INK : SUN_FS),
            vertices: gl.createBuffer(new Float32Array([-1, -1, -1, 1, 1, -1, 1, 1])) };
  if (!r.program || !r.vertices) return null;
  r.time = gl.uniform(r.program, 'u_time');
  if (ink) r.px = gl.uniform(r.program, 'u_px');
  else r.bg = gl.uniform(r.program, 'u_bg');
  _gl = r;
  return r;
}

function sunSize(G) { return Math.min(512, G.half * 2); }

// One commit. VSYNC: u_time is the engine's clock and the batch repeats, so
// the corona moves with no JS. INK: a fixed time (it changes once a minute,
// with the scene) and no repeat: one still frame.
function paintSun(env, ink) {
  var G = geom(env), r = sunResources(env, sunSize(G), ink), batch = layerGL(env);
  if (!r || !batch) return false;
  batch.target(r.surface).clear(ink ? 1 : 0.04, ink ? 1 : 0.08, ink ? 1 : 0.16, 1)
       .use(r.program).bind(r.vertices, 2, 0);
  if (ink) {
    batch.uniform(r.time, [(sceneMinute(env) % 1000) * 0.37]).uniform(r.px, [2 / r.size]);
  } else {
    // vec4: the encoder has UNIFORM1/2/4 only
    batch.uniform(r.bg, [10 / 255, 20 / 255, 40 / 255, 1]).uniformTime(r.time);
  }
  batch.draw(batch.modes.TRIANGLE_STRIP, 0, 4).commit();
  if (batch.repeat) batch.repeat(!ink);
  return true;
}

function stopSun(env) {
  var gl = env.layers && env.layers.gl;
  if (gl && gl.repeat) gl.repeat(false);
}

// ---- the tree --------------------------------------------------------------

// A rotation as close as possible to the last one declared for this layer,
// so a glide never takes the long way round (a jump of years would otherwise
// spin Io a few thousand turns in 320 ms).
function near(key, deg) {
  var p = _rot[key];
  var v = p == null ? deg : p + wrap180(deg - p);
  _rot[key] = v;
  return v;
}

function sunNode(env, G, ink) {
  var x = G.cx - G.half, y = G.cy - G.half, s = G.half * 2;
  var r = glLive(env) ? sunResources(env, sunSize(G), ink) : null;
  if (r) {
    var bg = ink ? '#FFFFFF' : LCD.space;
    return ui.image(r.texture, { key: 'sun', parent: K('view'), x: x, y: y, w: s, h: s, z: 1,
                                 label: ' ', fill: bg, border: bg, transition: CUT }).enter(STILL);
  }
  return ui.canvas({ key: 'sun', parent: K('view'), x: x, y: y, w: s, h: s, z: 1,
                     deps: [s, G.sunR, ink], transition: CUT,
                     draw: function (c) { drawSunCpu(c, s / 2, s / 2, G.sunR, ink); } }).enter(STILL);
}

function tree(env) {
  var G = geom(env), ink = inkMode(env), s = env.state;
  var zoom = s.zoom || 1, d = (viewTime(env) - J2000) / DAY;
  var nodes = [];
  nodes.push(ui.header(env, 'Orrery'));
  nodes.push(ui.group({ key: 'view', x: 0, y: G.top, w: G.W, h: G.PH,
                        clip: { x: 0, y: 0, w: G.W, h: G.PH }, transition: CUT }, []).enter(STILL));
  nodes.push(ui.canvas({ key: 'bg', parent: K('view'), x: 0, y: 0, w: G.W, h: G.PH, hit: 'plate',
                         deps: [G.W, G.PH, G.dialR, ink], transition: CUT,
                         draw: function (c) { drawPlate(c, G, ink); } }).enter(STILL));
  nodes.push(sunNode(env, G, ink));
  // The pinch scales body about its centre, which is the sun.
  nodes.push(ui.group({ key: 'body', parent: K('view'), x: 0, y: 0, w: G.W, h: G.PH, z: 2,
                        driven: ['scale'], transition: CUT }, []).enter(STILL));
  nodes.push(ui.canvas({ key: 'rings', parent: K('body'), x: 0, y: 0, w: G.W, h: G.PH, z: 3,
                         deps: [G.W, G.PH, ink, zoom, G.rIn, G.rOut], transition: CUT,
                         draw: function (c) { drawRings(c, G, ink, zoom); } }).enter(STILL));
  var fs = labelFont(G), lh = fs + 6, mctx = env._ctx;
  if (mctx) { mctx.save(); mctx.setFont(fs); }
  for (var i = 0; i < PLANETS.length && onPlate(G, i, zoom, ink); i++) {
    var p = PLANETS[i], R = orbitR(G, i, zoom), T = planetTex(G, p, ink), ts = T.ts;
    var lon = planetLon(p, d);
    var orb = 'orb:' + p.id, pl = 'pl:' + p.id;
    var rot = near(orb, -lon);
    // the opening sweep: the planets swing into place (VSYNC; INK cuts)
    nodes.push(ui.group({ key: orb, parent: K('body'), x: G.cx - 1, y: G.cy - 1, w: 2, h: 2, z: 4,
                          rotation: rot, transition: GLIDE }, [])
               .enter({ opacity: 1, scale: 1, rotation: rot + 120, duration: SWEEP_MS }));
    nodes.push(ui.canvas({ key: pl, parent: K(orb), x: 1 + R - ts / 2, y: 1 - ts / 2, w: ts, h: ts, z: 10,
                           deps: [p.id, ts, T.pr, ink, G.u], transition: CUT,
                           draw: (function (p, T) {
                             return function (c) { drawBody(c, p, T.ts / 2, T.ts / 2, T.pr, -1, 0, ink, G); };
                           })(p, T) }).enter(STILL));
    var ms = p.moons || [];
    for (var j = 0; j < ms.length; j++) {
      var m = ms[j], mo = 'mo:' + m.id, mr = inkBodyPx(G, m.r, ink), msz = Math.ceil(mr * 2 + 3);
      var md = moonDist(G, p, m, ink), mrot = near(mo, -moonAngle(m, lon, d));
      nodes.push(ui.group({ key: mo, parent: K(pl), x: ts / 2 - 1, y: ts / 2 - 1, w: 2, h: 2, z: 4,
                            rotation: mrot, transition: GLIDE }, [])
                 .enter({ opacity: 1, scale: 1, rotation: mrot + 240, duration: SWEEP_MS }));
      // counter-rotated back into the planet's frame: the sun stays at -x
      nodes.push(ui.canvas({ key: 'mn:' + m.id, parent: K(mo), x: 1 + md - msz / 2, y: 1 - msz / 2,
                             w: msz, h: msz, z: 11, rotation: -mrot, transition: GLIDE,
                             deps: [msz, mr, ink],
                             draw: (function (msz, mr) {
                               return function (c) { drawMoon(c, msz / 2, msz / 2, mr, -1, 0, ink); };
                             })(msz, mr) })
                 .enter({ opacity: 1, scale: 1, rotation: -(mrot + 240), duration: SWEEP_MS }));
    }
    // The label sits outward from the sun: that is +x in the planet's frame,
    // far enough that the upright box clears the planet and its moons. The
    // pivot it hangs from cancels the orbit's turn, so the name reads.
    var up = 'up:' + p.id, sel = s.sel === p.id;
    var lw = Math.ceil((mctx ? mctx.measureText(p.name).width : p.name.length * fs * 0.55) + 10);
    var LP = labelPlace(G, p, ink, lon, lw, lh, R);
    nodes.push(ui.group({ key: up, parent: K(pl), x: ts / 2 + LP.d - 1, y: ts / 2 - 1, w: 2, h: 2, z: 4,
                          rotation: -rot, transition: GLIDE }, [])
               .enter({ opacity: 1, scale: 1, rotation: -(rot + 120), duration: SWEEP_MS }));
    nodes.push(ui.canvas({ key: 'lb:' + p.id, parent: K(up), x: 1 - Math.round(lw / 2), y: 1 + LP.dy - Math.round(lh / 2),
                           w: lw, h: lh, z: 15, deps: [p.name, ink, sel, lw, lh], transition: CUT,
                           draw: (function (name, lw, sel) {
                             return function (c) { drawLabel(c, name, 0, 0, lw, lh, ink, sel); };
                           })(p.name, lw, sel) }).enter(STILL));
    // a finger-sized target that rides with the planet
    var hs = Math.max(ts, uiTouchSize(env, 44, { min: 40, max: 72 }));
    nodes.push(ui.group({ key: 'hit:' + p.id, parent: K(pl), x: ts / 2 - hs / 2, y: ts / 2 - hs / 2,
                          w: hs, h: hs, z: 30, hit: 'p:' + p.id, transition: CUT }, []).enter(STILL));
  }
  if (mctx) mctx.restore();
  var pressed = env.input && env.input.pressed;
  nodes.push(ui.canvas({ key: 'foot', x: 0, y: G.footY, w: G.W, h: G.fh, z: 20, origin: 'widget', zones: true,
                         deps: [G.W, G.fh, dateText(env), offsetText(env), infoText(env, ink), zoom, pressed || '', ink],
                         transition: CUT,
                         draw: function (c) { drawFooter(c, env, G, ink); } }).enter(STILL));
  return ui.zstack({ key: 'orr' }, nodes);
}

// ---- flat painter (no layer engine) ----------------------------------------
// The same scene in screen space: here the parent chain is done by hand, and
// each body's lit side is aimed at the sun directly.

function paintFlat(ctx, env) {
  var G = geom(env), ink = inkMode(env), s = env.state, zoom = s.zoom || 1;
  var d = (viewTime(env) - J2000) / DAY;
  ctx.save(); ctx.translate(0, G.top); ctx.clip(0, 0, G.W, G.PH);
  drawPlate(ctx, G, ink);
  drawSunCpu(ctx, G.cx, G.cy, G.sunR, ink);
  drawRings(ctx, G, ink, zoom);
  var fs = labelFont(G);
  ctx.setFont(fs);
  for (var i = 0; i < PLANETS.length && onPlate(G, i, zoom, ink); i++) {
    var p = PLANETS[i], R = orbitR(G, i, zoom), T = planetTex(G, p, ink);
    var lon = planetLon(p, d), a = lon * DEG;
    var px = G.cx + Math.cos(a) * R, py = G.cy - Math.sin(a) * R;
    var sx = -Math.cos(a), sy = Math.sin(a);   // toward the sun
    drawBody(ctx, p, px, py, T.pr, sx, sy, ink, G);
    var ms = p.moons || [];
    for (var j = 0; j < ms.length; j++) {
      var m = ms[j], ma = (lon + moonAngle(m, lon, d)) * DEG, md = moonDist(G, p, m, ink);
      drawMoon(ctx, px + Math.cos(ma) * md, py - Math.sin(ma) * md, inkBodyPx(G, m.r, ink), sx, sy, ink);
    }
    ctx.setFont(fs);
    var lw = Math.ceil(ctx.measureText(p.name).width + 10), lh = fs + 6;
    var LP = labelPlace(G, p, ink, lon, lw, lh, R);
    var lx = px + Math.cos(a) * LP.d, ly = py - Math.sin(a) * LP.d + LP.dy;
    drawLabel(ctx, p.name, Math.round(lx - lw / 2), Math.round(ly - lh / 2), lw, lh, ink, s.sel === p.id);
    var hs = Math.max(T.ts, uiTouchSize(env, 44, { min: 40, max: 72 }));
    env.hitZone(Math.round(px - hs / 2), Math.round(py - hs / 2), hs, hs, 'p:' + p.id);
  }
  ctx.unclip(); ctx.restore();
  drawFooter(ctx, env, G, ink);
  ctx.setColor('#000000');
  drawHeader(ctx, env, 'Orrery');
}

// ---- input -----------------------------------------------------------------

function setOffset(env, days) {
  env.state.offset = clampN(days, -MAX_OFFSET, MAX_OFFSET);
}
function setZoom(env, z) {
  env.state.zoom = clampN(z, ZOOM_MIN, ZOOM_MAX);
}

// Sideways drag: a full plate width is two years.
function dragDays(env, drag) {
  return ((drag.x || 0) - (drag.startX || 0)) / Math.max(1, env.w) * 730;
}

function handle(env, ev) {
  var s = env.state, inp = env.input || {}, live = uiTreeMode(env) && layersAnimate(env);
  var kind = ev && ev.kind;
  if (kind === 'pinch' && ev.pinch) {
    var pz = ev.pinch, z = s.zoom || 1;
    var k = clampN(z * (pz.scale || 1), ZOOM_MIN, ZOOM_MAX) / z;
    if (!pz.ended) {
      // the fingers scale the body (orbits, planets, moons) with no JS frame
      _pinch = { k: k };
      if (live) ui.to(env, 'body', { scale: k, duration: 0 });
      return false;
    }
    _pinch = null;
    if (!pz.cancelled) setZoom(env, z * k);
    // the new radii land with the body back at scale 1, in one frame
    if (uiTreeMode(env)) ui.to(env, 'body', { scale: 1, duration: 0 });
    return true;
  }
  var drag = inp.drag;
  if ((kind === 'drag' || kind === 'dragend') && drag && !_pinch) {
    if ((drag.startY || 0) >= geom(env).footY) return false;
    var base = s.offset || 0;
    if (kind === 'drag' && drag.active && !drag.ended) {
      // VSYNC: every move re-declares the orbits and they glide after the
      // finger. INK: nothing until the finger lifts.
      if (!live) return false;
      _live = { days: clampN(base + dragDays(env, drag), -MAX_OFFSET, MAX_OFFSET) };
      return true;
    }
    _live = null;
    setOffset(env, base + dragDays(env, drag));
    return true;
  }
  if (kind === 'cancel') {
    var had = !!_live;
    _live = null;
    return had;
  }
  if (kind === 'press') return live && !!inp.pressed;
  if (kind === 'tap' && inp.hit) {
    var h = inp.hit;
    if (h === 'zoom_in') { setZoom(env, (s.zoom || 1) * 1.6); return true; }
    if (h === 'zoom_out') { setZoom(env, (s.zoom || 1) / 1.6); return true; }
    if (h === 'now') { s.offset = 0; return true; }
    if (h.indexOf('p:') === 0) { s.sel = s.sel === h.slice(2) ? null : h.slice(2); return true; }
    if (h === 'plate' && s.sel) { s.sel = null; return true; }
    return false;
  }
  if (kind === 'key') {
    var key = inp.key, txt = inp.text;
    if (key === 'ArrowRight') { setOffset(env, (s.offset || 0) + 1); return true; }
    if (key === 'ArrowLeft') { setOffset(env, (s.offset || 0) - 1); return true; }
    if (key === 'ArrowUp') { setOffset(env, (s.offset || 0) + 30); return true; }
    if (key === 'ArrowDown') { setOffset(env, (s.offset || 0) - 30); return true; }
    if (txt === '+' || txt === '=') { setZoom(env, (s.zoom || 1) * 1.6); return true; }
    if (txt === '-' || txt === '_') { setZoom(env, (s.zoom || 1) / 1.6); return true; }
    if (txt === 'n' || txt === 'N' || txt === '0') { s.offset = 0; return true; }
    if (txt === '.') { setOffset(env, (s.offset || 0) + 1); return true; }
    if (txt === ',') { setOffset(env, (s.offset || 0) - 1); return true; }
  }
  return false;
}

// ---- widget ----------------------------------------------------------------

module.exports = {
  init(env) {
    initState(env, { offset: 0, zoom: 1, sel: null });
    // The scene follows the clock a minute at a time: on e-ink that is the
    // only refresh while nobody touches it.
    env.timer(60000);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env, ev) {
      if (backPressed(env)) { stopSun(env); return true; }
      return handle(env, ev);
    });
  },

  layout(env) {
    return uiTreeMode(env) ? tree(env) : null;
  },

  render(ctx, env) {
    var ink = inkMode(env);
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) { paintFlat(ctx, env); return; }
    if (!glLive(env)) return;
    var G = geom(env), r = sunResources(env, sunSize(G), ink);
    if (!r) return;
    // A handle remembered across an engine swap names nothing: rebuild once.
    if (!env.layers.useTexture(K('sun'), r.texture)) {
      _gl = null;
      r = sunResources(env, sunSize(G), ink);
      if (!r || !env.layers.useTexture(K('sun'), r.texture)) return;
    }
    paintSun(env, ink);
  },

  destroy(env) {
    stopSun(env);
    env.cancelTimers();
    if (env.layers && env.layers.clear) env.layers.clear();
    uiDropScope(env);
  }
};
