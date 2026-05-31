// fs provider — filesystem queries via env.fs.
// All paths are absolute (no implicit sandbox) since the CLI caller is
// typically running outside the data sandbox and wants to inspect arbitrary
// locations under /sdcard/. env.fs.* still enforces its own rules.
//
// Methods:
//   stat(env, {path})            → {size, mtime, isDir} or null
//   read(env, {path, max?})      → string (up to `max` bytes, default 64K)
//   ls(env, {path})              → [{name, size, mtime, isDir}]
//   head(env, {path, bytes?})    → string (first N bytes, default 4096)
//   tail(env, {path, bytes?})    → string (last N bytes, default 4096)
//   exists(env, {path})          → bool

function need(args, key) {
  if (!args || args[key] === undefined || args[key] === null || args[key] === '') {
    throw new Error('missing required arg: ' + key);
  }
  return args[key];
}

module.exports = {
  stat: function(env, args) {
    return env.fs.stat(need(args, 'path'));
  },
  read: function(env, args) {
    var p = need(args, 'path');
    var max = Number(args.max) || 65536;
    return env.fs.readHead(p, max);
  },
  ls: function(env, args) {
    return env.fs.readDirStat(need(args, 'path'));
  },
  head: function(env, args) {
    var bytes = Number(args.bytes) || 4096;
    return env.fs.readHead(need(args, 'path'), bytes);
  },
  tail: function(env, args) {
    var bytes = Number(args.bytes) || 4096;
    return env.fs.readTail(need(args, 'path'), bytes);
  },
  exists: function(env, args) {
    return !!env.fileExists(need(args, 'path'));
  }
};
