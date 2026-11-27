// Browser - canvas chrome around a real Android WebView overlay.
// The WebView is positioned in the content rect; Java constrains touch scrolls
// to half a viewport per swipe for e-ink-friendly navigation.

const WEB_KEYS = {
    Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b,
    Delete: 0xffff, ArrowLeft: 0xff51, ArrowUp: 0xff52,
    ArrowRight: 0xff53, ArrowDown: 0xff54, ' ': 0x0020,
};

function browserChrome(env) {
    var topInset = uiHeaderTopInset(env);
    var bottomPad = uiFooterBottomPad(env);
    var footerInset = uiFooterHorizontalInset(env);
    var headerH = uiPagerHeight(env, { base: 76, min: 64, max: 96 });
    var footerH = uiPagerHeight(env, { base: 78, min: 64, max: 96 }) + bottomPad;
    if (topInset + headerH + footerH > env.h - 120) {
        headerH = Math.max(58, Math.floor(env.h * 0.1));
        footerH = Math.max(62, Math.floor(env.h * 0.1));
    }
    var navW = uiTouchSize(env, 72, { min: 60, max: 92 });
    return {
        topInset: topInset,
        headerH: headerH,
        footerH: footerH,
        bottomPad: bottomPad,
        footerInset: footerInset,
        contentY: topInset + headerH,
        contentH: Math.max(1, env.h - topInset - headerH - footerH),
        footerY: env.h - footerH,
        backW: navW,
        tabW: navW,
        footerBtn: uiTouchSize(env, 68, { min: 56, max: 82 }),
        barPad: GAP,
    };
}

function iconZone(ctx, env, icon, x, y, w, h, id) {
    env.hitZone(x, y, w, h, id);
    var sz = Math.min(uiIconSize(env, 44, { min: 34, max: 58 }), w - GAP, h - GAP);
    drawIcon(ctx, icon, x + Math.floor((w - sz) / 2), y + Math.floor((h - sz) / 2), sz, sz);
}

