var api = require('./archive.js');
var requestId = 0, model = {items: [], total: 0, page: 1, busy: false, error: null, searched: false};
function cancel(env) { requestId++; model.busy = false; if (env.hideKeyboard) env.hideKeyboard(); env.state.focus = null; }
function search(env, page) {
  var s = env.state, token = ++requestId;
  s.focus = null;
  if (env.hideKeyboard) env.hideKeyboard();
  model = {items: [], total: 0, page: page || 1, busy: true, error: null, searched: true, started: Date.now()};
  s.discoverScroll = 0;
  api.request(env, api.searchUrl(s.archiveQuery, s.archiveMode, model.page), function(err, data) {
    if (token !== requestId) return;
    model.busy = false;
    if (err || !data.response || !Array.isArray(data.response.docs)) { model.error = err || 'Unexpected search response. Try again.'; return; }
    model.total = Number(data.response.numFound) || 0;
    model.items = data.response.docs.filter(function(d) { return api.validId(d.identifier); });
  });
  env.timer(300);
}
function onInput(env, open) {
  var s = env.state, hit = env.input.hit;
  var field = fieldInput(env, s, 'archiveQuery', {id:'archive_query', maxLen:160});
  if (hit === 'archive_pd' || hit === 'archive_live') {
    s.archiveMode = hit === 'archive_live' ? 'live' : 'pd'; search(env, 1); return true;
  }
  if (hit === 'archive_search' || field.submitted) { search(env, 1); return true; }
  if (hit === 'archive_prev' && model.page > 1 && !model.busy) { search(env, model.page - 1); return true; }
  if (hit === 'archive_more' && model.page * 20 < Math.min(10000, model.total) && !model.busy) { search(env, model.page + 1); return true; }
  if (hit && hit.indexOf('archive_item_') === 0 && !model.busy) {
    var item = model.items[parseInt(hit.slice(13), 10)];
    if (!item) return false;
    var token = ++requestId, mode = s.archiveMode;
    model.busy = true; model.error = null; model.started = Date.now();
    api.request(env, 'https://archive.org/metadata/' + encodeURIComponent(item.identifier), function(err, data) {
      if (token !== requestId) return;
      model.busy = false;
      if (err) { model.error = err; return; }
      try { open(api.album(data, item.identifier, mode)); }
      catch (e) { model.error = e.message || 'Cannot open this recording.'; }
    });
    env.timer(300); return true;
  }
  return field.changed || pageListInput(env, {stateKey:'discoverScroll'});
}
function tree(env, y) {
  var s = env.state, W = env.w, H = env.h - ((env.system && env.system.keyboardInset) || 0);
  if (model.busy) {
    if (Date.now() - model.started > 25000) { requestId++; model.busy = false; model.error = 'Archive timed out. Tap Search to retry.'; }
    else env.timer(300);
  }
  var h = uiTouchSize(env, 48), fy = y, fieldY = y + h + GAP, goW = uiPx(env, 80);
  var fieldW = W - PAD * 2 - GAP - goW;
  env.cache('_fieldRect:archive_query', [PAD, fieldY, fieldW, h]);
  if (s.focus === 'archive_query' && env.showKeyboard) env.showKeyboard('text');
  var infoY = fieldY + h + GAP;
  var msg = model.busy ? 'Loading from Internet Archive...' : model.error || (!model.searched ? 'Search an artist or album, or browse with Search.' : model.total ? model.total + ' results · Internet Archive' : 'No matches. Try another artist or title.');
  if (s.focus === 'archive_query') _caretTick(env);
  var pressed = env.input.pressed || null;
  var topH = h * 2 + GAP * 4 + FONT.small * 2;
  var kids = [ui.canvas({key:'discoverControls', x:0, y:y, w:W, h:topH, origin:'widget', zones:true,
    deps:[W,y,s.archiveMode,s.archiveQuery,s.focus,msg,env.input.pressed || null,env.cache('_fieldCursor:archive_query'),env.cache('_fieldSelection:archive_query'),_caretVisible(env)],
    draw:function(ctx) {
      ctx.setColor(THEME.ink);
      drawSegmented(ctx, env, ['Public domain / CC0', 'Live concerts'], PAD, fy, W-PAD*2,h,s.archiveMode === 'live' ? 1:0,['archive_pd','archive_live']);
      inputField(ctx,env,s,'archiveQuery',{id:'archive_query',managed:true,x:PAD,y:fieldY,w:fieldW,h:h,placeholder:'Artist or album'});
      drawButton(ctx,env,'Search',W-PAD-goW,fieldY,goW,h,'archive_search',{filled:true});
      ctx.setColor(THEME.ink);ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx,msg,W-PAD*2),PAD,infoY);
      ctx.fillText(s.archiveMode === 'live' ? 'Artist policies apply · Streaming in this app' : 'License supplied by uploader · Check Source',PAD,infoY+FONT.small+GAP);
    }}).enter({opacity:1,scale:1})];
  y += topH + GAP;
  var footerY = H - h - GAP;
  var rowH = Math.max(uiTouchSize(env,72), FONT.body + FONT.small + GAP * 3 + RULE);
  if (model.items.length && !model.busy && footerY > y + h) {
    kids.push(ui.pageList(env,{items:model.items.length,y:y,h:footerY-y-uiPagerHeight(env)-GAP,rowH:rowH,stateKey:'discoverScroll',version:[model.items,model.page,pressed],
      renderItem:function(i,x,ry,w,ctx) {
        var item=model.items[i];
        var on = pressed === 'archive_item_' + i;
        ctx.setColor(THEME.ink);
        if (on) { ctx.fillRect(x,ry,w,rowH); ctx.setColor(THEME.bg); }
        ctx.setFont(FONT.body,'bold');
        ctx.fillText(truncateText(ctx,api.text(item.title)||item.identifier,w-GAP*2),x+GAP,ry+GAP);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx,(api.text(item.creator)||'Unknown artist') + (s.archiveMode === 'live' && item.date ? ' · ' + api.text(item.date).slice(0,10) : ''),w-GAP*2),x+GAP,ry+FONT.body+GAP*2);
        ctx.setColor(THEME.ink);
        ctx.fillRect(x,ry+rowH-RULE,w,RULE);
        env.hitZone(x,ry,w,rowH,'archive_item_'+i);
      }}));
    kids.push(ui.canvas({key:'discoverMore',x:0,y:footerY,w:W,h:h,origin:'widget',zones:true,deps:[W,footerY,model.page,model.total,env.input.pressed||null],draw:function(ctx) {
      var cols=layoutX(PAD,W-PAD*2).cols(2,GAP);
      if(model.page>1) drawButton(ctx,env,'Previous 20',cols[0].x,footerY,cols[0].w,h,'archive_prev',{size:FONT.body});
      if(model.page*20<Math.min(10000,model.total)) drawButton(ctx,env,'Next 20',cols[1].x,footerY,cols[1].w,h,'archive_more',{size:FONT.body});
    }}));
  }
  return ui.zstack({key:'discover'},kids);
}
module.exports={onInput:onInput,tree:tree,cancel:cancel,search:search};
