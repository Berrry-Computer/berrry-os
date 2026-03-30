// Browser — headless WebView rendered page-by-page for e-ink
// Uses env.web.* API (offscreen WebView → pixel buffer → framebuffer)

const HEADER_H = 72;
const FOOTER_H = 72;
const CONTENT_Y = HEADER_H;
const CONTENT_H = 800 - HEADER_H - FOOTER_H;

// WPE keysym map for special keys (ASCII chars use their codepoint directly)
const WPE_KEYS = {
    Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b,
    Delete: 0xffff, ArrowLeft: 0xff51, ArrowUp: 0xff52,
    ArrowRight: 0xff53, ArrowDown: 0xff54, ' ': 0x0020,
};

function injectFocusedText(env, text) {
    env.web.inject(
        "(function(t){" +
        "var el=document.activeElement;" +
        "if(!el)return;" +
        "var editable=el&&(" +
        "el.isContentEditable||" +
        "el.tagName==='TEXTAREA'||" +
        "(el.tagName==='INPUT'&&!/^(button|submit|reset|checkbox|radio|file|image|range|color)$/i.test(el.type||'text'))" +
        ");" +
        "if(!editable)return;" +
        "if(typeof el.selectionStart==='number'&&typeof el.selectionEnd==='number'&&typeof el.setRangeText==='function'){" +
        "el.setRangeText(t,el.selectionStart,el.selectionEnd,'end');" +
        "}else if(el.isContentEditable){" +
        "document.execCommand('insertText',false,t);" +
        "}else{" +
        "el.value=(el.value||'')+t;" +
        "}" +
        "el.dispatchEvent(new Event('input',{bubbles:true}));" +
        "})(" + JSON.stringify(text) + ");"
    );
}

function deleteFocusedText(env) {
    env.web.inject(
        "(function(){" +
        "var el=document.activeElement;" +
        "if(!el)return;" +
        "var editable=el&&(" +
        "el.isContentEditable||" +
        "el.tagName==='TEXTAREA'||" +
        "(el.tagName==='INPUT'&&!/^(button|submit|reset|checkbox|radio|file|image|range|color)$/i.test(el.type||'text'))" +
        ");" +
        "if(!editable)return;" +
        "if(typeof el.selectionStart==='number'&&typeof el.selectionEnd==='number'&&typeof el.setRangeText==='function'){" +
        "var s=el.selectionStart,e=el.selectionEnd;" +
        "if(s===e&&s>0)s--;" +
        "el.setRangeText('',s,e,'end');" +
        "}else if(el.isContentEditable){" +
        "document.execCommand('delete',false,null);" +
        "}else{" +
        "el.value=(el.value||'').slice(0,-1);" +
        "}" +
        "el.dispatchEvent(new Event('input',{bubbles:true}));" +
        "})();"
    );
}

