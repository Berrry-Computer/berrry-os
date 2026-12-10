// Claude may record large attachments before the first user prompt.
var META_PREFIXES = [
  '<command-name>', '<command-message>', '<command-args>',
  '<local-command-caveat>', '<local-command-stdout>', '<system-reminder>', '<no-input>',
  'Caveat:'
];

function _isMetaContent(s) {
  if (!s) return true;
  for (var i = 0; i < META_PREFIXES.length; i++) {
    if (s.indexOf(META_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function _firstTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      // Claude blocks are 'text'; Codex response_items use 'input_text'.
      if (b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') return b.text;
    }
  }
  return null;
}

function _clipTitle(first) {
  first = (first || '').split('\n')[0].replace(/^\s+|\s+$/g, '');
  if (!first) return null;
  return first.length > 80 ? first.substring(0, 77) + '...' : first;
}

function _extractTitle(data) {
  // Walk lines until we find a real user message. Bail early once found.
  var i = 0, n = data.length;
  while (i < n) {
    var nl = data.indexOf('\n', i);
    var end = nl < 0 ? n : nl;
    var line = data.substring(i, end);
    i = end + 1;
    if (!line || line.charAt(0) !== '{') continue;
    try {
      var rec = JSON.parse(line);
      if (rec.type !== 'user' || rec.isMeta) continue;
      var text = _firstTextFromContent(rec.message && rec.message.content);
      if (!text || _isMetaContent(text)) continue;
      var first = _clipTitle(text);
      if (!first) continue;
      return first;
    } catch (e) {}
  }
  return null;
}

module.exports = {
  title: function(env, path, mtime, cached) {
    // Version the cache: it survives hot reload, including old missing titles.
    if (cached && cached.version === 1 && (cached.found || cached.mtime === mtime)) return cached;
    var title = null;
    var stat = env.fs.stat(path);
    // Bound reads on the UI thread, as in the Codex title reader.
    for (var limit = 65536; limit <= 1048576; limit *= 2) {
      var head = env.fs.readHead(path, limit);
      if (!head) break;
      title = _extractTitle(head);
      if (title || (stat && stat.size <= limit)) break;
    }
    return { title: title || '(no prompt)', found: !!title, mtime: mtime, version: 1 };
  }
};
