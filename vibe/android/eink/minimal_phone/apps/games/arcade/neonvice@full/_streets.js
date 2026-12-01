// The city is a connected street graph, not a repeated tile grid.
var SIZE=1920,raw=[],nodes=[],edges=[],nodeKeys={},faces=[],buildings=[];
function street(points,width,name){for(var i=1;i<points.length;i++)raw.push({a:points[i-1],b:points[i],w:width,name:name||''});}
street([[110,130],[430,130],[800,170],[940,300],[930,610],[900,950],[940,1300],[840,1720],[430,1790],[120,1750],[100,1320],[130,900],[90,500],[110,130]],70,'OUTER CIRCUIT');
street([[430,130],[410,350],[460,580],[430,820],[480,1100],[430,1470],[430,1790]],78,'GHOST AVENUE');
street([[90,500],[270,480],[460,580],[710,510],[930,610]],54,'MARKET ROW');
street([[130,900],[280,870],[430,820],[680,850],[900,950]],66,'NEON DRIVE');
street([[100,1320],[280,1260],[480,1100],[700,1220],[940,1300]],60,'FOUNDRY CUT');
street([[120,1750],[210,1530],[430,1470],[650,1570],[840,1720]],52,'FREIGHT WAY');
street([[110,130],[200,290],[410,350],[640,280],[800,170]],42,'KABUKI LANE');
street([[200,290],[270,480]],34,'');
street([[640,280],[710,510],[680,850]],44,'SHINTO STREET');
street([[90,500],[210,650],[280,870]],38,'BACK ALLEY');
street([[460,580],[580,670],[680,850]],38,'ARCADE WALK');
street([[110,130],[460,580],[480,1100],[840,1720]],88,'VOLT EXPRESS');
street([[1260,180],[1540,110],[1790,250],[1820,610],[1780,1030],[1820,1430],[1690,1780],[1350,1800],[1240,1500],[1280,1380],[1240,980],[1260,610],[1260,180]],76,'CHROME QUAY');
street([[1540,110],[1490,430],[1600,880],[1510,1210],[1540,1640],[1690,1780]],84,'SKYLINE BOULEVARD');
street([[1260,180],[1490,430],[1820,610]],60,'CORPORATE RISE');
street([[1260,610],[1430,640],[1600,880],[1780,1030]],56,'GLASS WALK');
street([[1240,980],[1450,1040],[1510,1210],[1820,1430]],64,'SYNTEK DRIVE');
street([[1280,1380],[1410,1460],[1540,1640],[1820,1430]],48,'DOCKLANDS');
street([[1240,1500],[1350,1800]],42,'');
street([[1510,1210],[1710,1170],[1780,1030]],46,'MEMORY LOOP');
// Exactly three crossings over the canal; the river is otherwise impassable.
street([[930,610],[1260,610]],76,'NORTH BRIDGE');
street([[900,950],[1240,980]],70,'GHOST BRIDGE');
street([[940,1300],[1280,1380]],80,'SOUTH BRIDGE');
street([[580,670],[600,740]],34,'ARCADE END');
street([[280,1260],[190,1160]],38,'SCRAP YARD');
street([[710,510],[820,440]],34,'DEAD SIGNAL');
street([[1430,640],[1380,780]],36,'SERVICE ROAD');
street([[1710,1170],[1720,1320]],38,'LOADING BAY');
var water=[1050,0,1150,0,1180,380,1120,800,1180,1180,1100,1520,1130,1920,1030,1920,1000,1520,1080,1180,1020,800,1080,380];
function cross(ax,ay,bx,by){return ax*by-ay*bx;}
function projection(x,y,a,b){var dx=b[0]-a[0],dy=b[1]-a[1],ll=dx*dx+dy*dy,t=ll?Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/ll)):0;var X=a[0]+dx*t,Y=a[1]+dy*t;return {x:X,y:Y,t:t,d:Math.hypot(x-X,y-Y)};}
function inside(x,y,pts){var yes=false;for(var i=0,j=pts.length-2;i<pts.length;j=i,i+=2){var ax=pts[i],ay=pts[i+1],bx=pts[j],by=pts[j+1];if((ay>y)!==(by>y)&&x<(bx-ax)*(y-ay)/(by-ay)+ax)yes=!yes;}return yes;}
function polyHit(x,y,r,pts){if(inside(x,y,pts))return true;for(var i=0;i<pts.length;i+=2){var n=(i+2)%pts.length;if(projection(x,y,[pts[i],pts[i+1]],[pts[n],pts[n+1]]).d<r)return true;}return false;}
function node(x,y){x=Math.round(x*1000)/1000;y=Math.round(y*1000)/1000;var key=x+':'+y;if(nodeKeys[key]!=null)return nodeKeys[key];var id=nodes.length;nodeKeys[key]=id;nodes.push({x:x,y:y,links:[]});return id;}
// Split every geometric crossing into a real junction used by traffic and GPS.
var cuts=raw.map(function(){return [0,1];});
for(var i=0;i<raw.length;i++)for(var j=i+1;j<raw.length;j++){
 var a=raw[i],b=raw[j],dx=a.b[0]-a.a[0],dy=a.b[1]-a.a[1],ex=b.b[0]-b.a[0],ey=b.b[1]-b.a[1],den=cross(dx,dy,ex,ey);
 if(Math.abs(den)<.0001)continue;
 var qx=b.a[0]-a.a[0],qy=b.a[1]-a.a[1],t=cross(qx,qy,ex,ey)/den,u=cross(qx,qy,dx,dy)/den;
 if(t>=-.000001&&t<=1.000001&&u>=-.000001&&u<=1.000001){cuts[i].push(Math.max(0,Math.min(1,t)));cuts[j].push(Math.max(0,Math.min(1,u)));}
}
var edgeKeys={};
raw.forEach(function(s,i){var ts=cuts[i].sort(function(a,b){return a-b;});for(var j=1;j<ts.length;j++){
 if(ts[j]-ts[j-1]<.00001)continue;
 var a=node(s.a[0]+(s.b[0]-s.a[0])*ts[j-1],s.a[1]+(s.b[1]-s.a[1])*ts[j-1]);
 var b=node(s.a[0]+(s.b[0]-s.a[0])*ts[j],s.a[1]+(s.b[1]-s.a[1])*ts[j]);
 var key=Math.min(a,b)+':'+Math.max(a,b);if(edgeKeys[key]!=null){edges[edgeKeys[key]].w=Math.max(edges[edgeKeys[key]].w,s.w);continue;}
 var A=nodes[a],B=nodes[b],e={a:a,b:b,w:s.w,name:s.name,len:Math.hypot(A.x-B.x,A.y-B.y)};
 edgeKeys[key]=edges.length;A.links.push(edges.length);B.links.push(edges.length);edges.push(e);
}});
function other(e,n){return e.a===n?e.b:e.a;}
// Trace the bounded faces of the graph to get genuinely unequal city blocks.
var ordered=nodes.map(function(n,i){return n.links.map(function(e){var k=other(edges[e],i);return {node:k,angle:Math.atan2(nodes[k].y-n.y,nodes[k].x-n.x)};}).sort(function(a,b){return a.angle-b.angle;});});
var walked={};
edges.forEach(function(e){[[e.a,e.b],[e.b,e.a]].forEach(function(pair){var a=pair[0],b=pair[1],start=a+':'+b;if(walked[start])return;var pts=[];
 for(var guard=0;guard<edges.length*2;guard++){
  var key=a+':'+b;if(walked[key])break;walked[key]=true;pts.push(nodes[a].x,nodes[a].y);
  var ns=ordered[b],index=0;while(index<ns.length&&ns[index].node!==a)index++;
  var next=ns[(index+ns.length-1)%ns.length].node;a=b;b=next;if(a+':'+b===start)break;
 }
 var area=0;for(var i=0;i<pts.length;i+=2){var j=(i+2)%pts.length;area+=pts[i]*pts[j+1]-pts[j]*pts[i+1];}
 if(area>3000)faces.push({points:pts,area:area/2});
});});
function nearest(x,y){var best=null,best2=Infinity;for(var i=0;i<edges.length;i++){
 var e=edges[i],A=nodes[e.a],B=nodes[e.b];
 var dx=x-Math.max(Math.min(A.x,B.x),Math.min(Math.max(A.x,B.x),x));
 var dy=y-Math.max(Math.min(A.y,B.y),Math.min(Math.max(A.y,B.y),y));
 if(dx*dx+dy*dy>=best2)continue;
 var p=projection(x,y,[A.x,A.y],[B.x,B.y]);if(p.d*p.d<best2){p.edge=i;best=p;best2=p.d*p.d;}
}return best;}
function roadClear(x,y,r){for(var i=0;i<edges.length;i++){var e=edges[i],A=nodes[e.a],B=nodes[e.b];if(projection(x,y,[A.x,A.y],[B.x,B.y]).d<=e.w/2-r)return true;}return false;}
function hitBuilding(x,y,r,b){return b.kind==='circle'?Math.hypot(x-b.x,y-b.y)<b.r+r:polyHit(x,y,r,b.points);}
var buckets={};
function addBuilding(b){b.id=buildings.length;buildings.push(b);for(var y=Math.floor(b.minY/160);y<=Math.floor(b.maxY/160);y++)for(var x=Math.floor(b.minX/160);x<=Math.floor(b.maxX/160);x++){var key=x+':'+y;(buckets[key]||(buckets[key]=[])).push(b);}}
var seed=92641;function random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
// Pack frontage buildings into the irregular faces. Rotations follow the
// nearest street rather than a world-aligned tile. Every footprint is checked
// against the road corridor, river, and existing buildings before placement.
faces.forEach(function(face,fi){
 var pts=face.points,minX=1920,minY=1920,maxX=0,maxY=0;
 for(var i=0;i<pts.length;i+=2){minX=Math.min(minX,pts[i]);maxX=Math.max(maxX,pts[i]);minY=Math.min(minY,pts[i+1]);maxY=Math.max(maxY,pts[i+1]);}
 for(var attempt=0;attempt<420;attempt++){
  var x=minX+random()*(maxX-minX),y=minY+random()*(maxY-minY);if(!inside(x,y,pts)||inside(x,y,water))continue;
  var near=nearest(x,y),edge=edges[near.edge],A=nodes[edge.a],B=nodes[edge.b];
  var angle=Math.atan2(B.y-A.y,B.x-A.x),east=x>1160,south=y>1100;
  var w=east?44+random()*76:south?75+random()*120:27+random()*45;
  var h=east?40+random()*95:south?38+random()*48:24+random()*48;
  var kind=east&&random()<.32?'circle':'poly',r=Math.min(w,h)/2;
  var local=random()<.2?[[-w/2,-h/2],[0,-h/2],[0,0],[w/2,0],[w/2,h/2],[-w/2,h/2]]:[[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]];
  if(east&&kind==='poly'&&random()<.35){local=[];for(var n=0;n<6;n++){var an=n*Math.PI/3;local.push([Math.cos(an)*w/2,Math.sin(an)*h/2]);}}
  var points=[],samples=[],co=Math.cos(angle),si=Math.sin(angle);
  if(kind==='circle'){for(var n=0;n<12;n++){var an=n*Math.PI/6;samples.push([x+Math.cos(an)*r,y+Math.sin(an)*r]);}}
  else{local.forEach(function(p){points.push(x+p[0]*co-p[1]*si,y+p[0]*si+p[1]*co);});for(var n=0;n<points.length;n+=2){var nn=(n+2)%points.length;for(var t=0;t<1;t+=.25)samples.push([points[n]+(points[nn]-points[n])*t,points[n+1]+(points[nn+1]-points[n+1])*t]);}}
  var okay=true,bminX=x-r,bmaxX=x+r,bminY=y-r,bmaxY=y+r;
  for(var n=0;n<samples.length;n++){
   var p=samples[n];if(!inside(p[0],p[1],pts)||polyHit(p[0],p[1],12,water)){okay=false;break;}
   bminX=Math.min(bminX,p[0]);bmaxX=Math.max(bmaxX,p[0]);bminY=Math.min(bminY,p[1]);bmaxY=Math.max(bmaxY,p[1]);
   var q=nearest(p[0],p[1]);if(q.d<edges[q.edge].w/2+11){okay=false;break;}
  }
  if(!okay)continue;
  for(var n=0;n<buildings.length;n++){var b=buildings[n];if(bminX<b.maxX+8&&bmaxX>b.minX-8&&bminY<b.maxY+8&&bmaxY>b.minY-8){okay=false;break;}}
  if(okay)addBuilding({kind:kind,points:points,x:x,y:y,r:r,angle:angle,w:w,h:h,minX:bminX,maxX:bmaxX,minY:bminY,maxY:bmaxY,style:east?'tower':south?'warehouse':'market',face:fi});
 }
});
exports.nodes=nodes;exports.edges=edges;exports.faces=faces;exports.buildings=buildings;exports.water=water;
exports.nearest=nearest;exports.inside=inside;exports.projection=projection;
exports.solid=function(x,y,r){
 if(x<r||y<r||x>SIZE-r||y>SIZE-r)return true;
 if(polyHit(x,y,r,water)&&!roadClear(x,y,r))return true;
 var checked={};for(var yy=Math.floor((y-r)/160);yy<=Math.floor((y+r)/160);yy++)for(var xx=Math.floor((x-r)/160);xx<=Math.floor((x+r)/160);xx++){
  var bs=buckets[xx+':'+yy]||[];for(var i=0;i<bs.length;i++){var b=bs[i];if(checked[b.id])continue;checked[b.id]=true;if(hitBuilding(x,y,r,b))return true;}
 }return false;
};
exports.spawn=[430,820];exports.garage=[680,850];
exports.pickups=[[200,290],[710,510],[210,650],[190,1160],[650,1570],[1430,640],[1710,1170],[1540,1640],[800,170]];
exports.jobs=[{from:[200,290],to:[1600,880]},{from:[1790,250],to:[210,1530]},{from:[1540,1640],to:[120,1750]}];
var trafficEdges=edges.map(function(e,i){return i;}).filter(function(i){return edges[i].len>140&&edges[i].w>=42;});
function gcd(a,b){while(b){var t=a%b;a=b;b=t;}return a;}
var stride=17;while(gcd(stride,trafficEdges.length)!==1)stride+=2;
exports.car=function(i){var ei=trafficEdges[(i*stride+3)%trafficEdges.length],e=edges[ei],dir=i%2===0;var a=dir?e.a:e.b,b=dir?e.b:e.a,t=.18+(i%5)*.14;return {from:a,to:b,edge:ei,t:t,turns:i,x:0,y:0,a:0};};
exports.advance=function(car,distance){
 if(car.edge==null){var p=nearest(car.x,car.y),e=edges[p.edge];car.edge=p.edge;car.from=e.a;car.to=e.b;car.t=p.t;car.turns=0;}
 var remaining=distance;
 for(var guard=0;guard<20;guard++){
  var e=edges[car.edge],left=(1-car.t)*e.len;
  if(remaining<left){car.t+=remaining/e.len;break;}
  remaining-=left;var at=car.to,options=nodes[at].links.filter(function(i){return i!==car.edge;});if(!options.length)options=[car.edge];
  car.turns=(car.turns||0)+1;var next=options[(car.turns*7+at)%options.length];
  car.edge=next;car.from=at;car.to=other(edges[next],at);car.t=0;if(remaining===0)break;
 }
 var A=nodes[car.from],B=nodes[car.to],dx=B.x-A.x,dy=B.y-A.y,l=Math.hypot(dx,dy),lane=9;
 car.x=A.x+dx*car.t-dy/l*lane;car.y=A.y+dy*car.t+dx/l*lane;car.a=Math.atan2(dy,dx);
};
function clearLine(x,y,X,Y,r){var n=Math.max(1,Math.ceil(Math.hypot(X-x,Y-y)/9));for(var i=0;i<=n;i++)if(exports.solid(x+(X-x)*i/n,y+(Y-y)*i/n,r))return false;return true;}
var routeCache={};
exports.route=function(x,y,tx,ty,r){
 var key=Math.round(x/18)+':'+Math.round(y/18)+':'+tx+':'+ty+':'+r;
 if(routeCache.key===key&&routeCache.path.length>1&&clearLine(x,y,routeCache.path[1][0],routeCache.path[1][1],r)){
  var cached=routeCache.path.map(function(p){return p.slice();});cached[0]=[x,y];return cached;
 }
 var candidates=edges.map(function(e,i){var a=nodes[e.a],b=nodes[e.b],p=projection(x,y,[a.x,a.y],[b.x,b.y]);p.edge=i;return p;}).sort(function(a,b){return a.d-b.d;});
 var start=null;for(var i=0;i<Math.min(18,candidates.length);i++){var p=candidates[i];if(clearLine(x,y,p.x,p.y,r)){start=p;break;}}
 var prefix=[[x,y]];
 if(!start){
  // Escape a courtyard before joining the street graph when no road is
  // directly visible. This search is local and only runs off the road.
  var queue=[{x:x,y:y,parent:-1}],seen={};seen[x+':'+y]=true;
  for(var qi=0;qi<queue.length&&qi<3500;qi++){
   var n=queue[qi],p=nearest(n.x,n.y);
   if(p.d<Math.max(2,edges[p.edge].w/2-r)&&clearLine(n.x,n.y,p.x,p.y,r)){
    start=p;var trail=[];for(var at=qi;at>=0;at=queue[at].parent)trail.push([queue[at].x,queue[at].y]);trail.reverse();prefix=[];
    trail.forEach(function(p){if(prefix.length>=2){var a=prefix[prefix.length-2],b=prefix[prefix.length-1];if((b[0]-a[0])*(p[1]-b[1])===(b[1]-a[1])*(p[0]-b[0]))prefix.pop();}prefix.push(p);});break;
   }
   [[12,0],[-12,0],[0,12],[0,-12]].forEach(function(d){var X=Math.max(r,Math.min(SIZE-r,n.x+d[0])),Y=Math.max(r,Math.min(SIZE-r,n.y+d[1])),key=X+':'+Y;
    if(seen[key]||Math.abs(X-x)>360||Math.abs(Y-y)>360)return;seen[key]=true;
    if(!exports.solid(X,Y,r)&&clearLine(n.x,n.y,X,Y,r))queue.push({x:X,y:Y,parent:qi});
   });
  }
 }
 if(!start)start=candidates[0];var end=nearest(tx,ty),se=edges[start.edge],ee=edges[end.edge];
 var ds=nodes.map(function(){return Infinity;}),prev=nodes.map(function(){return -1;}),done={};
 ds[se.a]=start.t*se.len;ds[se.b]=(1-start.t)*se.len;
 for(var iter=0;iter<nodes.length;iter++){
  var best=-1;for(var n=0;n<nodes.length;n++)if(!done[n]&&(best<0||ds[n]<ds[best]))best=n;
  if(best<0||!isFinite(ds[best]))break;done[best]=true;
  nodes[best].links.forEach(function(ei){var e=edges[ei],to=other(e,best),nd=ds[best]+e.len;if(nd<ds[to]){ds[to]=nd;prev[to]=best;}});
 }
 var finish=ds[ee.a]+end.t*ee.len<ds[ee.b]+(1-end.t)*ee.len?ee.a:ee.b,chain=[];
 for(var at=finish;at>=0;at=prev[at])chain.push([nodes[at].x,nodes[at].y]);chain.reverse();
 var path=prefix.concat([[start.x,start.y]],chain,[[end.x,end.y],[tx,ty]]);
 if(start.edge===end.edge)path=prefix.concat([[start.x,start.y],[end.x,end.y],[tx,ty]]);
 routeCache={key:key,path:path};return path;
};
exports.migrate=function(g){
 if(g.mapVersion===2)return g;
 var p=nearest(g.x,g.y);g.x=p.x;g.y=p.y;g.mapVersion=2;
 g.cars.forEach(function(c,i){var fresh=exports.car(i);Object.keys(fresh).forEach(function(k){c[k]=fresh[k];});exports.advance(c,0);});
 if(g.car>=0){var c=g.cars[g.car];c.x=g.x;c.y=g.y;c.a=g.a;c.traffic=false;}
 g.caches.forEach(function(c,i){var p=exports.pickups[i%exports.pickups.length];c.x=p[0];c.y=p[1];});
 if(g.rival){var c=exports.car(45);Object.keys(c).forEach(function(k){g.rival[k]=c[k];});exports.advance(g.rival,0);}
 g.strikes=[];g.particles=[];g.skids=[];g.speed=0;return g;
};
