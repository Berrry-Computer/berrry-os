// PaperCiv map look "atlas" on a fixed demo game, for the look picker (app.pick@full).
var civ = require('../../apps/games/adventure/paperciv@full/index.js');
module.exports = {
  name: 'app.civatlas',
  render: function (ctx, env) { civ.preview(ctx, env, 'atlas'); }
};
