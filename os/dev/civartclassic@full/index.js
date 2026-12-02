// PaperCiv terrain art "classic" on a fixed demo game, for the art picker (app.pick@full).
var civ = require('../../apps/games/adventure/paperciv@full/index.js');
module.exports = {
  name: 'app.civartclassic',
  render: function (ctx, env) { civ.preview(ctx, env, 'engraved', 'classic'); }
};
