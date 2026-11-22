// PaperCiv map look "wash" on a fixed demo game, for the look picker (app.pick@full).
var civ = require('../../apps/games/adventure/paperciv@full/index.js');
module.exports = {
  name: 'app.civwash',
  render: function (ctx, env) { civ.preview(ctx, env, 'wash'); }
};
