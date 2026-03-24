package com.vibe.os;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.util.Log;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Offscreen WebView for e-ink rendering. All ops run on UI thread.
 * Called from webview.c via JNI.
 */
public class WebViewBridge {
    private static Handler handler;
    private static WebView webView;
    private static Bitmap bitmap;
    private static Canvas canvas;
    private static int[] pixels;

    private static volatile boolean ready;
    private static volatile boolean loading;
    private static volatile boolean pixelsDirty;
    private static volatile int contentHeight;
    private static volatile int curPage;
    private static volatile int totalPages;
    private static volatile String title = "";
    private static volatile String url = "";

    private static final int W = 600;
    private static final int BMP_H = 800; /* max bitmap height */
    private static volatile int viewH = 800; /* effective page/viewport height, settable from JS */

    /* E-ink CSS: B&W, no images, readable text */
    private static final String EINK_CSS =
        "*, *::before, *::after { " +
        "  color: #000 !important; " +
        "  background: #fff !important; " +
        "  background-image: none !important; " +
        "  box-shadow: none !important; " +
        "  text-shadow: none !important; " +
        "  border-color: #000 !important; " +
        "  -webkit-filter: none !important; filter: none !important; " +
        "} " +
        "img, video, svg, iframe, canvas { display: none !important; } " +
        "body { font-size: 18px !important; line-height: 1.5 !important; " +
        "  margin: 12px !important; padding: 0 !important; } " +
        "a { text-decoration: underline !important; } ";

    private static final String INJECT_CSS_JS =
        "(function(){var s=document.createElement('style');" +
        "s.textContent='" + EINK_CSS.replace("'", "\\'") + "';" +
        "document.head.appendChild(s);})();";

    public static void init(Activity activity) {
        handler = new Handler(Looper.getMainLooper());
        CountDownLatch latch = new CountDownLatch(1);
        handler.post(() -> {
            WebView.enableSlowWholeDocumentDraw();
            webView = new WebView(activity);
            webView.setLayerType(View.LAYER_TYPE_SOFTWARE, null);

            /* Keep all navigation inside our WebView */
            webView.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    return false; /* stay in our WebView */
                }
                @Override
                public void onPageFinished(WebView view, String pageUrl) {
                    /* Inject e-ink CSS */
                    view.evaluateJavascript(INJECT_CSS_JS, null);
                    /* Update state after CSS settles */
                    handler.postDelayed(() -> finishLoad(view), 300);
                }
            });

            WebSettings s = webView.getSettings();
            s.setJavaScriptEnabled(true);
            s.setUseWideViewPort(true);
            s.setLoadsImagesAutomatically(false); /* no images for e-ink */
            s.setBlockNetworkImage(true);
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

            int wSpec = View.MeasureSpec.makeMeasureSpec(W, View.MeasureSpec.EXACTLY);
            int hSpec = View.MeasureSpec.makeMeasureSpec(BMP_H, View.MeasureSpec.EXACTLY);
            webView.measure(wSpec, hSpec);
            webView.layout(0, 0, W, BMP_H);

            bitmap = Bitmap.createBitmap(W, BMP_H, Bitmap.Config.ARGB_8888);
            canvas = new Canvas(bitmap);
            pixels = new int[W * BMP_H];

