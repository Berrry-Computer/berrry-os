// The QR is public and works offline. It carries no data from this device.
var guide = require('./_guide.js')
var intents = require('_intents')
var android = require('_android')

module.exports = {
  name: 'app.shareberry',
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true
      var hit = env.input.hit
      if (hit === 'open') return intents.openLink(env, guide.url)
      if (hit === 'share' && (hasJni(env) || env.share)) {
        android.shareText(env, guide.url, 'Get Berrry OS')
        return true
      }
      if (hit === 'copy' && env.clipboard && env.clipboard.set) {
        env.clipboard.set(guide.url)
        env.scratch('copied', true)
        return true
      }
      return false
    })
  },
  render(ctx, env) {
    ctx.clear(THEME.bg)
    if (isEmbedded(env) && env.cacheShared) env.cacheShared('_modalHdr', {title:'Share Berrry'})
    var top = drawHeader(ctx, env, 'Share Berrry')
    var body = FONT.body, gap = GAP * 2, W = env.w
    var width = Math.min(W - 2 * PAD, body * 28), x = Math.round((W-width)/2)
    var bh = Math.max(72, body * 3), bottom = env.h - PAD
    var actions = []
    if (env.clipboard && env.clipboard.set) actions.push([env.scratch('copied') ? 'Link copied' : 'Copy link','copy'])
    if (hasJni(env) || env.share) actions.push(['Share link','share'])
    ctx.setColor(THEME.ink)
    if (intents.canOpenLink(env)) {
      bottom -= bh
      drawButton(ctx,env,'Open install page',x,bottom,width,bh,'open',{filled:true,size:body})
      bottom -= gap
    }
    if (actions.length) {
      bottom -= bh
      var bw = Math.floor((width-gap*(actions.length-1))/actions.length)
      actions.forEach(function(a,i) {
        drawButton(ctx,env,a[0],x+i*(bw+gap),bottom,bw,bh,a[1],{size:body})
      })
    }
    var qr = guide.rows, n = qr.length + 8
    var unit = Math.floor(Math.min(width, bottom-top-4*body-gap)/n)
    var side = Math.max(0,unit*n), y = Math.round((top+bottom-side-4*body)/2)
    ctx.setColor(THEME.ink)
    ctx.setFont(Math.round(body*1.65),'bold')
    centerText(ctx,'Scan to install',y,W)
    y += 2*body
    var left = Math.floor((W-side)/2)
    ctx.setColor('#ffffff')
    ctx.fillRect(left,y,side,side)
    ctx.setColor('#000000')
    if (unit > 0) qr.forEach(function(row,r) {
      for (var c=0;c<row.length;c++) {
        if (row[c]==='1') ctx.fillRect(left+(c+4)*unit,y+(r+4)*unit,unit,unit)
      }
    })
    ctx.setFont(FONT.small)
    centerText(ctx,guide.url.replace('https://',''),y+side,W)
  }
}
