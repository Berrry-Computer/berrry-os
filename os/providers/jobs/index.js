// Jobs provider for the claude_bridge CLI: the background-jobs table
// (lib/_jobs.js, docs/background-jobs.md) from the shell.
//
//   node scripts/vibe-data jobs list
//   node scripts/vibe-data --raw '{"provider":"jobs","method":"set","args":{"id":"t","fields":{"kind":"download","label":"Test"}}}'
//   node scripts/vibe-data --raw '{"provider":"jobs","method":"remove","args":{"id":"t"}}'
//
// The reply also says what service.jobs last asked the host to keep running,
// which is how a background test checks the keepalive from outside.

var jobs = require('./_jobs.js');

function snapshot(env) {
    return { jobs: jobs.list(env), status: jobs.statusLine(env), at: Date.now() };
}

module.exports = {
    list: function (env) { return snapshot(env); },

    set: function (env, args) {
        var id = args && typeof args.id === 'string' ? args.id : '';
        if (!id) throw new Error('set needs id');
        jobs.set(env, id, (args && args.fields) || {});
        return snapshot(env);
    },

    remove: function (env, args) {
        var id = args && typeof args.id === 'string' ? args.id : '';
        if (!id) throw new Error('remove needs id');
        jobs.remove(env, id);
        return snapshot(env);
    }
};
