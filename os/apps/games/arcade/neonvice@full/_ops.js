// Optional street operations, garage progression, and resumable runs.
var PURPLE='#bd9cff';
var City=require('./_city.js');
var upgrades=exports.upgrades=[
  {key:'armor',name:'CERAMIC ARMOR',desc:'Take 18% less damage per level.',cost:450},
  {key:'motor',name:'AFTERBURNER',desc:'Higher top speed and stronger boost.',cost:600},
  {key:'emp',name:'WIDEBAND EMP',desc:'Wider pulse. Faster recharge.',cost:550}
];
exports.init=function(g){
  g.mods={armor:0,motor:0,emp:0};g.intercepts=0;g.strikes=[];g.nextStrike=4;
  g.shopMsg='Credits buy freedom. Upgrades stay with you this run.';
  g.rival=City.car(45);City.advance(g.rival,0);
  g.rival.stun=0;g.rival.respawn=0;g.rival.hp=100;g.rival.color=PURPLE;
};
exports.nearGarage=function(g){return Math.hypot(g.x-City.garage[0],g.y-City.garage[1])<85;};
exports.canSteal=function(g){return g.rival.respawn===0&&g.rival.stun>0&&Math.hypot(g.x-g.rival.x,g.y-g.rival.y)<78;};
exports.purchase=function(g,index){
  var u=upgrades[index];if(!u)return false;
  var level=g.mods[u.key],price=u.cost*(level+1);
  if(level>=3){g.shopMsg=u.name+' / MAXIMUM LEVEL';return false;}
  if(g.cash<price){g.shopMsg='Need $'+(price-g.cash)+' more for '+u.name+'.';return false;}
  g.cash-=price;g.mods[u.key]++;g.shopMsg=u.name+' / LEVEL '+(level+1)+' INSTALLED';return true;
};
exports.tick=function(g,dt,damage,burst,tell){
  var r=g.rival;
  if(r.respawn>0){r.respawn=Math.max(0,r.respawn-dt);if(r.respawn===0){var c=City.car(45);Object.keys(c).forEach(function(k){r[k]=c[k];});City.advance(r,0);r.stun=0;}}
  else if(r.stun>0)r.stun=Math.max(0,r.stun-dt);
  else{
    City.advance(r,(112+g.intercepts*8)*dt);
  }
  // Security fires at a marked location. Move out before the ring closes.
  if(g.heat>=2&&g.drones.some(function(d){return d.stun===0&&Math.hypot(g.x-d.x,g.y-d.y)<300;})){
    g.nextStrike-=dt;
    if(g.nextStrike<=0){
      g.strikes.push({x:g.x,y:g.y,t:1.35,boom:false});g.nextStrike=Math.max(2.2,5-g.heat*.4);
      tell('SECURITY LOCK / MOVE OUT OF THE RED RING');
    }
  }else g.nextStrike=Math.max(g.nextStrike,1.5);
  g.strikes=g.strikes.filter(function(s){
    s.t-=dt;
    if(s.t<=0&&!s.boom){s.boom=true;burst(s.x,s.y,'#ff488b',18);if(Math.hypot(g.x-s.x,g.y-s.y)<43)damage(22);}
    return s.t>-.35;
  });
};
exports.snapshot=function(g){
  if(!g||['play','pause','garage','resume','map'].indexOf(g.phase)<0)return null;
  var copy=JSON.parse(JSON.stringify(g));
  copy.phase='resume';copy.speed=0;copy.particles=[];copy.skids=[];copy.shake=0;
  return {version:1,game:copy};
};
exports.restore=function(saved){
  if(!saved||saved.version!==1||!saved.game)return null;
  var g=saved.game;
  if(!isFinite(g.x)||!isFinite(g.y)||g.x<0||g.x>1920||g.y<0||g.y>1920||
    !g.mods||!g.rival||!Array.isArray(g.cars)||g.car< -1||g.car>=g.cars.length||
    !Array.isArray(g.caches)||!Array.isArray(g.strikes)||g.job<0||g.job>2||g.hp<=0)return null;
  g=City.migrate(g);g.phase='resume';g.speed=0;return g;
};
