// Layout preview for app.sysmon (app.pick): the real drawing code, demo data.
var M = require('../../apps/system/sysmon@full/index.js');
module.exports = {
  render(ctx, env) { M._preview(ctx, env, 'rows', 'cpu'); }
};
