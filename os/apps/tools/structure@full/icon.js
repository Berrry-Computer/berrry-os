// Structure — small node tree diagram.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var boxW = Math.floor(s * 0.32);
  var boxH = Math.floor(s * 0.18);
  var cx = Math.floor(w / 2);
  var topY = Math.floor(h * 0.14);
  var midY = Math.floor(h * 0.43);
  var botY = Math.floor(h * 0.68);
  var leftX = Math.floor(w * 0.13);
  var rightX = w - leftX - boxW;
  var topX = cx - Math.floor(boxW / 2);

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(t);

  ctx.strokeRect(topX, topY, boxW, boxH);
  ctx.strokeRect(leftX, midY, boxW, boxH);
  ctx.strokeRect(rightX, midY, boxW, boxH);
  ctx.strokeRect(topX, botY, boxW, boxH);

  var tx = cx;
  var ty = topY + boxH;
  var my = midY - Math.floor(s * 0.09);
  ctx.drawLine(tx, ty, tx, my);
  ctx.drawLine(tx, my, leftX + Math.floor(boxW / 2), my);
  ctx.drawLine(tx, my, rightX + Math.floor(boxW / 2), my);
  ctx.drawLine(leftX + Math.floor(boxW / 2), my, leftX + Math.floor(boxW / 2), midY);
  ctx.drawLine(rightX + Math.floor(boxW / 2), my, rightX + Math.floor(boxW / 2), midY);
  ctx.drawLine(cx, midY + boxH, cx, botY);
};
