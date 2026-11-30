// _placetext.js -- find a place in free text (an SMS, a note) so the UI can
// offer Directions: lib/_intents.js openDirections takes the result as is.
//
//   findPlace(text) -> {lat, lon, label} | {query, label} | null
//
// In order: a geo: URI, a Google / Apple Maps link, bare "lat, lon", a US-
// style street address ("1 Ferry Building, San Francisco, CA 94111").
// Short links (maps.app.goo.gl/xyz) carry no place without a fetch: skipped.

// "St" -> "[Ss][Tt]": suffixes match any case without letting /i loosen the
// capitalised city words that follow.
function anyCase(w) {
  return w.replace(/[a-z]/gi, function(c) { return '[' + c.toUpperCase() + c.toLowerCase() + ']'; });
}

// Unambiguous suffixes match any case ("123 main st"); ones that are also
// plain words ("on the way", "food court") only when capitalised.
var SUFFIX = ['Street', 'St', 'Avenue', 'Ave', 'Boulevard', 'Blvd', 'Rd', 'Pkwy', 'Hwy']
  .map(anyCase).concat(['Road', 'Drive', 'Dr', 'Way', 'Lane', 'Ln', 'Court', 'Ct', 'Place', 'Pl',
  'Terrace', 'Ter', 'Parkway', 'Highway', 'Square', 'Sq', 'Circle', 'Cir', 'Plaza', 'Alley',
  'Loop', 'Broadway', 'Embarcadero']).join('|');

// "2 dogs on the way" is a number, words and a suffix too.
var STOP = /\s(?:the|a|an|of|to|on|in|at|for|and|or|my|your|our|is|are|was|i|we|you)\s/i;

var ADDRESS = new RegExp(
  '\\b\\d{1,6}[A-Za-z]?\\s+(?:[NSEWnsew]\\.?\\s+)?' +            // 123 (N.)
  '(?:[A-Za-z0-9][\\w\'.-]*\\s+){0,4}?' +                         // Main
  '(?:' + SUFFIX + ')\\b\\.?' +                                   // St
  '(?:\\s*,?\\s*(?:#|' + anyCase('Apt') + '|' + anyCase('Suite') + '|' + anyCase('Unit') + ')\\.?\\s*\\w+)?' +
  '(?:\\s*,\\s*[A-Z][A-Za-z]*(?:\\s+[A-Z][A-Za-z]*){0,3})?' +   // , San Francisco
  '(?:\\s*,?\\s*[A-Z]{2}\\b)?(?:\\s+\\d{5}\\b)?');                 // , CA 94111

var MAPS_URL = /https?:\/\/(?:www\.)?(?:google\.[a-z.]+\/maps|maps\.google\.[a-z.]+|maps\.apple\.com|goo\.gl\/maps)\S*/i;
var LATLON = /(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/;

function point(lat, lon, label) {
  lat = +lat; lon = +lon;
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180) || (lat === 0 && lon === 0)) return null;
  return { lat: lat, lon: lon, label: label || (lat.toFixed(4) + ', ' + lon.toFixed(4)) };
}

function decode(v) {
  try { return decodeURIComponent(String(v).replace(/\+/g, ' ')); } catch (e) { return String(v); }
}

function fromUrl(url) {
  var q = /[?&](?:q|query|daddr|destination|address)=([^&#\s]+)/i.exec(url);
  var label = q ? decode(q[1]).trim() : '';
  var at = /@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/.exec(url) || LATLON.exec(decode(url));
  var p = at && point(at[1], at[2], label && !LATLON.test(label) ? label : '');
  if (p) return p;
  if (label) return { query: label, label: label };
  var place = /\/maps\/place\/([^/@?#]+)/i.exec(url);
  if (place) { label = decode(place[1]).trim(); return { query: label, label: label }; }
  return null;
}

function findPlace(text) {
  text = String(text || '');
  var m = /\bgeo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(\S*)/i.exec(text);
  if (m) {
    var q = /[?&]q=([^&\s]+)/.exec(m[3]);
    var label = q ? decode(q[1]).replace(/^-?[\d.]+,-?[\d.]+\s*/, '').replace(/^\((.*)\)$/, '$1').trim() : '';
    var gp = point(m[1], m[2], label);
    if (gp) return gp;
    if (label) return { query: label, label: label };
  }
  m = MAPS_URL.exec(text);
  if (m) { var u = fromUrl(m[0]); if (u) return u; }
  // Bare coords outside a URL (a link we could not read already failed above).
  m = LATLON.exec(text.replace(/https?:\/\/\S+/g, ' '));
  if (m) { var bp = point(m[1], m[2]); if (bp) return bp; }
  m = ADDRESS.exec(text);
  if (m && STOP.test(' ' + m[0] + ' ')) m = null;
  if (m) {
    var a = m[0].replace(/[\s,.]+$/, '');
    // Nominatim knows buildings, not suites: keep the unit for the label only.
    return { query: a.replace(/\s*,?\s*(?:#|apt|suite|unit)\.?\s*\w+/i, ''), label: a };
  }
  return null;
}

module.exports = { findPlace: findPlace };
