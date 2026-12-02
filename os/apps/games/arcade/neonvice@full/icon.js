module.exports=function(c,env){
  var s=Math.min(env.w,env.h);c.save();c.translate((env.w-s)/2,(env.h-s)/2);c.scale(s/100);
  c.setColor('#000000');c.fillRect(5,5,24,30);c.fillRect(71,5,24,42);c.fillRect(5,68,24,27);c.fillRect(71,75,24,20);
  c.setColor('#ffffff');c.fillRect(10,11,4,4);c.fillRect(20,11,4,4);c.fillRect(77,12,12,4);
  c.setColor('#000000');c.fillPolygon([41,21,59,21,64,34,64,76,58,83,42,83,36,76,36,34]);
  c.setColor('#ffffff');c.fillRect(40,39,20,12);c.fillRect(41,67,18,7);c.fillRect(39,26,5,4);c.fillRect(56,26,5,4);
  c.setColor('#000000');c.fillRect(48,4,4,10);c.fillRect(48,89,4,9);c.restore();
};