module.exports = {

init(env) {
    initState(env, {
        url: '',
        typing: false,
        input_text: '',
        cursor: 0,
        bookmarks: [
            { label: 'Wikipedia', url: 'https://en.m.wikipedia.org' },
            { label: 'Hacker News', url: 'https://news.ycombinator.com' },
            { label: 'Lite CNN', url: 'https://lite.cnn.com' },
        ],
    });
    // Reset transient state that shouldn't persist
    env.state.typing = false;
    env.state.input_text = '';
    // Set WebView page height to match content area
    env.web.setViewHeight(CONTENT_H);
    // Re-load URL if state was restored (WebView is fresh after restart)
    if (env.state.url) {
        env.web.load(env.state.url);
    }
},

render(ctx, env) {
    const s = env.state;
    const w = env.w;

    ctx.clear('#ffffff');

    // Handle back navigation
    if (handleBack(env)) return;

    const ready = env.web.ready();
    const loading = env.web.loading();
    const pageInfo = env.web.page();

    // ---- Input handling ----

    // Swipes always work, even in typing mode
    if (env.input.swipe && env.input.swipe.active) {
        if (env.input.swipe.dir === 'left') {
            if (pageInfo.current < pageInfo.total - 1) {
                env.web.scroll(pageInfo.current + 1);
                s.typing = false;
            }
        } else if (env.input.swipe.dir === 'right') {
            if (pageInfo.current > 0) {
                env.web.scroll(pageInfo.current - 1);
                s.typing = false;
            }
        }
    }

    if (s.typing) {
        // URL bar editing mode
        if (env.input.key === 'Enter') {
            let url = s.input_text.trim();
            if (url && !url.match(/^https?:\/\//)) {
                if (url.includes('.')) {
                    url = 'https://' + url;
                } else {
                    url = 'https://www.google.com/search?q=' + encodeURIComponent(url);
                }
            }
            if (url) {
                s.url = url;
                env.web.load(url);
            }
            s.typing = false;
            s.input_text = '';
        } else if (env.input.key === 'Escape') {
            s.typing = false;
        } else if (env.input.key === 'Backspace') {
            if (s.cursor > 0) {
                s.input_text = s.input_text.slice(0, s.cursor - 1) + s.input_text.slice(s.cursor);
                s.cursor--;
            }
        } else if (env.input.text && env.input.text.length === 1) {
            s.input_text = s.input_text.slice(0, s.cursor) + env.input.text + s.input_text.slice(s.cursor);
            s.cursor++;
        }
    } else if (env.input.key) {
        // Navigation mode — forward keys to WPE
        if (env.input.key === 'Backspace') {
            deleteFocusedText(env);
        } else if (env.input.text && env.input.text.length === 1) {
            injectFocusedText(env, env.input.text);
        }
        var keysym = WPE_KEYS[env.input.key];
        if (!keysym && env.input.text && env.input.text.length === 1) {
            keysym = env.input.text.charCodeAt(0);
        }
        if (keysym && env.input.key !== 'Backspace' && !(env.input.text && env.input.text.length === 1)) {
            env.web.sendKey(keysym, 1, 0); // key down
            env.web.sendKey(keysym, 0, 0); // key up
        }
    }

    // ---- Hit zone handling ----
    if (env.input.hit === 'url_bar') {
        s.typing = true;
        s.input_text = s.url || '';
        s.cursor = s.input_text.length;
    } else if (env.input.hit === 'prev_page') {
        if (pageInfo.current > 0) env.web.scroll(pageInfo.current - 1);
    } else if (env.input.hit === 'next_page') {
        if (pageInfo.current < pageInfo.total - 1) env.web.scroll(pageInfo.current + 1);
    } else if (env.input.hit === 'web_back') {
        s.typing = false;
        env.web.back();
    } else if (env.input.hit === 'web_fwd') {
        s.typing = false;
        env.web.forward();
    } else if (env.input.hit === 'web_content' && ready) {
        // Forward tap to WebView (convert from widget coords to content coords)
        s.typing = false;
        var tx = env.input.touch.x;
        var ty = env.input.touch.y - CONTENT_Y;
        if (tx >= 0 && ty >= 0 && tx < w && ty < CONTENT_H) {
            env.web.tap(tx, ty);
        }
    }

    // Check bookmark taps
    if (!s.url && !loading) {
        for (let i = 0; i < s.bookmarks.length; i++) {
            if (env.input.hit === 'bm_' + i) {
                s.url = s.bookmarks[i].url;
                env.web.load(s.url);
            }
        }
    }

    // ---- Draw header ----
    ctx.setColor('#000000');

    // Back button (72px touch target)
    env.hitZone(0, 0, 56, HEADER_H, 'back_btn');
    ctx.setFont(FONT.back);
    ctx.fillText('\u2190', PAD, Math.floor((HEADER_H - FONT.back) / 2));

    // URL bar — vertically centered in header
    const urlX = 56;
    const urlW = w - urlX - PAD;
    const barY = 12;
    const barH = HEADER_H - 24;
    ctx.strokeRect(urlX, barY, urlW, barH);
    env.hitZone(urlX, 0, urlW, HEADER_H, 'url_bar');

    ctx.setFont(FONT.small);
    // y = top of text cell (stb_truetype renders downward from y)
    var textY = barY + Math.floor((barH - FONT.small) / 2);
    if (s.typing) {
        var display = s.input_text || '';
        ctx.clip(urlX + 4, barY + 2, urlW - 8, barH - 4);
        ctx.fillText(display, urlX + 8, textY);
        var before = display.slice(0, s.cursor);
        var cursorX = urlX + 8 + ctx.measureText(before).width;
        ctx.fillRect(cursorX, barY + 4, 2, barH - 8);
        ctx.unclip();
    } else {
        var displayUrl = s.url || 'Enter URL or search...';
        ctx.clip(urlX + 4, barY + 2, urlW - 8, barH - 4);
        if (!s.url) ctx.setAlpha(0.4);
        ctx.fillText(displayUrl, urlX + 8, textY);
        if (!s.url) ctx.setAlpha(1.0);
        ctx.unclip();
    }

    // Header rule
    ctx.setColor('#000000');
    ctx.fillRect(0, HEADER_H - RULE, w, RULE);

    // ---- Draw content ----
    env.hitZone(0, CONTENT_Y, w, CONTENT_H, 'web_content');
    ctx.clip(0, CONTENT_Y, w, CONTENT_H);
    if (ready || env.web.dirty()) {
        // Blit WebView pixels — show partial content while still loading
        env.web.draw(0, CONTENT_Y, w, CONTENT_H);
        if (loading) env.timer(200);
    } else if (loading || s.url) {
        ctx.setFont(FONT.body);
        centerText(ctx, 'Loading...', CONTENT_Y + CONTENT_H / 2, w);
        env.timer(200);
    } else if (!s.url) {
        // Show bookmarks / start page
        ctx.setFont(FONT.title);
        centerText(ctx, 'Browser', CONTENT_Y + 60, w);

        ctx.setFont(FONT.body);
        let by = CONTENT_Y + 100;
        for (let i = 0; i < s.bookmarks.length; i++) {
            const bm = s.bookmarks[i];
            drawButton(ctx, env, bm.label, PAD, by, w - PAD * 2, 44, 'bm_' + i);
            by += 52;
        }
    }

    ctx.unclip();

    // ---- Draw footer ----
    const footerY = 800 - FOOTER_H;
    ctx.setColor('#000000');
    ctx.fillRect(0, footerY, w, RULE);

    if (ready || loading) {
        ctx.setFont(FONT.small);
        var ftY = footerY + Math.floor((FOOTER_H - FONT.small) / 2);

        // Web back/forward (left side, 72px touch targets)
        env.hitZone(0, footerY, 72, FOOTER_H, 'web_back');
        ctx.fillText('\u25C0', 24, ftY);

        env.hitZone(72, footerY, 72, FOOTER_H, 'web_fwd');
        ctx.fillText('\u25B6', 96, ftY);

        // Page counter (centered) with prev/next (72px touch targets)
        var pageStr = (pageInfo.current + 1) + ' / ' + pageInfo.total;
        var pm = ctx.measureText(pageStr);
        var pcX = (w - pm.width) / 2;

        env.hitZone(pcX - 72, footerY, 72, FOOTER_H, 'prev_page');
        ctx.fillText('\u2039', pcX - 28, ftY);

        ctx.fillText(pageStr, pcX, ftY);

        env.hitZone(pcX + pm.width, footerY, 72, FOOTER_H, 'next_page');
        ctx.fillText('\u203A', pcX + pm.width + 14, ftY);

        // Title (right side, with padding)
        var title = env.web.title();
        if (title) {
            var maxTitleW = w - (pcX + pm.width + 50) - PAD;
            if (maxTitleW > 40) {
                var tt = truncateText(ctx, title, maxTitleW);
                rightText(ctx, tt, ftY, w);
            }
        }
    }

    // Re-render if pixels become dirty (async capture completed)
    if (env.web.dirty()) {
        env.timer(100);
    }
},

destroy(env) {
    env.cancelTimers();
}

}; // export default
