// Read progressively: Codex can put a large instruction preamble before the
// first user message. Cache successful titles for the lifetime of the widget.
function extract(data) {
  var lines = data.split('\n');
  for (var i = 0; i < lines.length; i++) {
    try {
      var rec = JSON.parse(lines[i]), p = rec.payload, text = null;
      if (rec.type === 'event_msg' && p && p.type === 'user_message') text = p.message;
      else if (rec.type === 'response_item' && p && p.type === 'message' && p.role === 'user') {
        var content = p.content || [];
        if (typeof content === 'string') text = content;
        else for (var j = 0; j < content.length; j++) {
          if (content[j] && (content[j].type === 'text' || content[j].type === 'input_text')) {
            text = content[j].text;
            break;
          }
        }
      }
      if (typeof text !== 'string' || /^(<environment_context>|<permissions instructions>|<user_instructions>|# AGENTS\.md instructions|<command-name>|<command-message>|<command-args>|<local-command-caveat>|<system-reminder>|<no-input>|Caveat:)/.test(text)) continue;
      text = text.split('\n')[0].replace(/^\s+|\s+$/g, '');
      if (text) return text.length > 80 ? text.substring(0, 77) + '...' : text;
    } catch (e) {}
  }
  return null;
}

module.exports = {
  title: function(env, path, mtime, cached) {
    // Pre-reader caches lack `found`; reparse them even if mtime is unchanged.
    if (cached && typeof cached.found === 'boolean' && (cached.found || cached.mtime === mtime)) return cached;
    var title = null;
    var stat = env.fs.stat(path);
    for (var limit = 65536; limit <= 1048576; limit *= 2) {
      var head = env.fs.readHead(path, limit);
      if (!head) break;
      title = extract(head);
      if (title || (stat && stat.size <= limit)) break;
    }
    return { title: title || '(codex session)', found: !!title, mtime: mtime };
  }
};
