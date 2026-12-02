// _pptx.js -- PowerPoint .pptx <-> deck pages for app.pager / app.deck
// (docs/office.md). Title placeholder -> heading, body placeholder
// paragraphs -> bullets (indented by level), subtitle and text boxes ->
// body, tables -> bullet rows, speaker notes -> notes. Pictures, charts and
// media are counted in `kept`.
//
//   read(u8) -> { pages: [{ type: 'slide', title, heading, body, bullets, notes, _slide, _src }], kept }
//     _slide: the slide part the page came from; _src: which shape each
//     field came from (so a write knows where it goes back)
//   write(u8, oldPages, newPages) -> { bytes, dropped: [...] }
//     in place: changed text goes into the same shapes (paragraph and run
//     formatting of the first paragraph kept), slides reorder / delete in
//     the presentation's slide list, a page without _slide clones the slide
//     before it. Every other part keeps its bytes. `dropped` names edits
//     with nowhere to go (a heading on a slide with no title box).

var Z = require('_fflate');
var X = require('_xml');

function str(files, p) { return files[p] ? Z.strFromU8(files[p]) : null; }

function resolve(base, target) {
  if (target.charAt(0) === '/') return target.slice(1);
  var parts = base.split('/'); parts.pop();
  target.split('/').forEach(function (p) { if (p === '..') parts.pop(); else if (p !== '.') parts.push(p); });
  return parts.join('/');
}

function rels(files, part) {
  var i = part.lastIndexOf('/'), out = {};
  var xml = str(files, part.slice(0, i + 1) + '_rels/' + part.slice(i + 1) + '.rels');
  if (!xml) return out;
  X.tags(xml, function (t) {
    if (t.local !== 'Relationship' || t.close) return;
    var a = t.attrs();
    out[a.Id] = { target: a.TargetMode === 'External' ? a.Target : resolve(part, a.Target), type: a.Type || '' };
  });
  return out;
}

// Paragraphs of a txBody: [{ text, lvl }].
function paragraphs(xml, el) {
  var out = [], cur = null;
  X.tags(xml, function (t) {
    if (t.start >= el.inner[1]) return false;
    if (t.local === 'p' && !t.close && !t.self) cur = { text: '', lvl: 0 };
    else if (t.local === 'p' && t.close) { if (cur) out.push(cur); cur = null; }
    else if (t.local === 'pPr' && !t.close && cur) cur.lvl = +(t.attrs().lvl || 0);
    else if (t.local === 't' && !t.close && !t.self && cur) cur.text += X.text(xml, X.element(xml, t));
    else if (t.local === 'br' && cur) cur.text += ' ';
  }, el.inner[0]);
  return out.map(function (p) { return { text: p.text.replace(/\s+/g, ' ').trim(), lvl: p.lvl }; })
            .filter(function (p) { return p.text; });
}

// Every shape with text on a slide, in document order.
function shapes(xml) {
  var out = [];
  X.tags(xml, function (t) {
    if (t.close || t.self) return;
    if (t.local === 'sp') {
      var el = X.element(xml, t), ph = null, body = null;
      X.tags(xml, function (u) {
        if (u.start >= el.inner[1]) return false;
        if (u.local === 'ph' && !u.close) { var a = u.attrs(); ph = a.type || (a.idx != null ? 'body' : 'body'); }
        if (u.local === 'txBody' && !u.close && !u.self) { body = X.element(xml, u); return false; }
      }, el.inner[0]);
      if (body) out.push({ ph: ph, paras: paragraphs(xml, body), body: body });
    } else if (t.local === 'tbl') {
      var tb = X.element(xml, t), rows = [];
      X.tags(xml, function (u) {
        if (u.start >= tb.inner[1]) return false;
        if (u.local === 'tr' && !u.close && !u.self) rows.push([]);
        if (u.local === 'tc' && !u.close && !u.self && rows.length) {
          var ce = X.element(xml, u);
          rows[rows.length - 1].push(paragraphs(xml, ce).map(function (p) { return p.text; }).join(' '));
        }
      }, tb.inner[0]);
      out.push({ table: rows });
    }
  });
  return out;
}

