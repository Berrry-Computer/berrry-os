// berrry-claude-ios-flat 1 version=sh-main
// `sh ARGS` in the bare-metal terminal's line shell (claude_term.zig): runs
// `bash ARGS` the way Claude Code's Bash tool does (child_process.spawn ->
// just-bash in-process, jb-shell.js), with no Claude Code loaded. For
// trying commands and for self-tests (claude.autorun `sh -c '...'`). Prints
// "[sh: exit N, T ms]" at the end. stdin is not connected.
// (The marker line above makes the host's bootstrap run this file as is.)
var cp = require('child_process');
var t0 = Date.now();
var args = process.argv.slice(2);
var child = cp.spawn('bash', args.length ? args : ['-c', 'echo "usage: sh -c CMDS"'], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', function (d) { process.stdout.write(d); });
child.stderr.on('data', function (d) { process.stderr.write(d); });
child.on('error', function (e) { process.stderr.write('sh: ' + e.message + '\n'); });
child.on('close', function (code) {
  process.stderr.write('[sh: exit ' + code + ', ' + (Date.now() - t0) + ' ms]\n');
  process.exitCode = code || 0;
});
