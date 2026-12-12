// _folders.js -- folders the user linked from other file providers
// (architecture layer 4).
//
//   var Folders = require('_folders');
//   Folders.available(env)      this host can link outside folders
//   Folders.list(env)           [{id, name, path, link, kind, ok, stale}]
//                               path = the folder itself (read/write in
//                               place), link = $HOME/folders/<name>, the
//                               same folder for the terminal and agents
//   Folders.pick(env)           show the system folder picker; false if busy
//   Folders.status(env)         {state: idle|picking|added|cancelled|error,
//                                id, path, name, error}
//   Folders.remove(env, id)     forget one (the files stay where they are)
//   Folders.containing(env, p)  the linked folder p is inside, or null
//
// Backends:
//   iOS      env.folders (hosts/ios/OpenIn.m, BerrryFolders): a
//            UIDocumentPicker for UTTypeFolder, one security-scoped bookmark
//            per folder in Library/Application Support/berrry/folders.json,
//            resolved (and refreshed when stale) at every launch.
//   Android  none needed: all-files access already reaches shared storage.
//            ACTION_OPEN_DOCUMENT_TREE would be the route to SD cards and
//            cloud providers.
//   Kindle   none.

function available(env) {
  return !!(env && env.folders && env.folders.list) && hostSupports(env, 'folderAccess');
}

function list(env) {
  if (!available(env)) return [];
  try { return env.folders.list() || []; } catch (_) { return []; }
}

function pick(env) {
  if (!available(env)) return false;
  try { return !!env.folders.pick(); } catch (_) { return false; }
}

function status(env) {
  if (!available(env)) return { state: 'idle' };
  try { return env.folders.status() || { state: 'idle' }; } catch (_) { return { state: 'idle' }; }
}

function remove(env, id) {
  if (!available(env)) return false;
  try { return !!env.folders.remove(id); } catch (_) { return false; }
}

function containing(env, path) {
  if (!path) return null;
  var all = list(env);
  for (var i = 0; i < all.length; i++) {
    var f = all[i];
    if (f.ok && f.path && (path === f.path || path.indexOf(f.path + '/') === 0)) return f;
  }
  return null;
}

module.exports = {
  available: available, list: list, pick: pick, status: status,
  remove: remove, containing: containing
};
