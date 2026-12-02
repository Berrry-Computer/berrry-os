// _csv.js -- RFC 4180 CSV: quoted fields, "" escapes, CRLF or LF, a quoted
// newline inside a field. Rows are arrays of strings; nothing is typed here.
//   parse(text) -> [[...], ...]     stringify(rows) -> text (LF, final newline)

function parse(text) {
  var rows = [], row = [], field = '', i = 0, n = text.length, q = false;
  if (text.charCodeAt(0) === 0xFEFF) i = 1;
  for (; i < n; i++) {
    var c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"' && field === '') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function cell(s) {
  s = s == null ? '' : String(s);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function stringify(rows) {
  return rows.map(function (r) { return r.map(cell).join(','); }).join('\n') + '\n';
}

module.exports = { parse: parse, stringify: stringify };
