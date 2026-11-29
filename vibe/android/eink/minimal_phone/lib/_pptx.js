// _pptx.js -- PowerPoint .pptx -> deck pages for app.pager / app.deck,
// read-only (docs/office.md). Title placeholder -> heading, body
// placeholder paragraphs -> bullets (indented by level), subtitle and text
// boxes -> body, tables -> bullet rows, speaker notes -> notes. Pictures,
// charts and media are counted in `kept`.
//
//   read(u8) -> { pages: [{ type: 'slide', title, heading, body, bullets, notes }], kept }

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
      if (body) out.push({ ph: ph, paras: paragraphs(xml, body) });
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
    var heading = '', body = [], bullets = [], notes = '';
    shapes(xml).forEach(function (s) {
      if (s.table) { s.table.forEach(function (r) { bullets.push(r.join(' | ')); }); return; }
      var text = s.paras.map(function (p) { return p.text; });
      if (s.ph === 'title' || s.ph === 'ctrTitle') { if (!heading) heading = text.join(' '); else body.push(text.join(' ')); }
      else if (s.ph === 'subTitle') body.push(text.join(' '));
      else if (s.ph === 'dt' || s.ph === 'ftr' || s.ph === 'sldNum' || s.ph === 'hdr') return;
      else if (s.ph) s.paras.forEach(function (p) { bullets.push(new Array(Math.min(p.lvl, 4) + 1).join('  ') + p.text); });
      else body.push(text.join(' '));
    });
    var r = rels(files, part);
    Object.keys(r).forEach(function (k) {
      if (/notesSlide$/.test(r[k].type) && files[r[k].target]) {
        var nx = str(files, r[k].target);
        notes = shapes(nx).filter(function (s) { return s.ph === 'body'; })
          .map(function (s) { return s.paras.map(function (p) { return p.text; }).join(' '); }).join(' ');
      }
      if (/\/(audio|video|media)$/.test(r[k].type)) media++;
    });
    var page = { type: 'slide', title: heading || 'Slide ' + (n + 1) };
    if (heading) page.heading = heading;
    if (body.length) page.body = body.join('\n');
    if (bullets.length) page.bullets = bullets;
    if (notes) page.notes = notes;
    if (!heading && !body.length && !bullets.length) page.body = '(no text on this slide)';
    pages.push(page);
  });
  var kept = [];
  if (pics) kept.push(pics + (pics === 1 ? ' picture' : ' pictures'));
  if (charts) kept.push(charts + (charts === 1 ? ' chart' : ' charts'));
  if (media) kept.push('audio or video');
  kept.push('layouts and themes');
  return { pages: pages, kept: kept };
}

module.exports = { read: read };
