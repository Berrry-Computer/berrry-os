module.exports = {
  render: function(ctx, env) {
    ctx.clear('#ffffff');
    // big
    env.renderIcon('app.soccer@full()', { x: 100, y: 100, w: 400, h: 400 });
    // tile-size (as on launcher, ~90px)
    env.renderIcon('app.soccer@full()', { x: 60, y: 560, w: 90, h: 90 });
    env.renderIcon('app.soccer@full()', { x: 260, y: 560, w: 60, h: 60 });
    ctx.setColor('#000000'); ctx.setFont(14);
    ctx.fillText('400px', 260, 520); ctx.fillText('90 / 60px', 60, 670);
  }
};