function read(u8) {
  var files = Z.unzipSync(u8);
  var pres = 'ppt/presentation.xml', px = str(files, pres);
  if (!px) throw new Error('not a PowerPoint presentation');
  var prel = rels(files, pres), order = [];
  X.tags(px, function (t) {
    if (t.local !== 'sldId' || t.close) return;
    var a = t.attrs(), rid = a['r:id'] || a[Object.keys(a).filter(function (k) { return /:id$/.test(k); })[0]];
    if (prel[rid]) order.push(prel[rid].target);
  });
  var pics = 0, charts = 0, media = 0, pages = [];
  order.forEach(function (part, n) {
    var xml = str(files, part);
    if (!xml) return;
    pics += (xml.match(/<p:pic\b/g) || []).length;
    charts += (xml.match(/\/chart"/g) || []).length;
    var heading = '', body = [], bullets = [], notes = '', src = {};
    var page = { type: 'slide', title: 'Slide ' + (n + 1), _slide: part, _src: src };
    shapes(xml).forEach(function (s) {
      if (s.table) { s.table.forEach(function (r) { bullets.push(r.join(' | ')); }); src.bullets = 'table'; return; }
      var text = s.paras.map(function (p) { return p.text; });
      if (s.ph === 'title' || s.ph === 'ctrTitle') { if (!heading) { heading = text.join(' '); src.heading = 'title'; } else { body.push(text.join(' ')); src.body = 'mixed'; } }
      else if (s.ph === 'subTitle') { body.push(text.join(' ')); src.body = src.body ? 'mixed' : 'sub'; }
      else if (s.ph === 'dt' || s.ph === 'ftr' || s.ph === 'sldNum' || s.ph === 'hdr') return;
      else if (s.ph) { s.paras.forEach(function (p) { bullets.push(new Array(Math.min(p.lvl, 4) + 1).join('  ') + p.text); }); src.bullets = src.bullets ? 'mixed' : 'body'; }
      else { body.push(text.join(' ')); src.body = src.body ? 'mixed' : 'text'; }
    });
    var r = rels(files, part);
    var blip = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(xml);
    if (blip && r[blip[1]] && files[r[blip[1]].target]) { page.image = 'pptx:' + r[blip[1]].target; page._src = page._src || {}; }
    Object.keys(r).forEach(function (k) {
      if (/notesSlide$/.test(r[k].type) && files[r[k].target]) {
        var nx = str(files, r[k].target);
        notes = shapes(nx).filter(function (s) { return s.ph === 'body'; })
          .map(function (s) { return s.paras.map(function (p) { return p.text; }).join(' '); }).join(' ');
      }
      if (/\/(audio|video|media)$/.test(r[k].type)) media++;
    });
    if (heading) { page.heading = heading; page.title = heading; }
    if (body.length) page.body = body.join('\n');
    if (bullets.length) page.bullets = bullets;
    if (notes) page.notes = notes;
    pages.push(page);
  });
  var kept = [];
  if (pics) kept.push(pics + (pics === 1 ? ' picture' : ' pictures'));
  if (charts) kept.push(charts + (charts === 1 ? ' chart' : ' charts'));
  if (media) kept.push('audio or video');
  kept.push('layouts and themes');
  return { pages: pages, kept: kept };
}

// ---- writing --------------------------------------------------------------

function u(s) { return Z.strToU8(s); }

// Replace a txBody's paragraphs, keeping bodyPr/lstStyle and the first
// paragraph's pPr / run rPr as the template.
function setParas(xml, body, paras) {
  var inner = xml.slice(body.inner[0], body.inner[1]);
  var head = (/^\s*(<a:bodyPr\b[^>]*\/>|<a:bodyPr\b[\s\S]*?<\/a:bodyPr>)?\s*(<a:lstStyle\b[^>]*\/>|<a:lstStyle\b[\s\S]*?<\/a:lstStyle>)?/.exec(inner) || [''])[0];
  var p0 = /<a:p\b[\s\S]*?<\/a:p>/.exec(inner), pPr = '', rPr = '<a:rPr lang="en-US" dirty="0"/>';
  if (p0) {
    var m1 = /<a:pPr\b[^>]*\/>|<a:pPr\b[\s\S]*?<\/a:pPr>/.exec(p0[0]);
    if (m1) pPr = m1[0].replace(/\s+lvl="\d+"/, '');
    var m2 = /<a:rPr\b[^>]*\/>|<a:rPr\b[\s\S]*?<\/a:rPr>/.exec(p0[0]);
    if (m2) rPr = m2[0];
  }
  var ps = paras.length ? paras.map(function (p) {
    var pp = pPr ? pPr.replace(/^<a:pPr\b/, '<a:pPr' + (p.lvl ? ' lvl="' + p.lvl + '"' : '')) : (p.lvl ? '<a:pPr lvl="' + p.lvl + '"/>' : '');
    return '<a:p>' + pp + (p.text ? '<a:r>' + rPr + '<a:t>' + X.encode(p.text) + '</a:t></a:r>' : '') + '</a:p>';
  }).join('') : '<a:p/>';
  return xml.slice(0, body.inner[0]) + head + ps + xml.slice(body.inner[1]);
}

function bulletParas(list) {
  return (list || []).map(function (b) {
    var m = /^(\s*)([\s\S]*)$/.exec(String(b));
    return { text: m[2], lvl: Math.min(8, Math.floor(m[1].length / 2)) };
  });
}

function lines(text) { return text ? String(text).split('\n').map(function (t) { return { text: t, lvl: 0 }; }) : []; }

// Patch one slide part's text from page `p` (only fields that differ from `old`).
function patchSlide(xml, old, p, dropped, label) {
  function target(kind) {
    var sh = shapes(xml).filter(function (s) {
      if (!s.body) return false;
      if (kind === 'heading') return s.ph === 'title' || s.ph === 'ctrTitle';
      if (kind === 'bullets') return s.ph && ['title', 'ctrTitle', 'subTitle', 'dt', 'ftr', 'sldNum', 'hdr'].indexOf(s.ph) < 0;
      return s.ph === 'subTitle' || !s.ph;
    });
    return sh[0] || null;
  }
  [['heading', function () { return [{ text: p.heading || '', lvl: 0 }]; }],
   ['bullets', function () { return bulletParas(p.bullets); }],
   ['body', function () { return lines(p.body); }]].forEach(function (f) {
    var k = f[0];
    if (JSON.stringify(old ? old[k] || null : null) === JSON.stringify(p[k] || null)) return;
    var src = old && old._src && old._src[k];
    if (src === 'table' && k === 'bullets') {
      var tx = setTable(xml, p.bullets || []);
      if (tx == null) dropped.push(label + ': table (rows need the same number of cells, separated by |)');
      else xml = tx;
      return;
    }
    if (src === 'table' || src === 'mixed') { dropped.push(label + ': ' + k + ' (comes from a table or several boxes)'); return; }
    var t = target(k);
    if (!t) { if (p[k] && (!Array.isArray(p[k]) || p[k].length)) dropped.push(label + ': ' + k + ' (no ' + (k === 'heading' ? 'title' : k === 'bullets' ? 'body' : 'text') + ' box on this slide)'); return; }
    xml = setParas(xml, t.body, f[1]());
  });
  return xml;
}

// One table cell's text (its txBody paragraphs replaced, formatting kept).
function setCell(tc, text) {
  var body = null;
  X.tags(tc, function (t) { if (t.local === 'txBody' && !t.close && !t.self) { body = X.element(tc, t); return false; } });
  if (!body) return tc;
  return setParas(tc, body, [{ text: text, lvl: 0 }]);
}

// The slide's first table from rows 'a | b | c': cells by position, rows
// added (copies of the last) or removed at the end. null if a row's cell
// count does not match.
function setTable(xml, rows) {
  var m = /<a:tbl>[\s\S]*?<\/a:tbl>/.exec(xml);
  if (!m) return null;
  var tbl = m[0], trs = tbl.match(/<a:tr\b[\s\S]*?<\/a:tr>/g) || [];
  if (!trs.length) return null;
  var want = rows.map(function (r) { return String(r).split('|').map(function (c) { return c.trim(); }); });
  var ncell = (trs[0].match(/<a:tc\b/g) || []).length;
  if (want.some(function (r) { return r.length > ncell; })) return null;
  var out = [];
  for (var i = 0; i < want.length; i++) {
    var tr = trs[Math.min(i, trs.length - 1)], ci = 0;
    tr = tr.replace(/<a:tc\b[\s\S]*?<\/a:tc>/g, function (tc) { return setCell(tc, want[i][ci++] || ''); });
    out.push(tr);
  }
  var nt = tbl.replace(/<a:tr\b[\s\S]*<\/a:tr>/, out.join(''));
  return xml.slice(0, m.index) + nt + xml.slice(m.index + tbl.length);
}

function relsPath(part) { var i = part.lastIndexOf('/'); return part.slice(0, i + 1) + '_rels/' + part.slice(i + 1) + '.rels'; }

function write(u8, oldPages, newPages) {
  var files = Z.unzipSync(u8), out = {}, k, dropped = [];
  for (k in files) out[k] = files[k];
  var pres = 'ppt/presentation.xml', px = str(files, pres), prRels = relsPath(pres), prx = str(files, prRels);
  var ct = str(files, '[Content_Types].xml');
  var rel = rels(files, pres), byPart = {};
  Object.keys(rel).forEach(function (id) { byPart[rel[id].target] = id; });
  var oldBy = {};
  (oldPages || []).forEach(function (p) { if (p._slide) oldBy[p._slide] = p; });
  // sldId tags as written, by r:id.
  var tagsByRid = {}, maxId = 255;
  X.tags(px, function (t) {
    if (t.local !== 'sldId' || t.close) return;
    var a = t.attrs(), rid = a['r:id'] || a[Object.keys(a).filter(function (q) { return /:id$/.test(q); })[0]];
    tagsByRid[rid] = px.slice(t.start, t.end);
    if (+a.id > maxId) maxId = +a.id;
  });
  var maxRid = 0, maxSlide = 0;
  Object.keys(rel).forEach(function (id) { var n = +(/\d+/.exec(id) || [0])[0]; if (n > maxRid) maxRid = n; });
  Object.keys(files).forEach(function (f) { var m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(f); if (m && +m[1] > maxSlide) maxSlide = +m[1]; });

  var order = [], used = {};
  newPages.forEach(function (p, i) {
    var label = 'slide ' + (i + 1);
    if (p.spec || p.mermaid) { dropped.push(label + ': widget/diagram pages cannot go into a .pptx'); return; }
    var part = p._slide && files[p._slide] && !used[p._slide] ? p._slide : null, old = part ? oldBy[part] : null;
    if (!part) {
      // Clone p._clone if given (export), else the slide before it (or the first).
      var base = (p._clone && files[p._clone] ? p._clone : null) || (order.length ? order[order.length - 1].part : null) || (newPages.filter(function (q) { return q._slide && files[q._slide]; })[0] || {})._slide;
      if (!base) { dropped.push(label + ': nothing to copy a new slide from'); return; }
      part = 'ppt/slides/slide' + (++maxSlide) + '.xml';
      out[part] = out[base] || files[base];
      var br = str(files, relsPath(base));
      if (br) out[relsPath(part)] = u(br.replace(/<Relationship\b[^>]*notesSlide"[^>]*\/>/g, ''));
      ct = ct.replace('</Types>', '<Override PartName="/' + part + '" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>');
      var rid = 'rId' + (++maxRid);
      prx = prx.replace('</Relationships>', '<Relationship Id="' + rid + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/' + part.split('/').pop() + '"/></Relationships>');
      tagsByRid[rid] = '<p:sldId id="' + (++maxId) + '" r:id="' + rid + '"/>';
      byPart[part] = rid;
      old = oldBy[base];
    }
    used[part] = true;
    order.push({ part: part });
    var xml = Z.strFromU8(out[part]), nx = patchSlide(xml, old, p, dropped, label);
    if (nx !== xml) out[part] = u(nx);
    // Notes: only an existing notes slide is patched.
    if (((old && old.notes) || '') !== (p.notes || '')) {
      var r2 = rels(files, part), np = null;
      Object.keys(r2).forEach(function (q) { if (/notesSlide$/.test(r2[q].type)) np = r2[q].target; });
      if (np && files[np] && (old && old._slide === part)) {
        var nxml = str(files, np), nb = shapes(nxml).filter(function (s) { return s.ph === 'body' && s.body; })[0];
        if (nb) out[np] = u(setParas(nxml, nb.body, lines(p.notes || '')));
      } else if (p.notes) dropped.push(label + ': notes (no notes page to put them on)');
    }
  });
  // Slides that are gone: out of the list, their parts removed.
  Object.keys(oldBy).forEach(function (part) {
    if (used[part]) return;
    var rid = byPart[part];
    if (rid) { prx = prx.replace(new RegExp('<Relationship\\b[^>]*Id="' + rid + '"[^>]*/>'), ''); delete tagsByRid[rid]; }
    var r3 = rels(files, part);
    Object.keys(r3).forEach(function (q) {
      if (/notesSlide$/.test(r3[q].type)) {
        delete out[r3[q].target]; delete out[relsPath(r3[q].target)];
        ct = ct.replace(new RegExp('<Override\\b[^>]*PartName="/' + r3[q].target.replace(/[.\/]/g, '\\$&') + '"[^>]*/>'), '');
      }
    });
    delete out[part]; delete out[relsPath(part)];
    ct = ct.replace(new RegExp('<Override\\b[^>]*PartName="/' + part.replace(/[.\/]/g, '\\$&') + '"[^>]*/>'), '');
  });
  // The slide list in the new order.
  var list = order.map(function (o) { return tagsByRid[byPart[o.part]]; }).join('');
  px = px.replace(/(<p:sldIdLst\b[^>]*>)[\s\S]*?(<\/p:sldIdLst>)/, function (m, a, b) { return a + list + b; });
  out[pres] = u(px); out[prRels] = u(prx); out['[Content_Types].xml'] = u(ct);
  // Untouched parts: the original bytes (no re-encode).
  for (k in out) if (files[k] && out[k] !== files[k] && Z.strFromU8(out[k]) === Z.strFromU8(files[k])) out[k] = files[k];
  return { bytes: Z.zipSync(out, { level: 6 }), dropped: dropped };
}

// ---- export ---------------------------------------------------------------

function b64(s) {
  var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', map = {};
  for (var i = 0; i < 64; i++) map[A[i]] = i;
  s = s.replace(/=+$/, '');
  var out = new Uint8Array(Math.floor(s.length * 3 / 4)), o = 0, buf = 0, bits = 0;
  for (var j = 0; j < s.length; j++) {
    buf = (buf << 6) | map[s[j]]; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (buf >> bits) & 255; }
  }
  return out;
}

// A new .pptx from deck pages: each page clones the template's title slide
// (no bullets) or its title-and-content slide (bullets), then gets its text.
// Add a picture to a slide part: media part, slide rel, a p:pic in the free
// area (right half when the slide has bullets, else under the title).
function addPicture(files, ct, part, bytes, sz, n, hasText, slideW, slideH) {
  var name = 'ppt/media/export' + n + '.' + sz.ext, rid = 'rIdPic' + n;
  files[name] = bytes;
  if (ct.indexOf('Extension="' + sz.ext + '"') < 0) ct = ct.replace('<Default ', '<Default Extension="' + sz.ext + '" ContentType="' + sz.mime + '"/><Default ');
  var rp = relsPath(part), rx = files[rp] ? Z.strFromU8(files[rp]) : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
  files[rp] = u(rx.replace('</Relationships>', '<Relationship Id="' + rid + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/' + name.split('/').pop() + '"/></Relationships>'));
  var bx = hasText ? slideW * 0.55 : slideW * 0.1, by = slideH * 0.3, bw = hasText ? slideW * 0.4 : slideW * 0.8, bh = slideH * 0.62;
  var sc = Math.min(bw / sz.w, bh / sz.h), w = Math.round(sz.w * sc), h = Math.round(sz.h * sc);
  var x = Math.round(bx + (bw - w) / 2), y = Math.round(by + (bh - h) / 2);
  var pic = '<p:pic><p:nvPicPr><p:cNvPr id="' + (9000 + n) + '" name="Picture ' + n + '"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
            '<p:blipFill><a:blip r:embed="' + rid + '"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="' + x + '" y="' + y + '"/>' +
            '<a:ext cx="' + w + '" cy="' + h + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>';
  files[part] = u(Z.strFromU8(files[part]).replace(/<\/p:spTree>/, pic + '</p:spTree>'));
  return ct;
}

function create(pages, opts) {
  opts = opts || {};
  var tpl = b64(require('_pptxtemplate')), t = read(tpl);
  var title = t.pages[0]._slide, content = t.pages[1]._slide, dropped = [];
  var want = pages.map(function (p, i) {
    var q = {};
    for (var k in p) if (k.charAt(0) !== '_' && k !== 'image') q[k] = p[k];
    if (p.image && !opts.image) dropped.push('slide ' + (i + 1) + ': picture');
    q._clone = p.bullets && p.bullets.length ? content : title;
    if (q.notes) { dropped.push('slide ' + (i + 1) + ': notes'); delete q.notes; }
    if (q.footer) { dropped.push('slide ' + (i + 1) + ': footer'); delete q.footer; }
    if (p.spec || p.mermaid) dropped.push('slide ' + (i + 1) + ': widget/diagram page');
    return q;
  });
  // Template text the new pages do not set must not leak through.
  var res = write(tpl, t.pages.map(function (p) { var q = {}; for (var k in p) q[k] = p[k]; return q; }), want);
  if (opts.image && pages.some(function (p) { return p.image; })) {
    // Pictures go in after the text: the written slides, in order.
    var files = Z.unzipSync(res.bytes), back = read(res.bytes), ct = Z.strFromU8(files['[Content_Types].xml']);
    var px = Z.strFromU8(files['ppt/presentation.xml']), sz0 = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(px);
    var W = sz0 ? +sz0[1] : 9144000, H = sz0 ? +sz0[2] : 6858000;
    pages.forEach(function (p, i) {
      if (!p.image || !back.pages[i]) return;
      var bytes = opts.image(p.image), sz = bytes ? require('_officeimg').size(bytes) : null;
      if (!sz) { dropped.push('slide ' + (i + 1) + ': picture ' + p.image); return; }
      ct = addPicture(files, ct, back.pages[i]._slide, bytes, sz, i + 1, !!((p.bullets && p.bullets.length) || p.body), W, H);
    });
    files['[Content_Types].xml'] = u(ct);
    return { bytes: Z.zipSync(files, { level: 6 }), dropped: dropped.concat(res.dropped) };
  }
  return { bytes: res.bytes, dropped: dropped.concat(res.dropped) };
}

function part(u8, name) { var f = Z.unzipSync(u8, { filter: function (x) { return x.name === name; } }); return f[name] || null; }

module.exports = { read: read, write: write, part: part, create: create };
