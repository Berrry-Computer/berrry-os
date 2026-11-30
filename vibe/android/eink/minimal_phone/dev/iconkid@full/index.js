// Child half of dev.icontest: draws the test icon at its own (10, 10).
module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  env.renderIcon('app.clock@full()', { x: 10, y: 10, w: 60, h: 60 });
} };
