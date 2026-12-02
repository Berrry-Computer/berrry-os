// Neon Vice: native canvas open-world arcade game. No network or assets.
var City = require('./_city.js');
var Ops = require('./_ops.js');
var G, view, held = {}, last = 0, lastSave = 0, liveControl = {};
var SIZE = 1920;
var CYAN = '#55f5e8', PINK = '#ff488b', GOLD = '#ffe082';
var jobs = [
  {from:[370,50], to:[1010,690], name:'GHOST IN THE WIRE', desc:'Intercept the stolen memory shard.', reward:800},
  {from:[1330,370], to:[690,1330], name:'BLACK MARKET', desc:'Move an illegal neural implant.', reward:1200},
  {from:[1650,1010], to:[50,1650], name:'THE LAST TRANSMISSION', desc:'Get the evidence out of the city.', reward:2000}
];
jobs.forEach(function(j,i){j.from=City.jobs[i].from;j.to=City.jobs[i].to;});
function clamp(x,a,b) { return Math.max(a,Math.min(b,x)); }
function dist(a,b) { return Math.hypot(a.x-b.x,a.y-b.y); }
function fresh() {
  var g = {phase:'intro',mapVersion:2,x:City.spawn[0],y:City.spawn[1],a:0, car:-1, hp:100,heat:0,cash:0,
    job:0,cargo:false,done:0, cars:[], drones:[], particles:[],cool:0, boost:100,
    time:0, msg:'A stolen car. Three secrets. One way out.',msgT:5, pulse:0,inv:0, shots:0,
    speed:0,shake:0,skids:[],caches:[],combo:0,comboT:0,repair:0,flash:0,
    deliveryAt:0,bonus:0,droneKills:0};
  for(var i=0;i<32;i++) {
    var c=City.car(i);c.hp=100;c.speed=0;c.traffic=i>5;
    c.color=[CYAN,PINK,GOLD,'#a499ff','#84c5fa'][i%5];City.advance(c,0);
    if(i===0){c.x=g.x+46;c.y=g.y+5.52;c.a=Math.atan2(30,250);}
    for(var retry=0;retry<12&&(g.cars.some(function(o){return dist(c,o)<58;})||(i>0&&Math.hypot(c.x-g.x,c.y-g.y)<90));retry++)City.advance(c,65);
    g.cars.push(c);
  }
  g.cars[0].x=g.x+46;g.cars[0].y=g.y+5.52;g.cars[0].a=Math.atan2(30,250);g.cars[0].traffic=false;
  City.pickups.forEach(function(p){g.caches.push({x:p[0],y:p[1],taken:false});});
  Ops.init(g);
  return g;
}
function tell(s) { G.msg=s; G.msgT=3.4; }
function ink(env) { return !!(env.screen&&env.screen.eink) || !!(env.layers&&env.layers.cadence&&env.layers.cadence()==='ink'); }
function geom(env) {
  // Height caps the UI scale in landscape and in the terminal modal. Use
  // the resulting full width instead of stretching a portrait-only canvas.
  var k=Math.min(env.w/600,env.h/640), h=env.h/k, w=env.w/k;
  var pad={x:104,y:h-110,r:80};
  var buttons=[
    {x:pad.x-28,y:pad.y-80,w:56,h:52,id:'up'},
    {x:pad.x-80,y:pad.y-28,w:52,h:56,id:'left'},
    {x:pad.x-28,y:pad.y+28,w:56,h:52,id:'down'},
    {x:pad.x+28,y:pad.y-28,w:52,h:56,id:'right'},
    {cx:w-112,cy:h-174,r:34,id:'boost',label:'BOOST'},
    {cx:w-158,cy:h-80,r:42,id:'action',label:Ops.canSteal(G)?'STEAL':Ops.nearGarage(G)?'TUNE':G.car>=0?'EXIT':'JACK'},
    {cx:w-60,cy:h-80,r:36,id:'emp',label:G.cool>0?Math.ceil(G.cool)+'s':'EMP'}
  ];
  buttons.forEach(function(b){if(b.r){b.x=b.cx-b.r;b.y=b.cy-b.r;b.w=b.h=b.r*2;}});
  return {k:k,w:w,h:h,top:0,bottom:h,play:h,pad:pad,buttons:buttons,zoom:.8};
}
function solid(x,y,r) {
  if(x<r||y<r||x>SIZE-r||y>SIZE-r) return true;
  return City.solid(x,y,r);
}
function burst(x,y,color,n) {
  for(var i=0;i<n;i++) G.particles.push({x:x,y:y,vx:(Math.random()-.5)*160,vy:(Math.random()-.5)*160,t:.45,color:color});
}
function move(o,dx,dy,r) {
  // Substeps keep boosted cars from skipping through thin shop walls.
  var hit=false,n=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy))/Math.max(4,r)));
  dx/=n;dy/=n;
  for(var i=0;i<n;i++){
    if(!solid(o.x+dx,o.y,r)) o.x+=dx; else hit=true;
    if(!solid(o.x,o.y+dy,r)) o.y+=dy; else hit=true;
  }
  return hit;
}
function damage(n) {
  if(G.inv>0) return;
  n*=1-G.mods.armor*.18;
  G.hp=Math.max(0,G.hp-n); G.inv=.65;G.shake=6;G.combo=0;burst(G.x,G.y,PINK,8);
  if(G.hp<=0) { G.phase='lost'; tell('Your signal went dark.'); }
}
function action() {
  if(G.phase!=='play') return;
  if(Ops.canSteal(G)){
    G.rival.respawn=24;G.intercepts++;G.cash+=600;G.heat=Math.min(5,G.heat+1);
    G.flash=.5;burst(G.rival.x,G.rival.y,GOLD,22);tell('COURIER INTERCEPTED / +$600 / CARGO SOLD');return;
  }
  if(Ops.nearGarage(G)){G.phase='garage';G.speed=0;held={};return;}
  if(G.car>=0) {
    var c=G.cars[G.car], exits=[[28,0],[-28,0],[0,34],[0,-34]], placed=false;
    for(var j=0;j<exits.length;j++) if(!solid(c.x+exits[j][0],c.y+exits[j][1],8)) {
      G.x=c.x+exits[j][0];G.y=c.y+exits[j][1];placed=true;break;
    }
    if(placed) {c.speed=0;G.speed=0;G.car=-1;tell('On foot. Find another ride.');}
    return;
  }
  var best=-1,d=70;
  G.cars.forEach(function(c,i) {var n=dist(G,c);if(n<d&&c.hp>0){best=i;d=n;}});
  if(best<0) {tell('Get closer to a car to jack in.');return;}
  G.car=best;G.speed=0;var c=G.cars[best];c.traffic=false;G.x=c.x;G.y=c.y;G.a=c.a;
  G.heat=Math.min(5,G.heat+.7);tell('Vehicle hacked. You own the streets.');
}
function emp() {
  if(G.cool>0||G.phase!=='play') return;
  G.cool=4-G.mods.emp*.6;G.pulse=.6;G.shots++;
  var radius=180+G.mods.emp*45;
  var hits=0;
  G.drones.forEach(function(d){if(dist(G,d)<radius){d.stun=4+G.mods.emp*.5;hits++;burst(d.x,d.y,CYAN,12);}});
  G.strikes=G.strikes.filter(function(s){return Math.hypot(G.x-s.x,G.y-s.y)>radius;});
  var rival=G.rival;
  if(rival.respawn===0&&dist(G,rival)<radius){rival.stun=5+G.mods.emp;burst(rival.x,rival.y,CYAN,15);tell('COURIER DISABLED / GET CLOSE AND TAP STEAL');}
  else tell(hits?'EMP: security disabled.':'EMP burst. Security is listening.');
  G.droneKills+=hits;
  G.heat=Math.min(5,G.heat+.35);
}
function start(env) {G=fresh();G.phase='play';env.state.run=Ops.snapshot(G);last=Date.now();lastSave=last;held={};if(!ink(env)) env.timer(33);}
function resume(env){G.phase='play';last=Date.now();held={};if(!ink(env))env.timer(33);}
function target() {var j=jobs[G.job];return G.cargo?j.to:j.from;}
function step(dt,control) {
  if(G.phase!=='play')return;
  G.time+=dt;G.cool=Math.max(0,G.cool-dt);G.inv=Math.max(0,G.inv-dt);
  G.msgT=Math.max(0,G.msgT-dt);G.pulse=Math.max(0,G.pulse-dt);
  var dx=(control.right?1:0)-(control.left?1:0),dy=(control.down?1:0)-(control.up?1:0);
  // Boost alone launches along the current heading, including on e-ink.
  if(control.boost&&G.car>=0&&!dx&&!dy){dx=Math.cos(G.a);dy=Math.sin(G.a);}
  var moving=dx||dy, speed=G.car>=0?235+G.mods.motor*25:92, boost=control.boost&&G.car>=0&&G.boost>0&&moving;
  G.shake=Math.max(0,G.shake-dt*20);G.flash=Math.max(0,G.flash-dt);
  G.repair=Math.max(0,G.repair-dt);G.comboT=Math.max(0,G.comboT-dt);if(G.comboT===0)G.combo=0;
  if(boost){speed=360+G.mods.motor*30;G.boost=Math.max(0,G.boost-dt*30);} else G.boost=Math.min(100,G.boost+dt*13);
  var desiredSpeed=moving?speed*(control.throttle==null?1:control.throttle):0;
  if(G.car>=0)G.speed+=clamp(desiredSpeed-G.speed,-dt*650,dt*(boost?750:520));
  else G.speed=desiredSpeed;
  var turn=0;
  if(moving) {
    var angle=Math.atan2(dy,dx), difference=Math.atan2(Math.sin(angle-G.a),Math.cos(angle-G.a));
    turn=clamp(difference,-dt*(G.car>=0?5.5:12),dt*(G.car>=0?5.5:12));G.a+=turn;
  }
  if(G.speed>1) {
    var ox=G.x,oy=G.y;
    var travel=G.car>=0?G.a:Math.atan2(dy,dx);
    var hit=move(G,Math.cos(travel)*G.speed*dt,Math.sin(travel)*G.speed*dt,G.car>=0?16:7);
    if(hit&&G.car>=0) {damage(boost?9:3);G.speed*=.25;G.heat=Math.min(5,G.heat+dt*.2);}
    if(boost) burst(G.x-Math.cos(G.a)*25,G.y-Math.sin(G.a)*25,CYAN,2);
    if(G.car>=0&&Math.abs(turn)>.055&&G.speed>110){
      G.skids.push({x:ox,y:oy,X:G.x,Y:G.y,t:7});if(G.skids.length>90)G.skids.shift();
    }
  }
  if(G.car>=0) {var ride=G.cars[G.car];ride.x=G.x;ride.y=G.y;ride.a=G.a;ride.speed=G.speed;}
  G.cars.forEach(function(c,i){
    if(c.traffic)City.advance(c,dt*(65+(i%4)*8));
    if(i!==G.car&&dist(G,c)<(G.car>=0?27:19)&&moving){
      damage(G.car>=0?5:8);G.heat=Math.min(5,G.heat+dt*.7);
    }
    if(i!==G.car&&G.car>=0&&G.speed>175&&dist(G,c)<58&&dist(G,c)>30&&(!c.passed||G.time-c.passed>4)){
      c.passed=G.time;G.combo++;G.comboT=4;G.cash+=25*G.combo;tell('NEAR MISS / x'+G.combo+' / +$'+25*G.combo);
    }
  });
  G.skids=G.skids.filter(function(s){s.t-=dt;return s.t>0;});
  G.caches.forEach(function(c){if(!c.taken&&dist(G,c)<29){c.taken=true;G.cash+=150;G.boost=100;G.flash=.3;burst(c.x,c.y,GOLD,15);tell('BLACKBOX FOUND / +$150 / BOOST REFILLED');}});
  if(G.repair===0&&Math.hypot(G.x-City.garage[0],G.y-City.garage[1])<38&&(G.hp<100||G.heat>0)){
    G.hp=100;G.heat=Math.max(0,G.heat-2);G.repair=18;G.flash=.4;tell('GHOST GARAGE / REPAIRED / SIGNAL SCRUBBED');
  }
  G.heat=Math.max(G.cargo?1:0,G.heat-dt*.045);
  var desired=Math.min(6,Math.floor(G.heat*1.3));
  if(G.drones.length<desired) {
    var a=Math.random()*Math.PI*2;
    G.drones.push({x:clamp(G.x+Math.cos(a)*420,20,SIZE-20),y:clamp(G.y+Math.sin(a)*420,20,SIZE-20),stun:0});
  }
  if(G.drones.length>desired) G.drones.pop();
  G.drones.forEach(function(d){
    d.stun=Math.max(0,d.stun-dt);if(d.stun>0)return;
    var l=dist(d,G), v=G.car>=0?145:70;
    if(l>12){d.x+=(G.x-d.x)/l*v*dt;d.y+=(G.y-d.y)/l*v*dt;}
    if(l<27) damage(7);
  });
  if(G.phase==='play')Ops.tick(G,dt,damage,burst,tell);
  if(G.phase!=='play')return;
  var t=target();
  if(Math.hypot(G.x-t[0],G.y-t[1])<42) {
    if(!G.cargo){G.cargo=true;G.deliveryAt=G.time;G.flash=.6;G.heat=Math.min(5,G.heat+1.3);tell('SHARD ACQUIRED. Follow the gold beacon.');}
    else {
      var bonus=G.time-G.deliveryAt<60?300:0;
      G.bonus+=bonus;G.cash+=jobs[G.job].reward+bonus;G.done++;G.cargo=false;G.flash=.8;G.hp=Math.min(100,G.hp+30);G.heat=Math.max(0,G.heat-1.5);
      if(G.job===jobs.length-1) {G.phase='won';tell('The city belongs to the ghosts.');}
      else {G.job++;tell('CONTRACT COMPLETE / +$'+(jobs[G.job-1].reward+bonus));}
    }
  }
  G.particles=G.particles.filter(function(p){p.x+=p.vx*dt;p.y+=p.vy*dt;p.t-=dt;return p.t>0;});
}
function controls(env,gm) {
  var out={},now=Date.now();
  Object.keys(held).forEach(function(k){if(held[k]>now)out[k]=true;});
  if(env.touches) {
    var ts=env.touches();
    (ts||[]).forEach(function(t){
      var x=t.x/gm.k,y=t.y/gm.k;
      var dx=x-gm.pad.x,dy=y-gm.pad.y,length=Math.hypot(dx,dy);
      if(length<gm.pad.r+12) {
        if(Math.abs(dx)>16)out[dx<0?'left':'right']=true;
        if(Math.abs(dy)>16)out[dy<0?'up':'down']=true;
        out.stickX=dx/Math.max(1,length)*Math.min(38,length);
        out.stickY=dy/Math.max(1,length)*Math.min(38,length);
        out.throttle=clamp((length-16)/40,0,1);
      }
      var b=gm.buttons[4];if(Math.hypot(x-b.cx,y-b.cy)<=b.r)out.boost=true;
    });
  }
  return out;
}
function box(c,x,y,w,h,color) {c.setColor(color);c.fillRect(x,y,w,h);}
function text(c,s,x,y,size,color) {c.setColor(color||'#edf7ff');c.setFont(size*view.k,'mono');c.fillText(s,x,y);}
function line(c,x,y,X,Y,color,width) {c.setColor(color);c.setLineWidth((width||1)*view.k);c.drawLine(x,y,X,Y);}
function ring(c,x,y,r,color,width) {c.setColor(color);c.setLineWidth((width||1)*view.k);c.drawCircle(x,y,r);}
function palette(env) {return ink(env)?{bg:'#ffffff',road:'#ffffff',side:'#eeeeee',roof:'#ffffff',edge:'#000000',detail:'#cccccc',txt:'#000000',panel:'#ffffff',cyan:'#000000',pink:'#000000',gold:'#000000'}:
  {bg:'#080f1c',road:'#111d2b',side:'#1b2c3b',roof:'#172236',edge:'#2e4257',detail:'#25354c',txt:'#edf7ff',panel:'#080f1c',cyan:CYAN,pink:PINK,gold:GOLD};}
