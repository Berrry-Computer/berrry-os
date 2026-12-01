// Render the same street graph and footprints used by traffic and collision.
var Map=require("./_streets.js");
exports.nodes=Map.nodes;exports.edges=Map.edges;exports.faces=Map.faces;exports.buildings=Map.buildings;
exports.solid=Map.solid;exports.route=Map.route;exports.nearest=Map.nearest;
exports.spawn=Map.spawn;exports.garage=Map.garage;exports.pickups=Map.pickups;exports.jobs=Map.jobs;
exports.car=Map.car;exports.advance=Map.advance;exports.migrate=Map.migrate;
exports.district=function(y,x){return x>1160?"GLASS QUARTER":y>1100?"THE FOUNDRY":"KABUKI MARKET";};
function polygon(c,pts,color){c.setColor(color);c.fillPolygon(pts);}
function corridor(c,a,b,w,color){
 var dx=b.x-a.x,dy=b.y-a.y,l=Math.hypot(dx,dy),nx=-dy/l*w/2,ny=dx/l*w/2;
 polygon(c,[a.x+nx,a.y+ny,b.x+nx,b.y+ny,b.x-nx,b.y-ny,a.x-nx,a.y-ny],color);
 c.setColor(color);c.fillCircle(a.x,a.y,w/2);c.fillCircle(b.x,b.y,w/2);
}
exports.drawMap=function(c,p,camX,camY,vw,vh,k){
 var ink=p.road==="#ffffff",land=ink?"#ffffff":"#101d26";
 function line(x,y,X,Y,color,width){c.setColor(color);c.setLineWidth((width||1)*k);c.drawLine(x,y,X,Y);}
 function text(s,x,y,size,color){c.setColor(color);c.setFont(size*k,"mono");c.fillText(s,x,y);}
 c.setColor(land);c.fillRect(camX,camY,vw,vh);
 Map.faces.forEach(function(face,i){
  polygon(c,face.points,ink?(i%3===0?"#eeeeee":"#ffffff"):["#172833","#192636","#1b2930","#182b2d"][i%4]);
 });
 polygon(c,Map.water,ink?"#dddddd":"#072b3a");
 // Canal wakes and embankments make the three crossings easy to recognize.
 for(var y=35;y<1920;y+=27){var n=Map.nearest(1100,y);if(Map.inside(1100,y,Map.water))line(1088,y,1115,y-5,ink?"#bbbbbb":"#15576a",1);}
 for(var i=0;i<Map.water.length;i+=2){var j=(i+2)%Map.water.length;line(Map.water[i],Map.water[i+1],Map.water[j],Map.water[j+1],p.edge,3);}
 Map.buildings.forEach(function(b){
  if(b.maxX<camX-20||b.minX>camX+vw+20||b.maxY<camY-20||b.minY>camY+vh+20)return;
  var zone=b.x>1160?1:b.y>1100?2:0,neon=ink?"#000000":[p.pink,p.cyan,p.gold][zone];
  var roof=ink?"#ffffff":["#291d31","#152e3e","#30272a"][zone];
  if(b.kind==="circle"){
   if(!ink){c.setColor("#050b15");c.fillCircle(b.x+6,b.y+9,b.r);}
   c.setColor(roof);c.fillCircle(b.x,b.y,b.r);c.setColor(neon);c.setLineWidth(2*k);c.drawCircle(b.x,b.y,b.r);
   c.setColor(p.edge);c.drawCircle(b.x,b.y,Math.max(3,b.r-7));
   for(var a=0;a<8;a++){var an=a*Math.PI/4;c.setColor(neon);c.fillCircle(b.x+Math.cos(an)*(b.r-13),b.y+Math.sin(an)*(b.r-13),2);}
   if(b.r>32){line(b.x-10,b.y-12,b.x-10,b.y+12,neon,3);line(b.x+10,b.y-12,b.x+10,b.y+12,neon,3);line(b.x-10,b.y,b.x+10,b.y,neon,3);}
  }else{
   if(!ink){var shadow=b.points.map(function(v,i){return v+(i%2?8:6);});polygon(c,shadow,"#050b15");}
   polygon(c,b.points,roof);
   for(var i=0;i<b.points.length;i+=2){
    var j=(i+2)%b.points.length,ax=b.points[i],ay=b.points[i+1],bx=b.points[j],by=b.points[j+1];
    line(ax,ay,bx,by,neon,2);
    var len=Math.hypot(bx-ax,by-ay);
    for(var s=9;s<len-5;s+=17){var t=s/len,x=ax+(bx-ax)*t,y=ay+(by-ay)*t;
     x+=(b.x-x)*.16;y+=(b.y-y)*.16;c.setColor(b.style==="warehouse"?p.edge:neon);c.fillRect(x-2,y-2,4,4);
    }
   }
   if(b.style==="warehouse"){
    var co=Math.cos(b.angle),si=Math.sin(b.angle);
    for(var s=-b.w/2+12;s<b.w/2-8;s+=16)line(b.x+co*s-si*(-b.h/2+7),b.y+si*s+co*(-b.h/2+7),b.x+co*s-si*(b.h/2-7),b.y+si*s+co*(b.h/2-7),p.edge,2);
   }else if(b.w>62&&b.h>55){
    c.setColor(p.edge);c.fillCircle(b.x,b.y,9);c.setColor(neon);c.drawCircle(b.x,b.y,6);
   }
   if(b.w>96&&b.h>50)text(b.style==="warehouse"?"FREIGHT / 07":zone===1?"KAIRO":"AFTERLIFE",b.x-31,b.y+15,10,neon);
  }
 });
 // Paved shoulders, asphalt, then lane marks. Junctions are truly connected.
 Map.edges.forEach(function(e){corridor(c,Map.nodes[e.a],Map.nodes[e.b],e.w+14,p.side);});
 Map.edges.forEach(function(e){corridor(c,Map.nodes[e.a],Map.nodes[e.b],e.w,p.road);});
 Map.edges.forEach(function(e){
  var A=Map.nodes[e.a],B=Map.nodes[e.b],dx=(B.x-A.x)/e.len,dy=(B.y-A.y)/e.len;
  if(Math.max(A.x,B.x)<camX-80||Math.min(A.x,B.x)>camX+vw+80||Math.max(A.y,B.y)<camY-80||Math.min(A.y,B.y)>camY+vh+80)return;
  if(e.w>=50)for(var s=38;s<e.len-28;s+=33)line(A.x+dx*s,A.y+dy*s,A.x+dx*Math.min(e.len-26,s+13),A.y+dy*Math.min(e.len-26,s+13),p.edge,2);
  if(e.name.indexOf("BRIDGE")>=0){
   var nx=-dy*(e.w/2-3),ny=dx*(e.w/2-3);
   line(A.x+nx,A.y+ny,B.x+nx,B.y+ny,p.gold,3);line(A.x-nx,A.y-ny,B.x-nx,B.y-ny,p.gold,3);
   for(var s=18;s<e.len;s+=29){line(A.x+dx*s+nx,A.y+dy*s+ny,A.x+dx*s+nx-dx*8,A.y+dy*s+ny-dy*8,p.gold,4);}
  }
 });
 Map.nodes.forEach(function(n){
  if(n.links.length===1){c.setColor(p.edge);c.setLineWidth(k*2);c.drawCircle(n.x,n.y,12);}
  if(n.links.length<3)return;
  n.links.slice(0,3).forEach(function(ei){var e=Map.edges[ei],o=Map.nodes[e.a===Map.nodes.indexOf(n)?e.b:e.a],len=Math.hypot(o.x-n.x,o.y-n.y);if(len<90)return;
   var dx=(o.x-n.x)/len,dy=(o.y-n.y)/len;
   for(var s=-e.w*.35;s<e.w*.35;s+=11){var x=n.x+dx*31-dy*s,y=n.y+dy*31+dx*s;line(x,y,x+dx*7,y+dy*7,p.txt,3);}
  });
 });
 var labeled={};
 Map.edges.forEach(function(e){
  if(!e.name||e.len<240||labeled[e.name]||e.w<60)return;
  var A=Map.nodes[e.a],B=Map.nodes[e.b],x=(A.x+B.x)/2,y=(A.y+B.y)/2;
  if(x<camX||x>camX+vw||y<camY||y>camY+vh)return;labeled[e.name]=true;
  c.setFont(10*k,"mono");c.setColor(p.txt);var a=Math.atan2(B.y-A.y,B.x-A.x);if(a>Math.PI/2||a< -Math.PI/2)a+=Math.PI;
  c.fillTextRotated(e.name,x-e.name.length*2,y-12,a);
 });
};
exports.drawMini=function(c,p,x,y,w){
 var f=w/1920,ink=p.road==="#ffffff";
 function pts(a){return a.map(function(v,i){return (i%2?y:x)+v*f;});}
 polygon(c,pts(Map.water),ink?"#dddddd":"#15576a");
 Map.edges.forEach(function(e){var a=Map.nodes[e.a],b=Map.nodes[e.b];corridor(c,{x:x+a.x*f,y:y+a.y*f},{x:x+b.x*f,y:y+b.y*f},Math.max(1,e.w*f),p.edge);});
};
