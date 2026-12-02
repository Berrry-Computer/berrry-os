// Browser layout wireframes for app.pager@full().

function wfText(ctx, text, x, y, size) {
  ctx.setFont(size || FONT.small);
  ctx.fillText(text, x, y);
}

function wfCenter(ctx, text, x, y, w, size) {
  ctx.setFont(size || FONT.small);
  var m = ctx.measureText(text);
  ctx.fillText(text, x + Math.floor((w - m.width) / 2), y);
}

function wfBox(ctx, x, y, w, h, label, size) {
  ctx.strokeRect(x, y, w, h);
  if (label) wfCenter(ctx, label, x, y + Math.floor((h - (size || FONT.small)) / 2), w, size);
}

function wfRule(ctx, x, y, w) {
  ctx.fillRect(x, y, w, RULE);
}

function wfButton(ctx, x, y, w, h, label) {
  ctx.strokeRect(x, y, w, h);
  wfCenter(ctx, label, x, y + Math.floor((h - FONT.small) / 2), w, FONT.small);
}

function drawWindow(ctx, env, y, label) {
  var x = PAD;
  var bottomPad = GAP;
  var h = Math.max(320, env.h - y - bottomPad);
  var w = env.w - PAD * 2;
  var titleH = 34;
  var edge = RULE * 3;
  ctx.fillRect(x, y, w, titleH);
  ctx.fillRect(x, y, edge, h);
  ctx.fillRect(x + w - edge, y, edge, h);
  ctx.fillRect(x, y + h - edge, w, edge);
  ctx.setColor('#ffffff');
  wfText(ctx, 'Window frame: ' + (label || 'browser window'), x + GAP, y + 8, FONT.small);
  ctx.setColor('#000000');
  return { x: x + edge + GAP, y: y + titleH + GAP, w: w - edge * 2 - GAP * 2, h: h - titleH - edge - GAP * 2 };
}

function drawHeader(ctx, x, y, w, h, opts) {
  var navW = opts.navW || 56;
  var tabW = opts.tabW || navW;
  wfCenter(ctx, '<', x, y + Math.floor((h - FONT.title) / 2), navW, FONT.title);
  wfBox(ctx, x + navW, y + 8, w - navW - tabW - GAP, h - 16, opts.url || 'url / search');
  wfBox(ctx, x + w - tabW, y + 8, tabW - GAP, h - 16, opts.tabs || '1');
  wfRule(ctx, x, y + h - RULE, w);
}

function drawFooter(ctx, x, y, w, h, opts) {
  wfRule(ctx, x, y, w);
  var btn = opts.btn || 54;
  var iy = y + RULE + Math.floor((h - RULE - btn) / 2);
  var ix = x + (opts.inset || 72);
  wfCenter(ctx, '<', ix, iy + 12, btn, FONT.title);
  wfCenter(ctx, '>', ix + btn + GAP, iy + 12, btn, FONT.title);
  wfButton(ctx, ix + btn * 2 + GAP * 2, iy + 3, 56, btn - 6, opts.reload || 'R');
  if (opts.title) wfText(ctx, opts.title, ix + btn * 2 + 56 + GAP * 4, iy + 17, FONT.small);
  wfButton(ctx, w - ix - 56, iy + 3, 56, btn - 6, '...');
}

function drawContentFrame(ctx, x, y, w, h, label) {
  ctx.setColor('#000000');
  wfBox(ctx, x + PAD, y + PAD, w - PAD * 2, h - PAD * 2, label || 'webview content', FONT.small);
}

function drawBookmarks(ctx, x, y, w) {
  wfCenter(ctx, 'Browser', x, y, w, FONT.section);
  var rowY = y + 52;
  wfButton(ctx, x + PAD, rowY, w - PAD * 2, 46, 'Wikipedia');
  wfButton(ctx, x + PAD, rowY + 54, w - PAD * 2, 46, 'Hacker News');
  wfButton(ctx, x + PAD, rowY + 108, w - PAD * 2, 46, 'Lite CNN');
}

