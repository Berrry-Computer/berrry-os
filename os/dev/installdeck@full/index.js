// Design presentation. The first slide's QR opens the existing guide.
var QR = require('../../apps/system/shareberry@full/_guide.js').rows
var targets = require('./_targets.js')
var slides = [
  ['SHARE BERRRY', 'One QR for every device', 'The QR opens an HTML page in the browser. It suggests setup for the device that scanned it.'],
  ['INSTALL PAGE DESIGN', 'Two ways to get started', 'Lead with setup for this device. Offer an agent for a different device, a custom build or a specific set of apps.'],
  ['UX FLOW', 'Start with this device', 'The browser suggests a platform. If it guesses wrong, change it. A custom install starts with a conversation.'],
  ['ARCHITECTURE', 'One guide per platform', 'Each target lists requirements, tested versions and either verified downloads or build steps.'],
  ['AGENT FLOW', 'Plan a custom install', 'Copy a prompt into your agent. It asks what you want, checks the target and proposes a plan before changing anything.']
].concat(targets.map(function(t){return ['PLATFORM GUIDE',t[0],t[1],t[2]]}))
function slide(ctx,i,x,y,w,h) {
  var s=slides[i], u=Math.min(w/600,h/635), cx=x+w/2
  y+=Math.round((h-620*u)/2)
  function text(t,dy,sz,bold,white,dx) {
    ctx.setColor(white?'#ffffff':'#000000')
    ctx.setFont(Math.max(14,Math.round(sz*u)),bold?'bold':'normal')
    ctx.fillText(t,Math.round(cx+(dx==null?-ctx.measureText(t).width/2:dx*u)),Math.round(y+dy*u))
  }
  function box(dx,dy,b,a,solid) {
    ctx.setColor('#000000')
    ctx.setLineWidth(Math.max(2,Math.round(2*u)))
    if(solid) ctx.fillRect(cx+dx*u,y+dy*u,b*u,a*u)
    else ctx.strokeRect(cx+dx*u,y+dy*u,b*u,a*u)
    ctx.setLineWidth(1)
  }
  // Diagram coordinates are relative to the slide centre, in design units.
  function node(dx,t,b,label,solid) {
    box(dx-b/2,t,b,62,solid)
    var size=21
    ctx.setFont(Math.round(size*u),'bold')
    while(size>15 && ctx.measureText(label).width>(b-16)*u) ctx.setFont(Math.round(--size*u),'bold')
    text(label,t+29-size/2,size,true,solid,dx-ctx.measureText(label).width/(2*u))
  }
  function down(dx,t,end) {
    box(dx-1,t,2,end-t-5,true)
    for(var k=0;k<8;k++) box(dx-8+k,end-9+k,16-2*k,2,true)
  }
  function split(a,b,c,d) {
    node(0,218,400,a,true)
    box(-134,301,268,2,true)
    box(-1,280,2,22,true)
    ;[-134,134].forEach(function(dx){down(dx,302,330)})
    node(-134,330,250,b,false)
    node(134,330,250,c,false)
    ;[-134,134].forEach(function(dx){box(dx-1,392,2,28,true)})
    box(-134,418,268,2,true)
    down(0,420,450)
    node(0,450,420,d,true)
  }
  text(s[0],12,17,true)
  text(s[1],48,36,true)
  ctx.setFont(Math.round(22*u))
  wrapText(ctx,s[2],520*u).forEach(function(t,j){text(t,112+j*30,22)})
  if(i===0) {
    var m=Math.floor(375*u/(QR.length+8)), left=Math.round(cx-QR.length*m/2), top=Math.round(y+390*u-QR.length*m/2)
    ctx.setColor('#ffffff')
    ctx.fillRect(left-4*m,top-4*m,m*(QR.length+8),m*(QR.length+8))
    ctx.setColor('#000000')
    QR.forEach(function(row,r){for(var c=0;c<row.length;c++) if(row[c]==='1')ctx.fillRect(left+c*m,top+r*m,m,m)})
    text('Live QR   /   GitHub Pages',580,18,true)
  } else if(i===1) {
    box(-260,221,520,365)
    text('berrry-computer.github.io/berrry-os/',241,19,true)
    box(-260,283,520,2,true)
    text('Get Berrry OS',304,29,true)
    node(0,365,440,'Set up for Android',true)
    node(0,445,440,'Custom install with an agent',false)
    text('Change device',532,19,true)
  } else if(i===2) {
    split('Scan and open HTML page','This device','Custom with agent','Confirm target and requirements')
    down(0,512,539)
    node(0,539,440,'Install, build or preview in a browser',false)
  } else if(i===3) {
    split('Platform catalog + release data','HTML for people','Markdown for agents','Same target and version')
    text('Example handoff for a Kindle',541,19,true)
    text('?target=kindle',575,21)
  } else if(i===4) {
    node(0,218,452,'Ask about the device and desired apps',true)
    down(0,280,320)
    node(0,320,452,'Read the guide and propose a plan',false)
    down(0,382,422)
    node(0,422,452,'Verify files and ask before changes',false)
    down(0,484,524)
    node(0,524,452,'Launch and check the first screen',true)
  } else {
    var rows=s[3]
    rows.forEach(function(r,j){
      var t=239+122*j
      box(-254,t,508,2,true)
      box(-254,t+26,52,52,true)
      text('0'+(j+1),t+38,21,true,true,-241)
      text(r[0],t+21,25,true,false,-179)
      text(r[1],t+62,19,false,false,-179)
    })
  }
}
module.exports={
  name:'app.installdeck',
  init(env){env.state.page=0},
  onInput(events,env){
    return eachInputEvent(env,events,function(env){
      var band=env.cache('_pageList:page')
      if(band){
        var live=pageSwipeInput(env,{stateKey:'page',total:slides.length,y:band.y,h:band.h})
        if(live)return {handled:live.handled,repaint:live.repaint}
      }
      return pageListInput(env,{stateKey:'page',totalPages:slides.length})
    })
  },
  render(ctx,env){
    ctx.clear('#ffffff')
    if(isEmbedded(env)&&env.cacheShared)env.cacheShared('_modalHdr',{title:'Scan to install'})
    var top=isEmbedded(env)?0:drawHeader(ctx,env,'Scan to install')
    var h=env.h-top-Math.max(72,FONT.body*3)-GAP
    env.hitZone(0,top,env.w,h,'slides')
    pageList(ctx,env,{items:slides,y:top,h:h,rowH:h,stateKey:'page',managed:true,version:5,
      renderItem:function(i,x,y,w){slide(ctx,i,x,y,w,h)}})
  }
}