function normalizeUrl(text) {
    var url = (text || '').trim();
    if (!url) return '';
    if (/^https?:\/\//.test(url)) return url;
    if (url.indexOf('.') >= 0 && url.indexOf(' ') < 0) return 'https://' + url;
    return 'https://www.google.com/search?q=' + encodeURIComponent(url);
}

function applyTypedTextAtCursor(s, text) {
    text = String(text || '');
    for (var i = 0; i < text.length; i++) {
        var ch = text[i];
        if (ch === '\x7f' || ch === '\b') {
            if (s.cursor > 0) {
                s.input_text = s.input_text.slice(0, s.cursor - 1) + s.input_text.slice(s.cursor);
                s.cursor--;
            }
        } else if (ch >= ' ') {
            s.input_text = s.input_text.slice(0, s.cursor) + ch + s.input_text.slice(s.cursor);
            s.cursor++;
        }
    }
}

// The whole app is chrome around the Android WebView overlay (env.web) plus
// env.hideKeyboard/showKeyboard. Hosts without a WebView (Kindle) have neither.
function webAvailable(env) {
    return !!(env && env.web) && hostSupports(env, 'webview');
}

function tabsApi(env) {
    return env.web && env.web.tabs ? env.web.tabs : null;
}

function tabList(env) {
    var tabs = tabsApi(env);
    return (tabs && tabs.list()) || [];
}

function activeTabId(env) {
    var tabs = tabsApi(env);
    return tabs ? tabs.active() : 0;
}

function switchToTab(env, s, id) {
    var tabs = tabsApi(env);
    if (!tabs || !id) return;
    tabs.switch(id);
    s.activeTabId = id;
    s.mode = 'browser';
    s.typing = false;
    s.input_text = '';
    env.hideKeyboard();
    env.timeout(80);
}

function startUrl(env, s, url) {
    s.url = normalizeUrl(url);
    s.input_text = '';
    s.cursor = 0;
    s.typing = false;
    s._loaded_url = '';
    var tabs = tabsApi(env);
    if (tabs && tabs.active() <= 0) {
        var id = tabs.create('');
        tabs.switch(id);
        s.activeTabId = id;
    }
    env.hideKeyboard();
}

function syncOverlay(env, s, chrome) {
    env.web.setViewHeight(chrome.contentH);
    env.web.setRect(0, chrome.contentY, env.w, chrome.contentH);
    if (!s.url) {
        env.web.hide();
        return;
    }
    env.web.show();
    if (s._loaded_url !== s.url) {
        env.web.load(s.url);
        s._loaded_url = s.url;
    }
}

function drawHeader(ctx, env, s, chrome) {
    ctx.setColor('#000000');
    var top = chrome.topInset;
    env.hitZone(0, top, chrome.backW, chrome.headerH, 'back_btn');
    var iconSz = uiIconSize(env, 44, { min: 34, max: 58 });
    drawIcon(ctx, 'back', Math.floor((chrome.backW - iconSz) / 2),
        top + Math.floor((chrome.headerH - iconSz) / 2), iconSz, iconSz);

    var urlX = chrome.backW;
    var tabW = chrome.tabW;
    var tabX = env.w - tabW;
    var urlW = Math.max(1, tabX - urlX - chrome.barPad);
    ctx.setFont(FONT.small);
    var textM = ctx.measureText('https://');
    var barH = clamp(chrome.headerH - chrome.barPad * 2, textM.height + GAP * 2, 62);
    var barY = top + Math.floor((chrome.headerH - barH) / 2);

    ctx.setLineWidth(uiControlStroke(env));
    ctx.strokeRect(urlX, barY, urlW, barH);
    ctx.setLineWidth(1);
    env.hitZone(urlX, top, urlW, chrome.headerH, 'url_bar');

    var textY = barY + Math.floor((barH - textM.height) / 2);
    var text = s.typing ? s.input_text : (s.url || 'Enter URL or search');
    // While editing, keep the caret in view: a long url is wider than the bar,
    // and drawing it from its head hides everything the user is typing at the
    // end. Shift the text left by however much the caret overshoots the bar.
    var innerW = Math.max(1, urlW - GAP * 2);
    var shift = 0;
    if (s.typing) {
        var caretW = ctx.measureText(text.slice(0, s.cursor)).width;
        if (caretW > innerW - GAP) shift = caretW - (innerW - GAP);
    }
    ctx.clip(urlX + GAP, barY + 2, innerW, barH - 4);
    ctx.fillText(text, urlX + GAP - shift, textY);
    if (s.typing) {
        var before = text.slice(0, s.cursor);
        var cx = urlX + GAP - shift + ctx.measureText(before).width;
        ctx.fillRect(cx, barY + 5, 2, barH - 10);
    }
    ctx.unclip();

    drawTabButton(ctx, env, tabX, top, tabW, chrome.headerH, Math.max(1, tabList(env).length || 1));

    ctx.fillRect(0, chrome.contentY - RULE, env.w, RULE);
}

function drawStartPage(ctx, env, s, chrome) {
    ctx.clip(0, chrome.contentY, env.w, chrome.contentH);
    ctx.setColor('#000000');
    ctx.setFont(FONT.title, 'bold');
    centerText(ctx, 'Browser', chrome.contentY + Math.max(GAP * 2, Math.floor(chrome.contentH * 0.08)), env.w);

    var rowH = Math.max(44, FONT.body + GAP * 3);
    var y = chrome.contentY + Math.max(54, Math.floor(chrome.contentH * 0.16));
    var x = PAD;
    var w = env.w - PAD * 2;
    ctx.setFont(FONT.body);
    for (var i = 0; i < s.bookmarks.length && y + rowH <= chrome.footerY - GAP; i++) {
        drawButton(ctx, env, s.bookmarks[i].label, x, y, w, rowH, 'bm_' + i);
        y += rowH + GAP;
    }
    ctx.unclip();
}

function drawLoadingHint(ctx, env, chrome) {
    ctx.clip(0, chrome.contentY, env.w, chrome.contentH);
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    centerText(ctx, 'Loading...', chrome.contentY + Math.floor(chrome.contentH / 2), env.w);
    ctx.unclip();
}

function drawTabButton(ctx, env, x, y, w, h, count) {
    env.hitZone(x, y, w, h, 'tabs_btn');
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x + GAP, y + GAP, w - GAP * 2, h - GAP * 2);
    ctx.setLineWidth(1);
    ctx.setFont(FONT.body, 'bold');
    var label = String(count);
    var m = ctx.measureText(label);
    ctx.fillText(label, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
}

function chromeTouchRects(env, chrome) {
    var tabW = chrome.tabW;
    var tabX = env.w - tabW;
    var y = chrome.footerY + RULE;
    var h = Math.max(1, chrome.footerH - RULE - chrome.bottomPad);
    var btn = Math.min(chrome.footerBtn, h);
    var btnY = y + Math.floor((h - btn) / 2);
    var leftX = chrome.footerInset;
    return {
        tab: { x: tabX, y: chrome.topInset, w: tabW, h: chrome.headerH },
        back: { x: leftX, y: btnY, w: btn, h: btn },
        fwd: { x: leftX + btn + GAP, y: btnY, w: btn, h: btn },
    };
}

function syncChromeTouchRects(env, chrome, enabled) {
    if (!env.web.setChromeRects) return;
    if (!enabled) {
        env.web.setChromeRects(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        return;
    }
    var r = chromeTouchRects(env, chrome);
    env.web.setChromeRects(r.tab.x, r.tab.y, r.tab.w, r.tab.h,
        r.back.x, r.back.y, r.back.w, r.back.h,
        r.fwd.x, r.fwd.y, r.fwd.w, r.fwd.h);
}

function drawFooter(ctx, env, s, chrome, loading) {
    ctx.setColor('#000000');
    ctx.fillRect(0, chrome.footerY, env.w, RULE);
    if (!s.url) return;

    var y = chrome.footerY + RULE;
    var h = Math.max(1, chrome.footerH - RULE - chrome.bottomPad);
    var btn = Math.min(chrome.footerBtn, h);
    var btnY = y + Math.floor((h - btn) / 2);
    ctx.setFont(FONT.small);

    var leftX = chrome.footerInset;
    var rightLimit = env.w - chrome.footerInset;

    iconZone(ctx, env, 'back', leftX, btnY, btn, btn, 'web_back');
    iconZone(ctx, env, 'chevron_right', leftX + btn + GAP, btnY, btn, btn, 'web_fwd');

    var title = loading ? 'Loading...' : (env.web.title() || env.web.url());
    if (title) {
        var titleX = leftX + btn * 2 + GAP * 3;
        var maxTitleW = rightLimit - titleX;
        if (maxTitleW > 90) {
            var tm = ctx.measureText(title);
            var textY = y + Math.floor((h - tm.height) / 2);
            var tt = truncateText(ctx, title, maxTitleW);
            ctx.clip(titleX, y, maxTitleW, h);
            ctx.fillText(tt, titleX, textY);
            ctx.unclip();
        }
    }
}

function drawTabsOverview(ctx, env, s, chrome, tabs) {
    ctx.setColor('#ffffff');
    ctx.fillRect(0, 0, env.w, env.h);
    ctx.setColor('#000000');

    var iconSz = uiIconSize(env, 44, { min: 34, max: 58 });
    var top = chrome.topInset;
    env.hitZone(0, top, chrome.backW, chrome.headerH, 'tabs_back');
    drawIcon(ctx, 'back', Math.floor((chrome.backW - iconSz) / 2),
        top + Math.floor((chrome.headerH - iconSz) / 2), iconSz, iconSz);

    var plusW = chrome.tabW;
    env.hitZone(env.w - plusW, top, plusW, chrome.headerH, 'new_tab');
    drawIcon(ctx, 'plus', env.w - plusW + Math.floor((plusW - iconSz) / 2),
        top + Math.floor((chrome.headerH - iconSz) / 2), iconSz, iconSz);

    ctx.setFont(FONT.title, 'bold');
    var title = 'Tabs';
    var tm = ctx.measureText(title);
    ctx.fillText(title, Math.floor((env.w - tm.width) / 2), top + Math.floor((chrome.headerH - tm.height) / 2));
    ctx.fillRect(0, chrome.contentY - RULE, env.w, RULE);

    var rowH = Math.max(86, FONT.body + FONT.small + GAP * 5);
    var closeW = uiTouchSize(env, 72, { min: 60, max: 92 });
    var y = chrome.contentY;
    var activeId = activeTabId(env);
    ctx.setFont(FONT.body);
    for (var i = 0; i < tabs.length && y + rowH <= env.h; i++) {
        var tab = tabs[i];
        var id = tab.id;
        var rowId = 'tab_' + id;
        var closeId = 'tab_close_' + id;
        env.hitZone(0, y, env.w - closeW, rowH, rowId);
        env.hitZone(env.w - closeW, y, closeW, rowH, closeId);
        if (id === activeId) ctx.fillRect(0, y, RULE * 2, rowH);
        ctx.setFont(FONT.body);
        var name = tab.title || tab.url || 'New tab';
        ctx.fillText(truncateText(ctx, name, env.w - closeW - PAD * 2), PAD, y + GAP * 2);
        ctx.setFont(FONT.small);
        var u = tab.url || 'about:blank';
        ctx.fillText(truncateText(ctx, u, env.w - closeW - PAD * 2), PAD, y + GAP * 3 + FONT.body);
        var xs = uiPx(env, 28);
        drawIcon(ctx, 'close', env.w - PAD - xs, y + Math.floor((rowH - xs) / 2), xs, xs);
        ctx.fillRect(PAD, y + rowH - RULE, env.w - PAD * 2, RULE);
        y += rowH;
    }
}

// Once per frame, before the tree is built: the Java chrome taps (tab / back
// / forward over the WebView), the live url, the overlay rect and the poll.
// Chrome taps, url-bar typing and web key forwarding live in onInput.
function browserTick(env) {
    var s = env.state;
    var chrome = browserChrome(env);
    // A link tapped in another app (lib/_intents.js openLink).
    var handed = env.cacheShared && env.cacheShared('_browserOpenUrl');
    if (handed) {
        env.cacheShared('_browserOpenUrl', null);
        // Its own tab, so the page you were reading stays put.
        var htabs = tabsApi(env);
        if (htabs && s.url) {
            switchToTab(env, s, htabs.create(''));
            s.url = '';
        }
        s.mode = 'browser';
        startUrl(env, s, handed);
    }
    var chromeAction = env.web.consumeChromeAction ? env.web.consumeChromeAction() : 0;
    if (chromeAction === 1 && s.mode !== 'tabs') {
        s.mode = 'tabs';
        s.typing = false;
        env.hideKeyboard();
    } else if (s.mode !== 'tabs' && chromeAction === 2) {
        s.typing = false;
        env.hideKeyboard();
        env.web.back();
    } else if (s.mode !== 'tabs' && chromeAction === 3) {
        s.typing = false;
        env.hideKeyboard();
        env.web.forward();
    }
    if (s.mode === 'tabs') {
        env.web.hide();
        syncChromeTouchRects(env, chrome, false);
        return { chrome: chrome, tabs: tabList(env) };
    }
    var ready = env.web.ready();
    var loading = env.web.loading();
    var liveUrl = env.web.url();
    if (!s.typing && liveUrl && s._loaded_url && liveUrl !== s.url) {
        s.url = liveUrl;
        s._loaded_url = liveUrl;
    }
    syncOverlay(env, s, chrome);
    syncChromeTouchRects(env, chrome, !!s.url);
    if (s.url) env.timer(700);
    return { chrome: chrome, tabs: tabList(env), ready: ready, loading: loading,
             title: s.url ? (loading ? 'Loading...' : (env.web.title() || env.web.url())) : '' };
}

function browserTree(env, f) {
    var s = env.state, chrome = f.chrome, W = env.w, H = env.h;
    var pr = env.input.pressed || null;  // lint-render-input: allow
    function card(key, y, h, deps, draw) {
        return ui.canvas({
            key: key, x: 0, y: y, w: W, h: Math.max(1, h), origin: 'widget', zones: true,
            deps: [W, H, y, h, pr].concat(deps), transition: _UI_CUT,
            draw: function (ctx) {
                ctx.setColor('#ffffff'); ctx.fillRect(0, y, W, h);   // opaque card
                draw(ctx);
            }
        }).enter({ opacity: 1, scale: 1 });
    }
    if (s.mode === 'tabs') {
        var tabs = f.tabs, active = activeTabId(env);
        return ui.zstack({ key: 'browser' }, [
            card('tabs', 0, H, [active, tabs.map(function (t) { return [t.id, t.title, t.url]; })],
                 function (ctx) { drawTabsOverview(ctx, env, s, chrome, tabs); })
        ]);
    }
    var kids = [
        card('hdr', 0, chrome.contentY, [s.typing, s.typing ? s.input_text : '', s.cursor, s.url,
                                          Math.max(1, f.tabs.length || 1)],
             function (ctx) { drawHeader(ctx, env, s, chrome); }),
        card('ftr', chrome.footerY, H - chrome.footerY, [!!s.url, f.loading, f.title],
             function (ctx) { drawFooter(ctx, env, s, chrome, f.loading); })
    ];
    if (!s.url) {
        kids.push(card('start', chrome.contentY, chrome.footerY - chrome.contentY,
                       [s.bookmarks.map(function (b) { return b.label; })],
                       function (ctx) { drawStartPage(ctx, env, s, chrome); }));
    } else if (!f.ready && f.loading) {
        kids.push(card('loading', chrome.contentY, chrome.footerY - chrome.contentY, [],
                       function (ctx) { drawLoadingHint(ctx, env, chrome); }));
    }
    return ui.zstack({ key: 'browser' }, kids);
}

module.exports = {

// ALL input lives here; render() is draw-only. Back has to be here because
// this is the only return value the runtime reads: a claimed() from render is
// ignored, so every sub-view dismissal used to close the sub-view AND let the
// unclaimed Back pop the nav stack, dropping the user out of the browser. The
// rest followed so that a tap is applied exactly once -- the timer-driven
// re-render used to replay whatever pulse was still on env.input.
onInput(events, env) {
    // No WebView: nothing to claim. Declining lets the runtime pop on Back.
    if (!webAvailable(env)) return false;
    return eachInputEvent(env, events, function (env) {
        var s = env.state;
        if (s.mode === 'tabs' && backPressed(env)) {
            s.mode = 'browser';
            env.timeout(40);
            return claimed();
        }
        if (s.typing && backPressed(env)) {
            s.typing = false;
            env.hideKeyboard();
            return claimed();
        }
        if (backPressed(env)) {
            // Leaving for real. The WebView overlay has to come down before the
            // screen goes, so that happens here -- but the POP is the runtime's,
            // from the unclaimed event. Calling env.back() as well popped twice
            // (invisible while the browser sat at depth 1).
            env.web.hide();
            env.hideKeyboard();
            return true;
        }

        var chrome = browserChrome(env);
        var hit = env.input.hit;

        if (s.mode === 'tabs') {
            var tabs = tabList(env);
            if (hit === 'tabs_back') {
                s.mode = 'browser';
                env.timeout(40);
            } else if (hit === 'new_tab') {
                var nid = env.web.tabs.create('');
                switchToTab(env, s, nid);
                s.url = '';
                s._loaded_url = '';
            } else {
                for (var ti = 0; ti < tabs.length; ti++) {
                    var id = tabs[ti].id;
                    if (hit === 'tab_' + id) {
                        switchToTab(env, s, id);
                        s.url = tabs[ti].url || '';
                        s._loaded_url = s.url;
                        break;
                    } else if (hit === 'tab_close_' + id) {
                        env.web.tabs.close(id);
                        if (tabs.length <= 1) {
                            var blank = env.web.tabs.create('');
                            switchToTab(env, s, blank);
                            s.url = '';
                            s._loaded_url = '';
                        }
                        env.timeout(80);
                        break;
                    }
                }
            }
            return true;
        }

        if (hit === 'url_bar') {
            s.typing = true;
            s.input_text = s.url || env.web.url() || '';
            s.cursor = s.input_text.length;
            env.showKeyboard('text');
        } else if (hit === 'tabs_btn') {
            s.mode = 'tabs';
            s.typing = false;
            env.hideKeyboard();
            env.web.hide();
            syncChromeTouchRects(env, chrome, false);
        } else if (hit === 'web_back') {
            s.typing = false;
            env.hideKeyboard();
            env.web.back();
        } else if (hit === 'web_fwd') {
            s.typing = false;
            env.hideKeyboard();
            env.web.forward();
        } else if (!s.url && !env.web.loading()) {
            for (var i = 0; i < s.bookmarks.length; i++) {
                if (hit === 'bm_' + i) startUrl(env, s, s.bookmarks[i].url);
            }
        }

        if (s.typing) {
            var typedText = env.input.rawText || env.input.text || '';
            if (env.input.key === 'Enter') {
                startUrl(env, s, s.input_text);
            } else if (env.input.key === 'Backspace' && !typedText) {
                if (s.cursor > 0) {
                    s.input_text = s.input_text.slice(0, s.cursor - 1) + s.input_text.slice(s.cursor);
                    s.cursor--;
                }
            } else if (env.input.key === 'ArrowLeft') {
                s.cursor = Math.max(0, s.cursor - 1);
            } else if (env.input.key === 'ArrowRight') {
                s.cursor = Math.min(s.input_text.length, s.cursor + 1);
            } else if (typedText) {
                applyTypedTextAtCursor(s, typedText);
            }
        } else if (s.url && env.input.key) {
            var webText = env.input.rawText || env.input.text || '';
            if (env.input.key === 'PageDown') {
                env.web.scrollBy(Math.floor(chrome.contentH / 2));
            } else if (env.input.key === 'PageUp') {
                env.web.scrollBy(-Math.floor(chrome.contentH / 2));
            } else if (env.input.key === 'Backspace' && !webText) {
                env.web.deleteSurrounding(-1, 1);
            } else if (webText) {
                for (var wi = 0; wi < webText.length; wi++) {
                    if (webText[wi] === '\x7f' || webText[wi] === '\b') env.web.deleteSurrounding(-1, 1);
                    else if (webText[wi] >= ' ') env.web.commitText(webText[wi]);
                }
            }
            var keysym = WEB_KEYS[env.input.key];
            if (keysym && env.input.key !== 'Backspace' && !(webText && webText.length === 1)) {
                env.web.sendKey(keysym, 1, 0);
                env.web.sendKey(keysym, 0, 0);
            }
        }

        // `true` is "repaint", never "handled" -- an unclaimed Back still pops.
        return true;
    });
},

init(env) {
    initState(env, {
        url: '',
        mode: 'browser',
        typing: false,
        input_text: '',
        cursor: 0,
        bookmarks: [
            { label: 'Wikipedia', url: 'https://en.m.wikipedia.org' },
            { label: 'Hacker News', url: 'https://news.ycombinator.com' },
            { label: 'Lite CNN', url: 'https://lite.cnn.com' },
        ],
    });
    env.state.typing = false;
    env.state.input_text = '';
    env.state.cursor = 0;
    env.state._loaded_url = '';
    env.state.mode = 'browser';
},

// Retained tree (uiTreeMode): the header and the footer are cards, the
// start page / loading hint a third; the content band under a loaded page
// has no card at all -- the Android WebView overlay covers it. The 700 ms
// poll then repaints a card only when its url, title, loading state or
// typing changed. Without a layer engine render() paints the same tree.
layout(env) {
    if (!webAvailable(env) || !uiTreeMode(env)) return null;
    return browserTree(env, browserTick(env));
},

render(ctx, env) {
    if (!webAvailable(env)) {
        drawUnavailable(ctx, env, 'Browser',
            'The browser needs the Android WebView, which this device does not provide.');
        return;
    }
    ctx.clear('#ffffff');
    if (uiTreeMode(env)) return;
    uiPaintTree(ctx, env, browserTree(env, browserTick(env)));
},

destroy(env) {
    if (webAvailable(env)) {
        env.web.hide();
        env.hideKeyboard();
    }
    env.cancelTimers();
}

};