function car(c,o,p,player) {
  var co=Math.cos(o.a),si=Math.sin(o.a);
  function poly(points,color,alpha){var pts=[];
    for(var i=0;i<points.length;i+=2)pts.push(o.x+points[i]*co-points[i+1]*si,o.y+points[i]*si+points[i+1]*co);
    c.setColor(color);c.setAlpha(alpha);c.fillPolygon(pts);c.setAlpha(1);
  }
  function rect(x,y,w,h,color) {
    var pts=[];[[x,y],[x+w,y],[x+w,y+h],[x,y+h]].forEach(function(t){pts.push(o.x+t[0]*co-t[1]*si,o.y+t[0]*si+t[1]*co);});
    c.setColor(color);c.fillPolygon(pts);
  }
  if(p.road!=='#ffffff'){
    poly([22,-9,116,-33,116,-5,22,-3],'#d2fff4',player?.13:.05);
    poly([22,3,116,5,116,33,22,9],'#d2fff4',player?.13:.05);
    if(player)poly([-30,-18,29,-18,29,18,-30,18],p.cyan,.13);
  }
  rect(-21,-13,46,29,'#02070e');
  rect(-23,-11,46,22,p.road==='#ffffff'?'#000000':o.color);
  rect(-9,-9,17,18,p.road==='#ffffff'?'#ffffff':'#0b1729');
  rect(9,-9,5,18,p.cyan);rect(20,-10,3,5,'#ffffff');rect(20,5,3,5,'#ffffff');
  rect(-24,-10,3,5,p.pink);rect(-24,5,3,5,p.pink);
  if(player){ring(c,o.x,o.y,33,p.cyan,1);rect(-17,-2,7,4,p.pink);}
}
function city(c,env,p,gm) {
  var z=gm.zoom,vw=gm.w/z,vh=gm.play/z;
  // Follow the player while keeping the edges of the city in the viewport.
  var camX=clamp(G.x-vw/2,0,Math.max(0,SIZE-vw)),camY=clamp(G.y-vh*.46,0,Math.max(0,SIZE-vh));
  c.save();c.clip(0,gm.top,gm.w,gm.play);c.translate(0,gm.top);
  if(!ink(env)&&G.shake>0)c.translate(Math.sin(G.time*73)*G.shake,Math.cos(G.time*91)*G.shake);
  c.scale(z);c.translate(-camX,-camY);
  City.drawMap(c,p,camX,camY,vw,vh,view.k);
  G.skids.forEach(function(s){line(c,s.x-6,s.y,s.X-6,s.Y,p.edge,2);line(c,s.x+6,s.y,s.X+6,s.Y,p.edge,2);});
  G.caches.forEach(function(cache){if(cache.taken)return;
    c.setColor(p.gold);c.fillPolygon([cache.x,cache.y-10,cache.x+8,cache.y,cache.x,cache.y+10,cache.x-8,cache.y]);
    ring(c,cache.x,cache.y,17,p.gold,1);
  });
  var gx=City.garage[0],gy=City.garage[1];
  ring(c,gx,gy,35,p.cyan,2);line(c,gx-13,gy,gx+13,gy,p.cyan,4);line(c,gx,gy-13,gx,gy+13,p.cyan,4);
  text(c,'GHOST GARAGE',gx-47,gy-51,12,p.cyan);
  text(c,'REPAIR + UPGRADES',gx-63,gy+39,11,p.cyan);
  var t=target(),col=G.cargo?p.gold:p.cyan;
  // A street-following GPS route makes the next contract easy to find.
  var route=City.route(G.x,G.y,t[0],t[1],G.car>=0?16:7);
  c.setColor(col);c.setAlpha(p.road==='#ffffff'?1:.45);
  for(var ri=1;ri<route.length;ri++) {
    var a=route[ri-1],b=route[ri],len=Math.hypot(b[0]-a[0],b[1]-a[1]);
    for(var rd=12;rd<len;rd+=23) {
      var rx=a[0]+(b[0]-a[0])*rd/len,ry=a[1]+(b[1]-a[1])*rd/len;
      if(rx>camX&&rx<camX+vw&&ry>camY&&ry<camY+vh)c.fillCircle(rx,ry,2.5);
    }
  }
  c.setAlpha(1);
  ring(c,t[0],t[1],37,col,2);ring(c,t[0],t[1],28,col,1);
  box(c,t[0]-8,t[1]-8,16,16,col);text(c,G.cargo?'DROP':'SHARD',t[0]-21,t[1]-57,12,col);
  G.cars.forEach(function(o,i){if(o.x>camX-50&&o.x<camX+vw+50&&o.y>camY-50&&o.y<camY+vh+50)car(c,o,p,i===G.car);});
  if(G.rival.respawn===0){
    var r=G.rival,rc=p.road==='#ffffff'?'#000000':'#bd9cff';
    car(c,r,p,false);ring(c,r.x,r.y,36,rc,2);
    text(c,r.stun>0?'DISABLED / STEAL':'RIVAL COURIER',r.x-51,r.y-58,12,rc);
  }
  // Pedestrians on sidewalks.
  for(var i=0;i<45;i++) {
    var n=City.nodes[(i*7)%City.nodes.length],px=n.x+29,py=n.y+24;
    if(City.solid(px,py,4))continue;
    if(px>camX&&px<camX+vw&&py>camY&&py<camY+vh){box(c,px-3,py-4,6,9,p.pink);box(c,px-2,py-7,4,4,p.txt);}
  }
  if(G.car<0) {
    ring(c,G.x,G.y,14,p.cyan,1);c.setColor(p.cyan);c.fillCircle(G.x,G.y,7);
    c.setColor(p.txt);c.fillCircle(G.x+Math.cos(G.a)*5,G.y+Math.sin(G.a)*5,4);
  }
  G.drones.forEach(function(d){
    var col=d.stun>0?p.cyan:p.pink;
    line(c,d.x-15,d.y-10,d.x+15,d.y+10,col,2);line(c,d.x+15,d.y-10,d.x-15,d.y+10,col,2);
    ring(c,d.x-15,d.y-10,7,col);ring(c,d.x+15,d.y+10,7,col);
    ring(c,d.x+15,d.y-10,7,col);ring(c,d.x-15,d.y+10,7,col);box(c,d.x-6,d.y-6,12,12,col);
    if(d.stun===0&&dist(G,d)<130){c.setAlpha(.5);line(c,d.x,d.y,G.x,G.y,p.pink,1);c.setAlpha(1);ring(c,G.x,G.y,25,p.pink,2);}
  });
  G.strikes.forEach(function(s){
    var rad=s.boom?43:43+Math.max(0,s.t)*22;
    ring(c,s.x,s.y,43,p.pink,2);ring(c,s.x,s.y,rad,p.pink,2);
    line(c,s.x-10,s.y,s.x+10,s.y,p.pink,2);line(c,s.x,s.y-10,s.x,s.y+10,p.pink,2);
    text(c,s.boom?'IMPACT':'DODGE',s.x-22,s.y-69,12,p.pink);
  });
  if(G.pulse>0)ring(c,G.x,G.y,(.6-G.pulse)*300,p.cyan,3);
  G.particles.forEach(function(pt){box(c,pt.x,pt.y,3,3,p.road==='#ffffff'?'#000000':pt.color);});
  c.restore();
  // Rain moves only on color screens; e-ink keeps its turn-by-turn cadence.
  if(p.road!=='#ffffff') {
    c.setAlpha(.13);var wind=G.time*95;
    for(var rain=0;rain<60;rain++) {
      var rx=(rain*137.7+wind*.3)%gm.w,ry=(rain*193.3+wind)%gm.h;
      line(c,rx,ry,rx-6,ry+17,p.cyan,1);
    }
    c.setAlpha(1);
  }
  // Compass points directly at the current objective, even off screen.
  var tx=(t[0]-camX)*z,ty=(t[1]-camY)*z+gm.top;
  if(tx<28||tx>gm.w-28||ty<114||ty>gm.h-224) {
    var cx=gm.w/2,cy=gm.top+gm.play/2,a=Math.atan2(ty-cy,tx-cx);
    var distance=Math.min((gm.w/2-36)/Math.max(.001,Math.abs(Math.cos(a))),
      (gm.h/2-226)/Math.max(.001,Math.abs(Math.sin(a))));
    var ax=cx+Math.cos(a)*distance,ay=cy+Math.sin(a)*distance;
    c.setColor(col);c.fillPolygon([ax+Math.cos(a)*15,ay+Math.sin(a)*15,ax+Math.cos(a+2.4)*12,ay+Math.sin(a+2.4)*12,ax+Math.cos(a-2.4)*12,ay+Math.sin(a-2.4)*12]);
  }
  minimap(c,env,p,gm);
}
function minimap(c,env,p,gm) {
  var w=110,x=gm.w-w-20,y=82;
  // Label gets its own band under the map (it sat on the panel's bottom
  // edge); the [M] key hint only where there is a keyboard to press it.
  panel(c,p,x-8,y-8,w+16,w+40,.9);
  City.drawMini(c,p,x,y,w);
  var t=target();box(c,x+t[0]/SIZE*w-3,y+t[1]/SIZE*w-3,6,6,G.cargo?p.gold:p.cyan);
  G.drones.forEach(function(d){box(c,x+d.x/SIZE*w-1,y+d.y/SIZE*w-1,3,3,p.pink);});
  ring(c,x+G.x/SIZE*w,y+G.y/SIZE*w,4,p.txt,2);
  ring(c,x+City.garage[0]/SIZE*w,y+City.garage[1]/SIZE*w,3,p.cyan,1);
  if(G.rival.respawn===0){c.setColor(p.road==='#ffffff'?'#000000':'#bd9cff');c.fillCircle(x+G.rival.x/SIZE*w,y+G.rival.y/SIZE*w,3.5);}
  text(c,env.system&&env.system.hardwareKeyboard===false?'MAP':'MAP [M]',x+2,y+w+12,11,p.cyan);
  env.hitZone(x-8,y-8,w+16,w+40,'citymap');
}
function panel(c,p,x,y,w,h,alpha) {
  c.setAlpha(p.road==='#ffffff'?1:alpha||.82);c.setColor(p.panel);c.fillRoundRect(x,y,w,h,12);c.setAlpha(1);
  c.setColor(p.edge);c.setLineWidth(view.k);c.strokeRect(x+1,y+1,w-2,h-2);
}
function button(c,env,p,x,y,w,h,label,id,accent) {
  box(c,x,y,w,h,p.road);c.setColor(accent||p.edge);c.setLineWidth(view.k);c.strokeRect(x,y,w,h);
  text(c,label,x+9,y+(h-14)/2,14,accent||p.txt);env.hitZone(x,y,w,h,id);
}
function chrome(c,env,p,gm) {
  panel(c,p,14,14,278,66,.88);
  text(c,'NEON VICE',26,22,19,p.cyan);
  text(c,'HP',26,54,11,p.txt);box(c,51,56,64,6,p.edge);box(c,51,56,G.hp*.64,6,p.cyan);
  text(c,'TRACE',131,54,11,p.txt);
  for(var i=0;i<5;i++) {
    if(G.heat>i)box(c,178+i*17,54,10,9,p.pink);
    else {c.setColor(p.edge);c.setLineWidth(view.k);c.strokeRect(178+i*17,54,10,9);}
  }
  text(c,'$'+G.cash,193,24,15,p.gold);
  button(c,env,p,gm.w-66,14,52,46,G.phase==='play'?'II':'GO','pause',p.cyan);
  // Touch Back: the game is full-bleed (no header), so without this a
  // keyboard-less phone had no way out but the system gesture.
  button(c,env,p,gm.w-126,14,52,46,'BACK','back_btn',p.cyan);
  var j=jobs[G.job];
  var t=target(),meters=Math.round(Math.hypot(t[0]-G.x,t[1]-G.y));
  panel(c,p,14,90,278,51,.88);
  text(c,(G.job+1)+'/3 '+j.name,25,99,12,p.cyan);
  text(c,(G.cargo?'DELIVER':'COLLECT')+' / '+meters+' m',25,121,12,p.gold);
  if(G.rival.respawn===0&&dist(G,G.rival)<500){
    panel(c,p,14,150,278,31,.88);
    text(c,Ops.canSteal(G)?'COURIER OPEN / TAP STEAL':'RIVAL '+Math.round(dist(G,G.rival))+'m / EMP TO INTERCEPT',25,159,11,p.road==='#ffffff'?p.txt:'#bd9cff');
  }
  if(G.phase==='play')floatingControls(c,env,p,gm);
  var status=G.car>=0?Math.round(G.speed*.48)+' KM/H':'GHOST / ON FOOT';
  var sx=gm.w/2-94;
  panel(c,p,sx,gm.h-68,188,54,.86);text(c,status,sx+18,gm.h-59,17,p.cyan);
  text(c,City.district(G.y,G.x),sx+18,gm.h-33,10,p.txt);
  if(gm.w>850){
    var dx=gm.w/2-147;panel(c,p,dx,18,294,47,.78);
    text(c,City.district(G.y,G.x),dx+18,27,17,p.txt);
    text(c,'2091 / RAIN / '+(G.heat>=2?'SECURITY ALERT':'OFF THE GRID'),dx+18,50,10,G.heat>=2?p.pink:p.cyan);
  }
  if(G.heat>=2&&G.phase==='play'){
    panel(c,p,gm.w-154,235,140,28,.92);text(c,'PURSUIT / '+G.drones.length,gm.w-143,244,12,p.pink);
  }
  if(G.inv>.2||G.flash>0){c.setColor(G.inv>.2?p.pink:p.cyan);c.setLineWidth(3*view.k);c.strokeRect(3,3,gm.w-6,gm.h-6);}
  if(G.msgT>0&&G.phase==='play') {
    var mw=Math.min(484,gm.w-40),mx=(gm.w-mw)/2;
    panel(c,p,mx,gm.h-258,mw,31,.9);text(c,G.msg,mx+10,gm.h-249,12,p.txt);
  }
}
function floatingControls(c,env,p,gm) {
  var pad=gm.pad,lc=liveControl,px=pad.x,py=pad.y;
  c.setColor(p.panel);c.setAlpha(p.road==='#ffffff'?1:.62);c.fillCircle(px,py,pad.r);c.setAlpha(1);
  ring(c,px,py,pad.r,p.cyan,2);ring(c,px,py,54,p.edge,1);
  var arrows=[[-54,0,-1,0],[54,0,1,0],[0,-54,0,-1],[0,54,0,1]];
  c.setColor(p.cyan);
  arrows.forEach(function(a){var x=px+a[0],y=py+a[1],dx=a[2],dy=a[3];
    c.fillPolygon([x+dx*8,y+dy*8,x-dx*5-dy*6,y-dy*5+dx*6,x-dx*5+dy*6,y-dy*5-dx*6]);
  });
  var knobX=px+(lc.stickX||((lc.right?1:0)-(lc.left?1:0))*24);
  var knobY=py+(lc.stickY||((lc.down?1:0)-(lc.up?1:0))*24);
  c.setColor(p.cyan);c.setAlpha(.26);c.fillCircle(knobX,knobY,27);c.setAlpha(1);ring(c,knobX,knobY,27,p.cyan,2);
  gm.buttons.forEach(function(b){
    if(b.r) {
      var accent=b.id==='action'?p.gold:b.id==='emp'?p.pink:p.cyan;
      c.setColor(p.panel);c.setAlpha(p.road==='#ffffff'?1:.78);c.fillCircle(b.cx,b.cy,b.r);c.setAlpha(1);
      ring(c,b.cx,b.cy,b.r,accent,2);ring(c,b.cx,b.cy,b.r-5,p.edge,1);
      if((b.id==='boost'&&lc.boost)||(b.id==='emp'&&G.pulse>.4)){c.setColor(accent);c.setAlpha(.25);c.fillCircle(b.cx,b.cy,b.r-6);c.setAlpha(1);}
      text(c,b.label,b.cx-b.label.length*4,b.cy-7,13,accent);
      if(b.id==='boost') {
        var energy=G.boost/100;
        c.setColor(accent);c.setLineWidth(3*view.k);c.beginPath();
        c.arc(b.cx,b.cy,b.r+5,-Math.PI/2,-Math.PI/2+energy*Math.PI*2,false);c.stroke();
      }
    }
    env.hitZone(b.x,b.y,b.w,b.h,b.id);
  });
}
function overlay(c,env,p,gm) {
  if(G.phase==='play')return;
  if(G.phase==='map'){cityMap(c,env,p,gm);return;}
  if(G.phase==='garage'){garage(c,env,p,gm);return;}
  var h=G.phase==='intro'?382:G.phase==='won'?310:220,y=gm.top+(gm.play-h)/2;
  var x=(gm.w-530)/2,tx=x+23;
  box(c,x,y,530,h,p.panel);line(c,x,y,x+530,y,p.pink,3);line(c,x,y+h,x+530,y+h,p.cyan,2);
  var title=G.phase==='intro'?'OWN THE NIGHT.':G.phase==='pause'?'SIGNAL PAUSED':G.phase==='resume'?'SIGNAL RESTORED':G.phase==='won'?'CITY / LIBERATED':'SIGNAL LOST';
  text(c,'NEON VICE  //  2091',tx,y+17,12,p.cyan);
  if(G.phase==='intro') {
    if(env.state.best)text(c,'BEST $'+env.state.best,tx+333,y+17,12,p.gold);
    text(c,'NEON',tx-3,y+44,63,p.txt);text(c,'VICE',tx+205,y+44,63,p.pink);
    text(c,'THE CITY OWNS EVERYONE. EXCEPT YOU.',tx,y+120,13,p.cyan);
    line(c,tx,y+151,tx+478,y+151,p.edge,1);
    text(c,'01  JACK THE CAR. FOLLOW THE CYAN ROUTE.',tx,y+173,14,p.txt);
    text(c,'02  STEAL THREE SHARDS. DELIVER TO GOLD.',tx,y+203,14,p.txt);
    text(c,'03  OUTRUN THE DRONES. LEAVE NO SIGNAL.',tx,y+233,14,p.txt);
    text(c,'Intercept couriers. Tune at Ghost Garage.',tx,y+272,13,p.gold);
    text(c,ink(env)?'Tap floating arrows / E jack / F EMP':'Floating stick / hold boost / F EMP',tx,y+296,13,p.cyan);
  } else {
    text(c,title,tx,y+42,29,p.txt);
    text(c,'CONTRACTS '+G.done+'/3     CREDITS $'+G.cash,tx,y+93,15,p.gold);
    text(c,G.phase==='pause'?'Keep the engine running.':G.phase==='resume'?'Your ride, credits, and upgrades are waiting.':G.phase==='won'?'Your name is a rumor. Your signal is free.':'The corporations won this round.',tx,y+126,12,p.txt);
    if(G.phase==='won'){
      var rank=G.time<180&&G.hp>50?'S':G.time<300?'A':'B';
      text(c,'RANK '+rank+'  /  '+Math.floor(G.time/60)+':'+String(Math.floor(G.time%60)).padStart(2,'0'),tx,y+163,27,p.cyan);
      text(c,'SPEED BONUS $'+G.bonus+' / EMP HITS '+G.droneKills,tx,y+207,13,p.txt);
    }
  }
  var continuing=G.phase==='pause'||G.phase==='resume';
  button(c,env,p,tx,y+h-58,continuing?310:484,43,continuing?'RESUME  >':'JACK IN  >','start',p.cyan);
  if(continuing)button(c,env,p,tx+322,y+h-58,162,43,'NEW RUN [R]','newrun',p.pink);
}
function garage(c,env,p,gm){
  var w=530,h=408,x=(gm.w-w)/2,y=(gm.h-h)/2;
  panel(c,p,x,y,w,h,1);line(c,x,y,x+w,y,p.cyan,3);
  text(c,'GHOST GARAGE',x+22,y+18,26,p.cyan);text(c,'$'+G.cash,x+370,y+24,20,p.gold);
  text(c,'TUNE YOUR SIGNAL. OWN THE STREETS.',x+22,y+58,12,p.txt);
  Ops.upgrades.forEach(function(u,i){
    var yy=y+90+i*78,lvl=G.mods[u.key],cost=u.cost*(lvl+1);
    text(c,u.name,x+22,yy,16,p.txt);text(c,'LV '+lvl+'/3',x+260,yy+3,11,p.cyan);
    text(c,u.desc,x+22,yy+27,11,p.txt);
    button(c,env,p,x+354,yy-4,154,51,lvl>=3?'MAX': 'BUY $'+cost,'upgrade'+i,lvl>=3?p.edge:p.gold);
    line(c,x+22,yy+62,x+w-22,yy+62,p.edge,1);
  });
  text(c,G.shopMsg,x+22,y+330,11,p.gold);
  button(c,env,p,x+22,y+h-53,w-44,39,'BACK TO THE STREETS  >','start',p.cyan);
}
function cityMap(c,env,p,gm){
  panel(c,p,12,12,gm.w-24,gm.h-24,1);
  text(c,'THE CANAL DISTRICTS',30,28,23,p.cyan);
  text(c,'3 BRIDGES / SIDE STREETS / DEAD ENDS',30,61,11,p.txt);
  button(c,env,p,gm.w-122,24,92,43,'CLOSE','start',p.cyan);
  var size=Math.min(gm.w-72,gm.h-160),scale=size/SIZE,mx=(gm.w-size)/2,my=92;
  c.save();c.clip(mx,my,size,size);c.translate(mx,my);c.scale(scale);
  City.drawMap(c,p,0,0,SIZE,SIZE,view.k*scale);
  var t=target(),path=City.route(G.x,G.y,t[0],t[1],G.car>=0?16:7);
  for(var i=1;i<path.length;i++)line(c,path[i-1][0],path[i-1][1],path[i][0],path[i][1],G.cargo?p.gold:p.cyan,2);
  c.setColor(p.txt);c.fillCircle(G.x,G.y,5/scale);
  var mark=6/scale;c.setColor(p.gold);c.fillPolygon([t[0],t[1]-mark,t[0]+mark,t[1],t[0],t[1]+mark,t[0]-mark,t[1]]);
  var gx=City.garage[0],gy=City.garage[1];line(c,gx-mark,gy,gx+mark,gy,p.cyan,3);line(c,gx,gy-mark,gx,gy+mark,p.cyan,3);
  c.restore();
  text(c,'DOT: YOU   DIAMOND: OBJECTIVE   +: GARAGE',30,gm.h-48,11,p.txt);
}
module.exports={
  init:function(env){G=Ops.restore(env.state.run)||fresh();last=Date.now();lastSave=last;},
  onInput:function(events,env){
    return eachInputEvent(env,events,function(env,ev){
      var key=env.input.key||'',txt=String(env.input.text||key).toLowerCase(),hit=env.input.hit;
      var k={w:'up',a:'left',s:'down',d:'right',ArrowUp:'up',ArrowDown:'down',ArrowLeft:'left',ArrowRight:'right'}[key]||{w:'up',a:'left',s:'down',d:'right'}[txt];
      if(key==='Escape'||key==='Back') {
        if(G.phase==='garage'||G.phase==='map'){resume(env);return claimed();}
        if(G.phase==='play'){G.phase='pause';held={};return claimed();}
        return false;
      }
      if(ev&&ev.kind&&ev.kind!=='tap'&&ev.kind!=='hold'&&ev.kind!=='key')return false;
      if(hit==='back_btn'){
        // Leave the game: park a live run as paused and save it first.
        if(G.phase==='play'||G.phase==='garage'||G.phase==='map')G.phase='pause';
        held={};var snap=Ops.snapshot(G);if(snap)env.state.run=snap;
        env.back();return claimed();
      }
      if((hit==='start')||key==='Enter') {
        if(['pause','resume','garage','map'].indexOf(G.phase)>=0)resume(env);else if(G.phase!=='play')start(env);
        return true;
      }
      if((hit==='newrun'||txt==='r')&&['pause','resume','lost','won'].indexOf(G.phase)>=0){start(env);return true;}
      if(G.phase==='garage'&&hit&&hit.indexOf('upgrade')===0){Ops.purchase(G,Number(hit.slice(7)));env.state.run=Ops.snapshot(G);return true;}
      if(G.phase==='garage'&&/^[123]$/.test(txt)){Ops.purchase(G,Number(txt)-1);env.state.run=Ops.snapshot(G);return true;}
      if((hit==='citymap'||txt==='m')&&(G.phase==='play'||G.phase==='map')){if(G.phase==='map')resume(env);else{G.phase='map';held={};}return true;}
      if(hit==='pause'||txt==='p') {if(G.phase==='play')G.phase='pause';else if(['pause','resume','garage','map'].indexOf(G.phase)>=0)resume(env);else start(env);held={};return true;}
      if(G.phase!=='play')return false;
      if(txt==='e'||hit==='action'){action();return true;}
      if(txt==='f'||hit==='emp'){emp();return true;}
      k=k||({up:'up',down:'down',left:'left',right:'right',boost:'boost'}[hit]);
      if(txt===' '||key==='Space')k='boost';
      if(k){held[k]=Date.now()+220;if(ink(env)){var control={};control[k]=true;step(.19,control);}return true;}
      return false;
    });
  },
  render:function(c,env){
    view=geom(env);var p=palette(env),now=Date.now();
    liveControl=controls(env,view);
    if(!ink(env)&&G.phase==='play')step(Math.min(.05,Math.max(0,(now-last)/1000)),liveControl);
    view.zoom=.8-Math.min(.1,G.speed/360*.1);
    last=now;
    if(c.setPaper)c.setPaper(false);
    c.clear(p.bg);c.save();c.scale(view.k);
    city(c,env,p,view);chrome(c,env,p,view);overlay(c,env,p,view);c.restore();
    if(G.phase==='won'){env.state.best=Math.max(env.state.best||0,G.cash);env.state.bestTime=Math.min(env.state.bestTime||Infinity,G.time);}
    if(G.phase==='won'||G.phase==='lost')env.state.run=null;
    else if(now-lastSave>4000||G.phase==='pause'||G.phase==='garage'){
      var save=Ops.snapshot(G);if(save)env.state.run=save;lastSave=now;
    }
    if(G.phase!=='play')env.cancelTimers();
  },
  destroy:function(env){var save=Ops.snapshot(G);if(save)env.state.run=save;env.cancelTimers();held={};G=null;}
};
