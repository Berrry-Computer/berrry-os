package com.vibe.os;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.PopupWindow;

import java.util.ArrayList;

/**
 * Visible Android WebView overlay for the Browser app.
 *
 * Native canvas draws Browser chrome. This bridge owns WebView tabs and shows
 * only the active tab in a popup window above the native surface.
 */
public class WebViewBridge {
    private static final String TAG = "VibeWebView";
    private static final Object LOCK = new Object();
    private static final int MAX_TABS = 8;

    private static Handler handler;
    private static Activity activity;
    private static PopupWindow popup;
    private static View tabTouchView;
    private static View backTouchView;
    private static View forwardTouchView;
    private static PopupWindow tabTouchPopup;
    private static PopupWindow backTouchPopup;
    private static PopupWindow forwardTouchPopup;
    private static final ArrayList<Tab> tabs = new ArrayList<>();
    private static int nextTabId = 1;
    private static int activeTabId = 0;
    private static boolean visibleRequested = false;
    private static volatile int chromeAction = 0;

    private static volatile int viewH = 1;
    private static volatile int rectX = 0;
    private static volatile int rectY = 0;
    private static volatile int rectW = 1;
    private static volatile int rectH = 1;

    private static class Tab {
        final int id;
        final LimitedWebView view;
        volatile boolean ready;
        volatile boolean loading;
        volatile String title = "";
        volatile String url = "";
        volatile int contentH = 1;
        volatile int scrollY = 0;