            latch.countDown();
        });
        try { latch.await(5, TimeUnit.SECONDS); } catch (Exception e) {}
    }

    private static void finishLoad(WebView view) {
        updateContentMetrics(view);
        /* Re-layout WebView to full content height so draw() renders everything */
        relayoutToFullHeight(view);
        title = view.getTitle() != null ? view.getTitle() : "";
        String u = view.getUrl();
        if (u != null) url = u;
        loading = false;
        ready = true;
        Log.i("Vibe", "WebView finishLoad: pages=" + totalPages + " contentH=" + contentHeight + " scale=" + view.getScale() + " cssH=" + view.getContentHeight());
        doCapture();
        /* Re-check content height after reflow */
        handler.postDelayed(() -> {
            int oldTotal = totalPages;
            updateContentMetrics(view);
            if (totalPages != oldTotal) {
                relayoutToFullHeight(view);
                doCapture();
            }
        }, 800);
    }

    private static void relayoutToFullHeight(WebView view) {
        int fullH = contentHeight > viewH ? contentHeight : viewH;
        int wSpec = View.MeasureSpec.makeMeasureSpec(W, View.MeasureSpec.EXACTLY);
        int hSpec = View.MeasureSpec.makeMeasureSpec(fullH, View.MeasureSpec.EXACTLY);
        view.measure(wSpec, hSpec);
        view.layout(0, 0, W, fullH);
        Log.i("Vibe", "WebView relayout to full height: " + fullH);
    }

    private static void updateContentMetrics(WebView view) {
        /* getContentHeight() returns dp/CSS pixels; scale to view pixels */
        float scale = view.getScale();
        int ch = (int)(view.getContentHeight() * scale);
        if (ch < viewH) ch = viewH;
        contentHeight = ch;
        totalPages = (ch + viewH - 1) / viewH;
    }

    public static void setViewHeight(int h) {
        if (h > 0 && h <= BMP_H) viewH = h;
    }

    public static void loadUrl(String u) {
        if (handler == null || webView == null) return;
        loading = true;
        ready = false;
        curPage = 0;
        url = u;
        handler.post(() -> webView.loadUrl(u));
    }

    public static boolean isReady() { return ready; }
    public static boolean isLoading() { return loading; }
    public static int getPage() { return curPage; }
    public static int getTotalPages() { return totalPages; }
    public static String getTitle() { return title != null ? title : ""; }
    public static String getUrl() { return url != null ? url : ""; }
    public static boolean isPixelsDirty() { return pixelsDirty; }
    public static void clearPixelsDirty() { pixelsDirty = false; }
    public static int[] getPixels() { return pixels; }

    public static void scrollToPage(int page) {
        if (handler == null || webView == null) return;
        if (page < 0) page = 0;
        if (page >= totalPages) page = totalPages - 1;
        if (page < 0) page = 0;
        curPage = page;
        handler.post(() -> doCapture());
    }

    public static void capture() {
        if (handler == null) return;
        handler.post(() -> doCapture());
    }

    private static void doCapture() {
        if (webView == null || bitmap == null) return;
        int offsetY = curPage * viewH;
        Log.i("Vibe", "WebView doCapture: page=" + curPage + " offsetY=" + offsetY);
        /* Clear bitmap, then draw WebView translated so the current page aligns with bitmap top */
        canvas.drawColor(0xFFFFFFFF);
        canvas.save();
        canvas.translate(0, -offsetY);
        webView.draw(canvas);
        canvas.restore();
        bitmap.getPixels(pixels, 0, W, 0, 0, W, BMP_H);
        pixelsDirty = true;
    }

    public static void goBack() {
        if (handler == null || webView == null) return;
        handler.post(() -> {
            if (webView.canGoBack()) {
                webView.goBack();
                loading = true;
                ready = false;
                /* Timeout: if onPageFinished never fires, recover */
                handler.postDelayed(() -> { if (loading) finishLoad(webView); }, 10000);
            }
        });
    }

    public static void goForward() {
        if (handler == null || webView == null) return;
        handler.post(() -> {
            if (webView.canGoForward()) {
                webView.goForward();
                loading = true;
                ready = false;
                handler.postDelayed(() -> { if (loading) finishLoad(webView); }, 10000);
            }
        });
    }

    public static void tap(int x, int y) {
        if (handler == null || webView == null) return;
        /* x,y are in content viewport coords; add page offset for full document coords */
        final int tapX = x;
        final int tapY = y + curPage * viewH;
        handler.post(() -> {
            long now = SystemClock.uptimeMillis();
            MotionEvent down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, tapX, tapY, 0);
            MotionEvent up = MotionEvent.obtain(now, now + 50, MotionEvent.ACTION_UP, tapX, tapY, 0);
            webView.dispatchTouchEvent(down);
            webView.dispatchTouchEvent(up);
            down.recycle();
            up.recycle();
            Log.i("Vibe", "WebView tap: x=" + tapX + " y=" + tapY + " page=" + curPage);
            /* Re-capture after potential navigation */
            handler.postDelayed(() -> {
                if (!loading) doCapture();
            }, 500);
        });
    }

    public static void injectJs(String js) {
        if (handler == null || webView == null) return;
        handler.post(() -> webView.evaluateJavascript(js, null));
    }

    public static void destroy() {
        if (handler == null) return;
        handler.post(() -> {
            if (webView != null) { webView.destroy(); webView = null; }
            bitmap = null; canvas = null; pixels = null;
            ready = false; loading = false;
        });
    }
}