function drawSummary(ctx, env, title, lines) {
  var p = env.params || {};
  var y = 12;
  ctx.setColor('#000000');
  wfText(ctx, p.pageTitle || title, PAD, y, FONT.section);
  y += FONT.section + GAP;
  ctx.setFont(FONT.small);
  for (var i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], PAD, y);
    y += FONT.small + 5;
  }
  wfText(ctx, 'notes above / framed browser mock below', PAD, y + 2, FONT.small);
  wfRule(ctx, PAD, y + FONT.small + 8, env.w - PAD * 2);
  return y + FONT.small + GAP * 3;
}

function drawStart(ctx, env) {
  var y = drawSummary(ctx, env, 'Start page', [
    'Top bar only: app back, URL/search, tab count.',
    'No footer until a page is loaded.',
    'Bookmarks and recent pages sit higher in the page.'
  ]);
  var win = drawWindow(ctx, env, y, 'proposed browser UI');
  var headerH = 60;
  drawHeader(ctx, win.x, win.y, win.w, headerH, { navW: 58, tabW: 58, url: 'search or URL' });
  var contentY = win.y + headerH;
  var startH = win.h - headerH - 34;
  drawBookmarks(ctx, win.x, contentY + 28, win.w);
  wfText(ctx, 'Recent', win.x + PAD, contentY + 234, FONT.small);
  wfButton(ctx, win.x + PAD, contentY + 260, win.w - PAD * 2, 42, 'example.com/article');
  wfRule(ctx, win.x, contentY + startH, win.w);
  wfCenter(ctx, 'no browser footer on start', win.x, contentY + startH + 12, win.w, FONT.small);
}

function drawLoaded(ctx, env) {
  var y = drawSummary(ctx, env, 'Loaded page', [
    'Top stays stable while WebView scrolls.',
    'Footer holds WebView back/forward, reload/stop, menu.',
    'Thin scroll marker gives page position without chrome bloat.'
  ]);
  var win = drawWindow(ctx, env, y, 'proposed browser UI');
  var headerH = 58;
  var footerH = 72;
  drawHeader(ctx, win.x, win.y, win.w, headerH, { navW: 56, tabW: 56, url: 'example.com/story' });
  var contentY = win.y + headerH;
  var contentH = win.h - headerH - footerH;
  drawContentFrame(ctx, win.x, contentY, win.w, contentH, 'live WebView');
  ctx.fillRect(win.x + win.w - GAP, contentY + 40, RULE, Math.max(40, Math.floor(contentH * 0.22)));
  drawFooter(ctx, win.x, contentY + contentH, win.w, footerH, { title: 'Article title', reload: 'R', inset: 36 });
}

function drawCommands(ctx, env) {
  var y = drawSummary(ctx, env, 'Command sheet', [
    'Open from footer menu.',
    'Commands live in a sheet, not permanent chrome.',
    'First row: common page actions; second row: reading tools.'
  ]);
  var win = drawWindow(ctx, env, y, 'proposed browser UI');
  var headerH = 58;
  var footerH = 72;
  drawHeader(ctx, win.x, win.y, win.w, headerH, { navW: 56, tabW: 56, url: 'example.com/story' });
  var contentY = win.y + headerH;
  var sheetH = 150;
  var contentH = win.h - headerH - sheetH;
  drawContentFrame(ctx, win.x, contentY, win.w, contentH, 'dimmed WebView');
  var sheetY = contentY + contentH;
  wfRule(ctx, win.x, sheetY, win.w);
  wfCenter(ctx, 'Page actions', win.x, sheetY + 10, win.w, FONT.section);
  var bx = win.x + GAP, by = sheetY + 42, bw = 72, bh = 40;
  wfButton(ctx, bx, by, bw, bh, 'New');
  wfButton(ctx, bx + 80, by, bw, bh, 'Find');
  wfButton(ctx, bx + 160, by, bw, bh, 'Copy');
  wfButton(ctx, bx + 240, by, bw, bh, 'Mark');
  wfButton(ctx, bx + 320, by, bw, bh, 'Open');
  by += bh + GAP;
  wfButton(ctx, bx, by, bw, bh, 'Aa-');
  wfButton(ctx, bx + 80, by, bw, bh, 'Aa+');
  wfButton(ctx, bx + 160, by, bw, bh, 'Read');
  wfButton(ctx, bx + 240, by, bw, bh, 'Top');
  wfButton(ctx, bx + 320, by, bw, bh, 'Bot');
}