        Tab(int id, Activity activity) {
            this.id = id;
            this.view = createWebView(activity, this);
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    public static void init(Activity a) {
        activity = a;
        handler = new Handler(Looper.getMainLooper());
        handler.post(() -> {
            if (getActiveTab() == null) createTabOnUi(null, true);
            ensureChromeTouchViews();
            Log.i(TAG, "Android WebView tab overlay initialized");
        });
    }

    public static void setRect(int x, int y, int w, int h) {
        if (handler == null) return;
        final int fx = Math.max(0, x);
        final int fy = Math.max(0, y);
        final int fw = Math.max(1, w);
        final int fh = Math.max(1, h);
        rectX = fx;
        rectY = fy;
        rectW = fw;
        rectH = fh;
        viewH = fh;
        handler.post(() -> {
            if (popup != null) {
                popup.setWidth(fw);
                popup.setHeight(fh);
                if (popup.isShowing()) popup.update(fx, fy, fw, fh);
            }
            Tab active = getActiveTab();
            if (active != null) updateMetrics(active);
        });
    }

    public static void setViewHeight(int h) {
        if (h > 0) viewH = h;
    }

    public static void show() {
        visibleRequested = true;
        if (handler == null) return;
        handler.post(() -> {
            Tab active = ensureActiveTabOnUi();
            if (active == null) return;
            active.view.setVisibility(View.VISIBLE);
            showPopupOnUi(active);
        });
    }

    public static void hide() {
        visibleRequested = false;
        if (handler == null) return;
        handler.post(() -> {
            if (popup != null && popup.isShowing()) popup.dismiss();
            for (int i = 0; i < tabs.size(); i++) tabs.get(i).view.setVisibility(View.GONE);
            hideChromeTouchViews();
        });
    }

    /** Only http(s) pages (and about:blank) load: never file:, content:,
     *  javascript:, intent: or data: from a widget or from a page's link. */
    static boolean isWebUrl(String u) {
        if (u == null) return false;
        String l = u.trim().toLowerCase(java.util.Locale.ROOT);
        return l.startsWith("http://") || l.startsWith("https://") || l.equals("about:blank");
    }

    public static void loadUrl(String u) {
        if (handler == null || u == null) return;
        if (!isWebUrl(u)) {
            android.util.Log.w("WebViewBridge", "refused non-http(s) load");
            return;
        }
        Tab active = getActiveTab();
        if (active != null) {
            active.loading = true;
            active.ready = false;
            active.url = u;
        }
        handler.post(() -> {
            Tab tab = ensureActiveTabOnUi();
            if (tab == null) return;
            tab.loading = true;
            tab.ready = false;
            tab.url = u;
            tab.view.setVisibility(View.VISIBLE);
            showPopupOnUi(tab);
            tab.view.loadUrl(u);
        });
    }

    public static boolean isReady() {
        Tab tab = getActiveTab();
        return tab != null && tab.ready;
    }

    public static boolean isLoading() {
        Tab tab = getActiveTab();
        return tab != null && tab.loading;
    }

    public static String getTitle() {
        Tab tab = getActiveTab();
        return tab != null && tab.title != null ? tab.title : "";
    }

    public static String getUrl() {
        Tab tab = getActiveTab();
        return tab != null && tab.url != null ? tab.url : "";
    }

    public static int getContentHeight() {
        Tab tab = getActiveTab();
        return Math.max(viewH, tab != null ? tab.contentH : viewH);
    }

    public static int getPage() {
        Tab tab = getActiveTab();
        int step = Math.max(1, viewH / 2);
        return Math.max(0, Math.round((float)(tab != null ? tab.scrollY : 0) / (float)step));
    }

    public static int getTotalPages() {
        int step = Math.max(1, viewH / 2);
        int scrollRange = Math.max(0, getContentHeight() - viewH);
        return Math.max(1, (scrollRange + step - 1) / step + 1);
    }

    public static void scrollToPage(int page) {
        if (handler == null) return;
        final int p = Math.max(0, page);
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab == null) return;
            int step = Math.max(1, tab.view.getHeight() / 2);
            tab.view.scrollTo(0, clampScrollY(tab, p * step));
        });
    }

    public static void scrollByLimited(int dy) {
        if (handler == null) return;
        final int d = dy;
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab == null) return;
            int maxStep = Math.max(1, tab.view.getHeight() / 2);
            int step = Math.max(-maxStep, Math.min(maxStep, d));
            tab.view.scrollTo(0, clampScrollY(tab, tab.view.getScrollY() + step));
        });
    }

    public static void goBack() {
        if (handler == null) return;
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab != null && tab.view.canGoBack()) tab.view.goBack();
        });
    }

    public static void goForward() {
        if (handler == null) return;
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab != null && tab.view.canGoForward()) tab.view.goForward();
        });
    }

    public static void injectJs(String js) {
        if (handler == null || js == null) return;
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab != null) tab.view.evaluateJavascript(js, null);
        });
    }

    public static void tap(int x, int y) {
        if (handler == null) return;
        final int tx = x, ty = y;
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab == null) return;
            long now = android.os.SystemClock.uptimeMillis();
            tab.view.dispatchTouchEvent(MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, tx, ty, 0));
            tab.view.dispatchTouchEvent(MotionEvent.obtain(now, now + 30, MotionEvent.ACTION_UP, tx, ty, 0));
        });
    }

    public static void sendKey(int keysym, int pressed, int modifiers) {
        if (handler == null || pressed == 0) return;
        final int keyCode = keyCodeFromKeysym(keysym);
        if (keyCode == 0) return;
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab != null) tab.view.dispatchKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, keyCode));
        });
    }

    public static void commitText(String text) {
        if (handler == null || text == null) return;
        /* A JSON string literal is a valid JS string literal: quotes,
         * backslashes, newlines and "</" all escaped. */
        final String safe = org.json.JSONObject.quote(text);
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab == null) return;
            tab.view.evaluateJavascript(
                "(function(t){var e=document.activeElement;if(!e)return;" +
                "if('value' in e){var s=e.selectionStart||0;var v=e.value||'';" +
                "e.value=v.slice(0,s)+t+v.slice(s);e.selectionStart=e.selectionEnd=s+t.length;" +
                "e.dispatchEvent(new Event('input',{bubbles:true}));}})(" + safe + ");",
                null);
        });
    }

    public static void deleteSurrounding(int count) {
        if (handler == null) return;
        final int n = Math.max(1, count);
        handler.post(() -> {
            Tab tab = getActiveTab();
            if (tab == null) return;
            tab.view.evaluateJavascript(
                "(function(n){var e=document.activeElement;if(!e||!('value' in e))return;" +
                "var s=e.selectionStart||0;var v=e.value||'';e.value=v.slice(0,Math.max(0,s-n))+v.slice(s);" +
                "e.selectionStart=e.selectionEnd=Math.max(0,s-n);e.dispatchEvent(new Event('input',{bubbles:true}));})(" + n + ");",
                null);
        });
    }

    public static int createTab(String u) {
        final int id;
        synchronized (LOCK) {
            if (tabs.size() >= MAX_TABS) return tabs.get(tabs.size() - 1).id;
            id = nextTabId++;
        }
        if (handler != null) handler.post(() -> {
            Tab tab = createTabOnUiWithId(id, u, false);
            if (isWebUrl(u)) tab.view.loadUrl(u);
        });
        return id;
    }

    public static void switchTab(int id) {
        if (handler == null) return;
        handler.post(() -> switchTabOnUi(id));
    }

    public static void closeTab(int id) {
        if (handler == null) return;
        handler.post(() -> closeTabOnUi(id));
    }

    public static int getActiveTabId() { return activeTabId; }

    public static int getTabCount() {
        synchronized (LOCK) { return tabs.size(); }
    }

    public static int getTabIdAt(int index) {
        synchronized (LOCK) {
            return index >= 0 && index < tabs.size() ? tabs.get(index).id : 0;
        }
    }

    public static String getTabTitleAt(int index) {
        synchronized (LOCK) {
            if (index < 0 || index >= tabs.size()) return "";
            String t = tabs.get(index).title;
            return t != null ? t : "";
        }
    }

    public static String getTabUrlAt(int index) {
        synchronized (LOCK) {
            if (index < 0 || index >= tabs.size()) return "";
            String u = tabs.get(index).url;
            return u != null ? u : "";
        }
    }

    public static boolean isTabLoadingAt(int index) {
        synchronized (LOCK) {
            return index >= 0 && index < tabs.size() && tabs.get(index).loading;
        }
    }

    public static void setChromeRects(int tabX, int tabY, int tabW, int tabH,
                                      int backX, int backY, int backW, int backH,
                                      int fwdX, int fwdY, int fwdW, int fwdH) {
        if (handler == null) return;
        handler.post(() -> {
            ensureChromeTouchViews();
            placeChromeTouchView(tabTouchView, tabX, tabY, tabW, tabH);
            placeChromeTouchView(backTouchView, backX, backY, backW, backH);
            placeChromeTouchView(forwardTouchView, fwdX, fwdY, fwdW, fwdH);
        });
    }

    public static int consumeChromeAction() {
        int action = chromeAction;
        chromeAction = 0;
        return action;
    }

    public static void destroy() {
        if (handler == null) return;
        handler.post(() -> {
            if (popup != null && popup.isShowing()) popup.dismiss();
            hideChromeTouchViews();
            synchronized (LOCK) {
                for (int i = 0; i < tabs.size(); i++) tabs.get(i).view.destroy();
                tabs.clear();
                activeTabId = 0;
            }
            popup = null;
            tabTouchView = null;
            backTouchView = null;
            forwardTouchView = null;
            tabTouchPopup = null;
            backTouchPopup = null;
            forwardTouchPopup = null;
            visibleRequested = false;
        });
    }

    /** UI thread (VibeNativeActivity.setScreenBackground): the live tabs follow. */
    static void setBackground(int argb) {
        for (int i = 0; i < tabs.size(); i++) tabs.get(i).view.setBackgroundColor(argb);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private static LimitedWebView createWebView(Activity a, Tab tab) {
        LimitedWebView view = new LimitedWebView(a, tab);
        // Before its page paints (and on a page with no background of its
        // own) a web view shows the screen's background, not a raw white.
        view.setBackgroundColor(VibeNativeActivity.screenBackground);
        view.setVisibility(View.GONE);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);
        view.setOverScrollMode(View.OVER_SCROLL_NEVER);
        view.setVerticalScrollBarEnabled(false);
        view.setHorizontalScrollBarEnabled(false);

        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(false);
        s.setLoadsImagesAutomatically(true);
        s.setBlockNetworkImage(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);

        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // true cancels: a page can't navigate the tab to file:, intent: etc.
                return !isWebUrl(request.getUrl() != null ? request.getUrl().toString() : null);
            }

            @Override
            public void onPageStarted(WebView view, String pageUrl, android.graphics.Bitmap favicon) {
                tab.loading = true;
                tab.ready = false;
                if (pageUrl != null) tab.url = pageUrl;
            }

            @Override
            public void onPageFinished(WebView view, String pageUrl) {
                tab.title = view.getTitle() != null ? view.getTitle() : "";
                if (pageUrl != null) tab.url = pageUrl;
                updateMetrics(tab);
                tab.loading = false;
                tab.ready = true;
            }
        });
        return view;
    }

    /**
     * Is this the e-ink panel?
     *
     * A dark site is the worst thing an e-ink panel can be asked to show: it
     * inverts the panel's natural state, so nearly every pixel flips on every
     * update -- the slowest and most ghost-prone refresh there is. When the
     * device follows a dark system theme, sites serve their dark stylesheet,
     * so on e-ink we lie to them about the theme (see LimitedWebView's ctor).
     *
     * The panel test is the same one _stdlib.js uses (uiIsMinimalPhone): the
     * 600x800 display is the one e-ink device we target, and no fast colour
     * phone is anywhere near that resolution.
     */
    private static boolean isEinkPanel(android.content.Context c) {
        if (c == null) return false;
        android.util.DisplayMetrics dm = c.getResources().getDisplayMetrics();
        int w = Math.min(dm.widthPixels, dm.heightPixels);
        int h = Math.max(dm.widthPixels, dm.heightPixels);
        return w == 600 && h == 800;
    }

    /** Context whose uiMode says "not night", so pages render light on e-ink. */
    private static android.content.Context lightContextForEink(Activity a) {
        if (a == null || !isEinkPanel(a)) return a;
        android.content.res.Configuration cfg =
            new android.content.res.Configuration(a.getResources().getConfiguration());
        cfg.uiMode = (cfg.uiMode & ~android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                   | android.content.res.Configuration.UI_MODE_NIGHT_NO;
        try {
            return a.createConfigurationContext(cfg);
        } catch (Throwable t) {
            Log.i(TAG, "light context unavailable: " + t);
            return a;
        }
    }

    private static Tab createTabOnUi(String u, boolean makeActive) {
        int id;
        synchronized (LOCK) { id = nextTabId++; }
        return createTabOnUiWithId(id, u, makeActive);
    }

    private static Tab createTabOnUiWithId(int id, String u, boolean makeActive) {
        Tab tab;
        synchronized (LOCK) {
            if (tabs.size() >= MAX_TABS) return tabs.get(tabs.size() - 1);
            tab = new Tab(id, activity);
            if (u != null) tab.url = u;
            tabs.add(tab);
            if (makeActive || activeTabId == 0) activeTabId = id;
            if (id >= nextTabId) nextTabId = id + 1;
        }
        if (activeTabId == id) switchTabOnUi(id);
        return tab;
    }

    private static Tab ensureActiveTabOnUi() {
        Tab tab = getActiveTab();
        if (tab == null && activity != null) tab = createTabOnUi(null, true);
        return tab;
    }

    private static void switchTabOnUi(int id) {
        Tab next = findTab(id);
        if (next == null) return;
        Tab old = getActiveTab();
        if (old != null && old.id != id) old.view.setVisibility(View.GONE);
        activeTabId = id;
        if (popup != null && popup.isShowing()) popup.dismiss();
        next.view.setVisibility(visibleRequested ? View.VISIBLE : View.GONE);
        if (visibleRequested) showPopupOnUi(next);
        updateMetrics(next);
    }

    private static void closeTabOnUi(int id) {
        Tab closing = findTab(id);
        if (closing == null) return;
        int nextActive = 0;
        synchronized (LOCK) {
            int idx = tabs.indexOf(closing);
            if (closing.id == activeTabId && tabs.size() > 1) {
                int nextIdx = idx > 0 ? idx - 1 : 1;
                nextActive = tabs.get(nextIdx).id;
            }
            tabs.remove(closing);
            if (tabs.isEmpty()) activeTabId = 0;
        }
        if (popup != null && popup.isShowing() && closing.id == activeTabId) popup.dismiss();
        closing.view.destroy();
        if (nextActive != 0) switchTabOnUi(nextActive);
        else if (getActiveTab() == null) createTabOnUi(null, true);
    }

    private static Tab findTab(int id) {
        synchronized (LOCK) {
            for (int i = 0; i < tabs.size(); i++) {
                Tab tab = tabs.get(i);
                if (tab.id == id) return tab;
            }
        }
        return null;
    }

    private static Tab getActiveTab() {
        return findTab(activeTabId);
    }

    private static int clampScrollY(Tab tab, int y) {
        if (tab == null) return 0;
        int range = Math.max(0, (int)(tab.view.getContentHeight() * tab.view.getScale()) - tab.view.getHeight());
        return Math.max(0, Math.min(range, y));
    }

    private static void updateMetrics(Tab tab) {
        if (tab == null) return;
        int h = tab.view.getHeight();
        if (h > 0) viewH = h;
        tab.scrollY = tab.view.getScrollY();
        tab.contentH = Math.max(viewH, (int)(tab.view.getContentHeight() * tab.view.getScale()));
    }

    private static void showPopupOnUi(Tab tab) {
        if (activity == null || tab == null) return;
        if (popup == null) {
            popup = new PopupWindow(tab.view, rectW, rectH, false);
            configurePopup(popup);
        } else {
            popup.setContentView(tab.view);
            popup.setWidth(rectW);
            popup.setHeight(rectH);
            configurePopup(popup);
        }
        View anchor = activity.getWindow().getDecorView();
        if (popup.isShowing()) {
            popup.update(rectX, rectY, rectW, rectH);
        } else {
            popup.showAtLocation(anchor, Gravity.TOP | Gravity.LEFT, rectX, rectY);
        }
    }

    private static void ensureChromeTouchViews() {
        if (activity == null || tabTouchView != null) return;
        tabTouchView = makeChromeTouchView(1);
        backTouchView = makeChromeTouchView(2);
        forwardTouchView = makeChromeTouchView(3);
        tabTouchPopup = makeChromeTouchPopup(tabTouchView);
        backTouchPopup = makeChromeTouchPopup(backTouchView);
        forwardTouchPopup = makeChromeTouchPopup(forwardTouchView);
    }

    private static View makeChromeTouchView(final int action) {
        View v = new View(activity);
        v.setBackgroundColor(Color.TRANSPARENT);
        v.setClickable(true);
        v.setOnTouchListener((view, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                chromeAction = action;
            }
            return true;
        });
        v.setVisibility(View.GONE);
        return v;
    }

    private static PopupWindow makeChromeTouchPopup(View view) {
        PopupWindow p = new PopupWindow(view, 1, 1, false);
        p.setTouchable(true);
        p.setOutsideTouchable(false);
        p.setFocusable(false);
        p.setClippingEnabled(false);
        p.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) p.setTouchModal(false); // API 29
        return p;
    }

    private static void placeChromeTouchView(View view, int x, int y, int w, int h) {
        if (view == null) return;
        PopupWindow p = chromePopupForView(view);
        if (p == null) return;
        if (w <= 0 || h <= 0 || !visibleRequested) {
            view.setVisibility(View.GONE);
            if (p.isShowing()) p.dismiss();
            return;
        }
        int px = Math.max(0, x);
        int py = Math.max(0, y);
        int pw = Math.max(1, w);
        int ph = Math.max(1, h);
        p.setWidth(pw);
        p.setHeight(ph);
        view.setVisibility(View.VISIBLE);
        View anchor = activity.getWindow().getDecorView();
        if (p.isShowing()) {
            p.update(px, py, pw, ph);
        } else {
            p.showAtLocation(anchor, Gravity.TOP | Gravity.LEFT, px, py);
        }
    }

    private static void hideChromeTouchViews() {
        if (tabTouchView != null) tabTouchView.setVisibility(View.GONE);
        if (backTouchView != null) backTouchView.setVisibility(View.GONE);
        if (forwardTouchView != null) forwardTouchView.setVisibility(View.GONE);
        if (tabTouchPopup != null && tabTouchPopup.isShowing()) tabTouchPopup.dismiss();
        if (backTouchPopup != null && backTouchPopup.isShowing()) backTouchPopup.dismiss();
        if (forwardTouchPopup != null && forwardTouchPopup.isShowing()) forwardTouchPopup.dismiss();
    }

    private static PopupWindow chromePopupForView(View view) {
        if (view == tabTouchView) return tabTouchPopup;
        if (view == backTouchView) return backTouchPopup;
        if (view == forwardTouchView) return forwardTouchPopup;
        return null;
    }

    private static void configurePopup(PopupWindow p) {
        p.setTouchable(true);
        p.setOutsideTouchable(true);
        p.setFocusable(false);
        p.setClippingEnabled(false);
        p.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) p.setTouchModal(false); // API 29
    }

    private static int keyCodeFromKeysym(int keysym) {
        switch (keysym) {
            case 0xff08: return KeyEvent.KEYCODE_DEL;
            case 0xff09: return KeyEvent.KEYCODE_TAB;
            case 0xff0d: return KeyEvent.KEYCODE_ENTER;
            case 0xff1b: return KeyEvent.KEYCODE_ESCAPE;
            case 0xff51: return KeyEvent.KEYCODE_DPAD_LEFT;
            case 0xff52: return KeyEvent.KEYCODE_DPAD_UP;
            case 0xff53: return KeyEvent.KEYCODE_DPAD_RIGHT;
            case 0xff54: return KeyEvent.KEYCODE_DPAD_DOWN;
            default: return 0;
        }
    }

    private static class LimitedWebView extends WebView {
        private final Tab tab;
        private float downX;
        private float downY;
        private long downTime;

        LimitedWebView(Activity activity, Tab tab) {
            // A WebView reports prefers-color-scheme from its CONTEXT's uiMode,
            // not from any setting -- which is why setForceDark (removed from
            // recent WebView builds anyway) changed nothing here. Handing it a
            // context pinned to night-no is what actually makes sites serve
            // their light stylesheet. Only on e-ink; colour phones follow the
            // system theme.
            super(lightContextForEink(activity));
            this.tab = tab;
        }

        @Override
        public boolean onTouchEvent(MotionEvent event) {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downX = event.getX();
                    downY = event.getY();
                    downTime = event.getEventTime();
                    super.onTouchEvent(event);
                    return true;
                case MotionEvent.ACTION_MOVE:
                    return true;
                case MotionEvent.ACTION_UP: {
                    float dx = event.getX() - downX;
                    float dy = event.getY() - downY;
                    if (Math.abs(dy) > 36 && Math.abs(dy) > Math.abs(dx)) {
                        int step = Math.max(1, getHeight() / 2);
                        scrollTo(0, clampScrollY(tab, getScrollY() + (dy < 0 ? step : -step)));
                        return true;
                    }
                    MotionEvent cancel = MotionEvent.obtain(downTime, event.getEventTime(),
                            MotionEvent.ACTION_CANCEL, downX, downY, 0);
                    super.onTouchEvent(cancel);
                    cancel.recycle();
                    long now = android.os.SystemClock.uptimeMillis();
                    MotionEvent d = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, event.getX(), event.getY(), 0);
                    MotionEvent u = MotionEvent.obtain(now, now + 30, MotionEvent.ACTION_UP, event.getX(), event.getY(), 0);
                    super.onTouchEvent(d);
                    super.onTouchEvent(u);
                    d.recycle();
                    u.recycle();
                    return true;
                }
                default:
                    return super.onTouchEvent(event);
            }
        }

        @Override
        protected void onScrollChanged(int l, int t, int oldl, int oldt) {
            super.onScrollChanged(l, t, oldl, oldt);
            updateMetrics(tab);
        }
    }
}
