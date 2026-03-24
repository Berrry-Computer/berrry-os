package com.vibe.os;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.WebView;
import android.webkit.WebSettings;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Thin Java bridge for WebView — all WebView operations run on the UI thread.
 * Called from webview.c via JNI static methods.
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
    private static final int H = 800;

    /** Create WebView on UI thread. Blocks until done. */
    public static void init(Activity activity) {
        handler = new Handler(Looper.getMainLooper());
        CountDownLatch latch = new CountDownLatch(1);
        handler.post(() -> {
            WebView.enableSlowWholeDocumentDraw();
            webView = new WebView(activity);
            webView.setLayerType(View.LAYER_TYPE_SOFTWARE, null);

            WebSettings s = webView.getSettings();
            s.setJavaScriptEnabled(true);
            s.setUseWideViewPort(true);
            s.setLoadsImagesAutomatically(true);
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

            /* Layout at 600x800 */
            int wSpec = View.MeasureSpec.makeMeasureSpec(W, View.MeasureSpec.EXACTLY);
            int hSpec = View.MeasureSpec.makeMeasureSpec(H, View.MeasureSpec.EXACTLY);
            webView.measure(wSpec, hSpec);
            webView.layout(0, 0, W, H);

            bitmap = Bitmap.createBitmap(W, H, Bitmap.Config.ARGB_8888);
            canvas = new Canvas(bitmap);
            pixels = new int[W * H];

            latch.countDown();
        });
        try { latch.await(5, TimeUnit.SECONDS); } catch (Exception e) {}
    }

    public static void loadUrl(String u) {
        if (handler == null || webView == null) return;
        loading = true;
        ready = false;
        curPage = 0;
        url = u;
        handler.post(() -> webView.loadUrl(u));
        /* Poll progress on UI thread */
        pollProgress();
    }

    private static void pollProgress() {
        handler.postDelayed(() -> {
            if (webView == null) return;
            int progress = webView.getProgress();
            if (progress >= 100) {
                int ch = (int)(webView.getContentHeight() * webView.getScale());
                if (ch < H) ch = H;
                contentHeight = ch;
                totalPages = (ch + H - 1) / H;
                title = webView.getTitle() != null ? webView.getTitle() : "";
                String u2 = webView.getUrl();
                if (u2 != null) url = u2;
                loading = false;
                ready = true;
                capture();
            } else {
                pollProgress();
            }
        }, 200);
    }

    public static boolean isReady() { return ready; }
    public static boolean isLoading() { return loading; }
    public static int getPage() { return curPage; }
    public static int getTotalPages() { return totalPages; }
    public static String getTitle() { return title != null ? title : ""; }
    public static String getUrl() { return url != null ? url : ""; }
    public static boolean isPixelsDirty() { return pixelsDirty; }
    public static void clearPixelsDirty() { pixelsDirty = false; }

    /** Get ARGB pixel array (caller converts to ABGR in C) */
    public static int[] getPixels() { return pixels; }

    public static void scrollToPage(int page) {
        if (handler == null || webView == null) return;
        if (page < 0) page = 0;
        if (page >= totalPages) page = totalPages - 1;
        if (page < 0) page = 0;
        curPage = page;
        final int scrollY = page * H;
        handler.post(() -> {
            webView.scrollTo(0, scrollY);
            /* Capture after scroll settles */
            handler.postDelayed(() -> capture(), 100);
        });
    }

    public static void capture() {
        if (handler == null) return;
        handler.post(() -> {
            if (webView == null || bitmap == null) return;
            webView.draw(canvas);
            bitmap.getPixels(pixels, 0, W, 0, 0, W, H);
            pixelsDirty = true;
        });
    }

    public static void goBack() {
        if (handler == null || webView == null) return;
        handler.post(() -> {
            if (webView.canGoBack()) {
                webView.goBack();
                loading = true;
                ready = false;
                pollProgress();
            }
        });
    }

    public static void goForward() {
        if (handler == null || webView == null) return;
        handler.post(() -> {
            webView.goForward();
            loading = true;
            ready = false;
            pollProgress();
        });
    }

    public static void injectJs(String js) {
        if (handler == null || webView == null) return;
        handler.post(() -> webView.evaluateJavascript(js, null));
    }

    public static void destroy() {
        if (handler == null) return;
        handler.post(() -> {
            if (webView != null) {
                webView.destroy();
                webView = null;
            }
            bitmap = null;
            canvas = null;
            pixels = null;
            ready = false;
            loading = false;
        });
    }
}
