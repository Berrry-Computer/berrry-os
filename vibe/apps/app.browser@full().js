// Browser — headless WebView rendered page-by-page for e-ink
// Uses env.web.* API (offscreen WebView → pixel buffer → framebuffer)

const HEADER_H = 44;
const FOOTER_H = 36;
const CONTENT_Y = HEADER_H;
const CONTENT_H = 800 - HEADER_H - FOOTER_H;

export function init(env) {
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
}

export function render(ctx, env) {
    const s = env.state;
    const w = env.w;

    ctx.clear('#ffffff');

    // Handle back navigation
    if (handleBack(env)) return;

    const ready = env.web.ready();
    const loading = env.web.loading();
    const pageInfo = env.web.page();

    // ---- Input handling ----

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
    } else {
        // Navigation mode
        if (env.input.key === 'ArrowRight' || env.input.key === 'ArrowDown') {
            if (pageInfo.current < pageInfo.total - 1) {
                env.web.scroll(pageInfo.current + 1);
            }
        } else if (env.input.key === 'ArrowLeft' || env.input.key === 'ArrowUp') {
            if (pageInfo.current > 0) {
                env.web.scroll(pageInfo.current - 1);
            }
        } else if (env.input.swipe && env.input.swipe.active) {
            if (env.input.swipe.dir === 'left') {
                env.web.forward();
            } else if (env.input.swipe.dir === 'right') {
                env.web.back();
            }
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
        env.web.back();
    } else if (env.input.hit === 'web_fwd') {
        env.web.forward();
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
    ctx.setFont(FONT.small);

    // Back button
    env.hitZone(0, 0, 40, HEADER_H, 'back_btn');
    ctx.fillText('\u2190', 12, 28);

    // URL bar
    const urlX = 44;
    const urlW = w - 44 - 4;
    ctx.strokeRect(urlX, 8, urlW, 28);
    env.hitZone(urlX, 4, urlW, 36, 'url_bar');

    if (s.typing) {
        // Show input with cursor
        ctx.setFont(FONT.small);
        const display = s.input_text || '';
        ctx.clip(urlX + 4, 8, urlW - 8, 28);
        ctx.fillText(display, urlX + 6, 28);
        // Draw cursor
        const before = display.slice(0, s.cursor);
        const cursorX = urlX + 6 + ctx.measureText(before).width;
        ctx.fillRect(cursorX, 12, 1, 20);
        ctx.unclip();
    } else {
        // Show current URL or placeholder
        ctx.setFont(FONT.small);
        const displayUrl = s.url || 'Enter URL or search...';
        ctx.clip(urlX + 4, 8, urlW - 8, 28);
        if (!s.url) ctx.setAlpha(0.4);
        ctx.fillText(displayUrl, urlX + 6, 28);
        if (!s.url) ctx.setAlpha(1.0);
        ctx.unclip();
    }

    // Header rule
    ctx.setColor('#000000');
    ctx.fillRect(0, HEADER_H - RULE, w, RULE);

    // ---- Draw content ----
    if (loading) {
        ctx.setFont(FONT.body);
        centerText(ctx, 'Loading...', CONTENT_Y + CONTENT_H / 2, w);
        env.timer(200);
    } else if (ready) {
        // Blit WebView pixels
        env.web.draw(0, CONTENT_Y, w, CONTENT_H);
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

    // ---- Draw footer ----
    const footerY = 800 - FOOTER_H;
    ctx.setColor('#000000');
    ctx.fillRect(0, footerY, w, RULE);

    if (ready || loading) {
        ctx.setFont(FONT.small);

        // Web back/forward
        env.hitZone(0, footerY, 50, FOOTER_H, 'web_back');
        ctx.fillText('\u25C0', 16, footerY + 24);

        env.hitZone(50, footerY, 50, FOOTER_H, 'web_fwd');
        ctx.fillText('\u25B6', 66, footerY + 24);

        // Page navigation
        const pageStr = (pageInfo.current + 1) + '/' + pageInfo.total;
        centerText(ctx, pageStr, footerY + 24, w);

        // Prev/next page buttons
        env.hitZone(w / 2 - 80, footerY, 40, FOOTER_H, 'prev_page');
        ctx.fillText('\u2039', w / 2 - 70, footerY + 26);

        env.hitZone(w / 2 + 40, footerY, 40, FOOTER_H, 'next_page');
        ctx.fillText('\u203A', w / 2 + 50, footerY + 26);

        // Title (right side)
        const title = env.web.title();
        if (title) {
            ctx.setFont(FONT.small);
            const tt = truncateText(ctx, title, w / 2 - 20);
            rightText(ctx, tt, footerY + 24, w);
        }
    }

    // Re-render if pixels become dirty (async capture completed)
    if (env.web.dirty()) {
        env.timer(100);
    }
}

export function destroy(env) {
    env.cancelTimers();
}
