// Swipeable design deck: Telegram x Berrry OS integration options.
// Informational only (no reply). Each page draws a mono-art diagram.
// Shown as a modal via app.modal_host; publishes its title+page into
// cacheShared('_modalHdr') so the host header stays in sync on swipe.

var PAGES = [
  {
    title: 'Three paths',
    lines: [
      '',
      '  1  Bot API       send+recv   tiny',
      '  2  Installed TG  send only   medium',
      '  3  Userbot/TDLib full acct   heavy',
      '',
      '  ---------------------------------',
      '',
      '  verdict: Bot API wins for real',
      '  send + receive. Installed-app',
      '  only for "my account, no server".'
    ]
  },
  {
    title: 'Bot API  (recommended)',
    lines: [
      '',
      '   @BotFather --token--> env.state',
      '         |',
      '     env.http  (HTTPS, on-device)',
      '         |',
      '   +-----------+   +-----------+',
      '   |sendMessage|   | getUpdates|',
      '   |POST /bot<T|   | long-poll |',
      '   +-----------+   +-----------+',
      '         |               |',
      '   apps/../telegram@full',
      '   data/providers/telegram/',
      '',
      '   + full send AND receive',
      '   - talks as a BOT, not you'
    ]
  },
  {
    title: 'Via installed TG app',
    lines: [
      '',
      '  OUT (send):',
      '   JS --env.jni--> Intent',
      '     tg://resolve?domain=..&text=..',
      '       -> opens TG UI, YOU tap send',
      '',
      '  IN (read):',
      '   TG notif -> NotificationListener',
      '     (new Java svc + perm toggle)',
      '     -> sender + text only',
      '     x no history   x muted hidden',
      '     x truncated    x cannot reply',
      '',
      '  chats DB: no ContentProvider = X'
    ]
  },
  {
    title: 'Best leverage',
    lines: [
      '',
      '  Bot API -> Agent bridge:',
      '',
      '    you --msg--> bot',
      '         |',
      '    getUpdates poll',
      '         |',
      '    .agent-handoff.json',
      '         |',
      '    Claude/Codex runs on phone',
      '         |',
      '    reply --sendMessage--> you',
      '',
      '  = remote-control the phone',
      '    agent over Telegram.',
      '  PICK: A intent  B notif  C bot'
    ]
  }
];

module.exports = {
  name: 'app.tgdesign',

  render: function (ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (env.state.page == null) env.state.page = 0;
    var n = PAGES.length;
    var page = Math.max(0, Math.min(env.state.page | 0, n - 1));

    // swipe + pager arrow taps
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'left' && page < n - 1) page++;
      else if (env.input.swipe.dir === 'right' && page > 0) page--;
    }
    if (env.input.hit === '_page_next' && page < n - 1) page++;
    if (env.input.hit === '_page_prev' && page > 0) page--;
    env.state.page = page;

    // drive the modal host header (title + page counter)
    if (env.cacheShared) {
      env.cacheShared('_modalHdr', {
        title: PAGES[page].title + '  (' + (page + 1) + '/' + n + ')'
      });
    }

    // pager pinned to bottom, rule strip above it
    var pagerH = uiCompactPagerHeight ? uiCompactPagerHeight(env) : 48;
    var pagerY = H - pagerH;
    var bandTop = pagerY - GAP - RULE;
    ctx.setColor('#000000');
    ctx.fillRect(PAD, bandTop, W - PAD * 2, RULE);
    drawPageIndicator(ctx, env, page, n, PAD, pagerY, W - PAD * 2, pagerH);

    // mono diagram body, clipped above the rule
    var top = GAP;
    ctx.clip(GAP, top, W - GAP * 2, bandTop - GAP - top);
    var lh = 22;
    ctx.setFont(15, 'mono');
    var y = top;
    var lines = PAGES[page].lines;
    for (var i = 0; i < lines.length && y < bandTop - lh; i++) {
      ctx.fillText(lines[i], GAP, y);
      y += lh;
    }
    ctx.unclip();
  }
};