function drawTabs(ctx, env) {
  var y = drawSummary(ctx, env, 'Tabs', [
    'Header: back to page, centered title, plus for new tab.',
    'Rows are large enough for title, URL, close button.',
    'Active tab gets a left rail.'
  ]);
  var win = drawWindow(ctx, env, y, 'proposed browser UI');
  var headerH = 60;
  wfCenter(ctx, '<', win.x, win.y + 18, 62, FONT.title);
  wfCenter(ctx, 'Tabs', win.x, win.y + 20, win.w, FONT.section);
  wfCenter(ctx, '+', win.x + win.w - 62, win.y + 18, 62, FONT.title);
  wfRule(ctx, win.x, win.y + headerH - RULE, win.w);
  var rowY = win.y + headerH;
  for (var i = 0; i < 4 && rowY + 86 < win.y + win.h; i++) {
    var active = i === 0;
    if (active) ctx.fillRect(win.x, rowY, RULE * 2, 86);
    wfText(ctx, active ? 'Article title' : (i === 1 ? 'Search results' : 'New tab'), win.x + PAD, rowY + 12, FONT.body);
    wfText(ctx, active ? 'example.com/story' : (i === 1 ? 'google.com/search' : 'about:blank'), win.x + PAD, rowY + 44, FONT.small);
    wfCenter(ctx, 'x', win.x + win.w - 70, rowY + 28, 60, FONT.title);
    wfRule(ctx, win.x + PAD, rowY + 85, win.w - PAD * 2);
    rowY += 86;
  }
}

function drawFind(ctx, env) {
  var y = drawSummary(ctx, env, 'Find + reader', [
    'Find replaces URL row while active.',
    'Keyboard Enter jumps next; arrows are touch alternatives.',
    'Reader/text controls stay in command sheet.'
  ]);
  var win = drawWindow(ctx, env, y, 'proposed browser UI');
  var headerH = 62;
  wfCenter(ctx, '<', win.x, win.y + 20, 54, FONT.title);
  wfBox(ctx, win.x + 54, win.y + 9, win.w - 54 - 156, headerH - 18, 'find in page');
  wfButton(ctx, win.x + win.w - 150, win.y + 9, 46, headerH - 18, '^');
  wfButton(ctx, win.x + win.w - 98, win.y + 9, 46, headerH - 18, 'v');
  wfButton(ctx, win.x + win.w - 46, win.y + 9, 38, headerH - 18, 'x');
  wfRule(ctx, win.x, win.y + headerH - RULE, win.w);
  var contentY = win.y + headerH;
  var toolH = 124;
  drawContentFrame(ctx, win.x, contentY, win.w, win.h - headerH - toolH, 'WebView with match marks');
  var sy = win.y + win.h - toolH;
  wfRule(ctx, win.x, sy, win.w);
  wfCenter(ctx, 'Reader / text', win.x, sy + 10, win.w, FONT.section);
  wfButton(ctx, win.x + PAD, sy + 48, 82, 42, 'Aa-');
  wfButton(ctx, win.x + PAD + 92, sy + 48, 82, 42, 'Aa+');
  wfButton(ctx, win.x + PAD + 184, sy + 48, 100, 42, 'Reader');
  wfButton(ctx, win.x + PAD + 294, sy + 48, 100, 42, 'Mobile');
}

module.exports = {
  name: 'view.browser_wireframe',
  params: {},

  render: function(ctx, env) {
    var p = env.params || {};
    ctx.clear('#ffffff');
    ctx.setColor('#000000');
    ctx.setLineWidth(1);
    if (p.variant === 'loaded') drawLoaded(ctx, env);
    else if (p.variant === 'commands') drawCommands(ctx, env);
    else if (p.variant === 'tabs') drawTabs(ctx, env);
    else if (p.variant === 'find') drawFind(ctx, env);
    else drawStart(ctx, env);
  }
};
