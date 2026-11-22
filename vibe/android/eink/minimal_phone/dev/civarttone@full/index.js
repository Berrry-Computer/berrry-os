// PaperCiv terrain art "tone" on a fixed demo game, for the art picker (app.pick@full).
var civ = require('../../apps/games/adventure/paperciv@full/index.js');
module.exports = {
  name: 'app.civarttone',
  render: function (ctx, env) { civ.preview(ctx, env, 'engraved', 'tone'); }
};
