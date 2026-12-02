// PaperCiv terrain art "woodcut" on a fixed demo game, for the art picker (app.pick@full).
var civ = require('../../apps/games/adventure/paperciv@full/index.js');
module.exports = {
  name: 'app.civartwoodcut',
  render: function (ctx, env) { civ.preview(ctx, env, 'engraved', 'woodcut'); }
};
