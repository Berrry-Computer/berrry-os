const assert = require('node:assert/strict');
const fs = require('node:fs');
const reader = require('../os/lib/_claude_titles');
const user = content => JSON.stringify({ type: 'user', message: { content } }) + '\n';
let data = JSON.stringify({ type: 'attachment', data: 'x'.repeat(222385) }) + '\n' +
  user('<local-command-stdout>Goodbye!</local-command-stdout>') +
  user([{ type: 'text', text: 'Review music app design\nMore details' }]);
let reads = [];
const env = { fs: {
  stat: () => ({ size: Buffer.byteLength(data) }),
  readHead: (path, limit) => { reads.push(limit); return Buffer.from(data).subarray(0, limit).toString(); }
} };
let title = reader.title(env, 'session', 1, { title: '(no prompt)', mtime: 1 });
assert.equal(title.title, 'Review music app design');
assert.equal(title.found, true);
assert.deepEqual(reads, [65536, 131072, 262144]);
reads = [];
assert.equal(reader.title(env, 'session', 2, title), title);
assert.deepEqual(reads, []);
data = user('<command-name>/exit</command-name>') + user('<local-command-stdout>Goodbye!</local-command-stdout>');
title = reader.title(env, 'empty', 3);
assert.equal(title.found, false);
reads = [];
assert.equal(reader.title(env, 'empty', 3, title), title);
assert.deepEqual(reads, []);
data += user('A new prompt');
assert.equal(reader.title(env, 'empty', 4, title).title, 'A new prompt');
data = JSON.stringify({ type: 'attachment', data: 'x'.repeat(1100000) });
reads = [];
assert.equal(reader.title(env, 'bounded', 5).found, false);
assert.equal(reads.at(-1), 1048576);
console.log('Claude titles: large preamble, old cache, successful cache, command output, retry, bounded reads PASS');
