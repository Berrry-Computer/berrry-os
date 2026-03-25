package com.vibe.os;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Picture;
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
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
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
    private static Picture currentPicture;

    private static final int W = 600;
    private static final int BMP_H = 800; /* max bitmap height */
    private static volatile int viewH = 800; /* effective page/viewport height, settable from JS */

    /* E-ink CSS: B&W, no images, readable text */
    private static final String CSS_PATH = "/sdcard/berry-os/vibe/browser.css";
    private static String injectCssJs = null;

    private static String loadCss() {
        try {
            File f = new File(CSS_PATH);
            if (!f.exists()) return null;
            FileInputStream fis = new FileInputStream(f);
            byte[] buf = new byte[(int) f.length()];
            fis.read(buf);
            fis.close();
            return new String(buf, "UTF-8");
        } catch (Exception e) {
            Log.w("Vibe", "Failed to load browser CSS: " + e.getMessage());
            return null;
        }
    }

    private static String getInjectCssJs() {
        String css = loadCss();
        if (css == null) return null;
        /* Escape for JS string literal */
        css = css.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ").replace("\r", "");
        return "(function(){var s=document.createElement('style');" +
               "s.textContent='" + css + "';" +
               "document.head.appendChild(s);})();";
    }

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
                    String js = getInjectCssJs();
                    if (js != null) view.evaluateJavascript(js, null);
                    /* Update state after CSS settles */
                    handler.postDelayed(() -> finishLoad(view), 300);
                }
            });

            WebSettings s = webView.getSettings();
            s.setJavaScriptEnabled(true);
            s.setUseWideViewPort(true);
            s.setLoadsImagesAutomatically(true);
            s.setBlockNetworkImage(false);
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
        title = view.getTitle() != null ? view.getTitle() : "";
        String u = view.getUrl();
        if (u != null) url = u;
        loading = false;
        ready = true;
        Log.i("Vibe", "WebView finishLoad: pages=" + totalPages + " contentH=" + contentHeight + " scale=" + view.getScale());
        updatePicture();
        doCapture();
        /* Re-check after images load and reflow */
        handler.postDelayed(() -> {
            int oldTotal = totalPages;
            updateContentMetrics(view);
            updatePicture();
            if (totalPages != oldTotal || true) doCapture(); /* always re-capture for images */
        }, 1500);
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

    @SuppressWarnings("deprecation")
    private static void updatePicture() {
        if (webView != null) {
            currentPicture = webView.capturePicture();
            Log.i("Vibe", "WebView picture captured: " + currentPicture.getWidth() + "x" + currentPicture.getHeight());
        }
    }

    private static void doCapture() {
        if (bitmap == null) return;
        int offsetY = curPage * viewH;
        int picW = currentPicture != null ? currentPicture.getWidth() : 0;
        int picH = currentPicture != null ? currentPicture.getHeight() : 0;
        Log.i("Vibe", "doCapture: page=" + curPage + " offsetY=" + offsetY
                + " viewH=" + viewH + " picSize=" + picW + "x" + picH
                + " contentH=" + contentHeight + " totalPages=" + totalPages);
        canvas.drawColor(0xFFFFFFFF);
        if (currentPicture != null) {
            canvas.save();
            canvas.translate(0, -offsetY);
            currentPicture.draw(canvas);
            canvas.restore();
        }
        bitmap.getPixels(pixels, 0, W, 0, 0, W, BMP_H);
        long t0 = SystemClock.elapsedRealtime();
        atkinsonDither(pixels, W, BMP_H);
        Log.i("Vibe", "dither took " + (SystemClock.elapsedRealtime() - t0) + "ms");
        pixelsDirty = true;
    }

    /** Pre-computed sRGB byte → linear float (gamma decode). */
    private static final float[] SRGB_LUT = new float[256];
    /** Pre-computed linear luminance → CIE L* (perceptual lightness) as 0-255. */
    private static final int[] LSTAR_LUT = new int[4096];
    static {
        for (int i = 0; i < 256; i++) {
            float v = i / 255.0f;
            SRGB_LUT[i] = (v <= 0.04045f) ? v / 12.92f
                                           : (float) Math.pow((v + 0.055f) / 1.055f, 2.4f);
        }
        for (int i = 0; i < 4096; i++) {
            float y = i / 4095.0f;
            float l = (y > 0.008856f) ? 116.0f * (float) Math.cbrt(y) - 16.0f
                                       : 903.3f * y;
            LSTAR_LUT[i] = Math.max(0, Math.min(255, (int) (l * 2.55f + 0.5f)));
        }
    }

    /** Perceptual lightness (CIE L*) from sRGB, returned as 0-255. Uses LUTs. */
    private static int perceptualGray(int r, int g, int b) {
        float y = 0.2126f * SRGB_LUT[r] + 0.7152f * SRGB_LUT[g] + 0.0722f * SRGB_LUT[b];
        int idx = (int) (y * 4095.0f + 0.5f);
        if (idx > 4095) idx = 4095;
        return LSTAR_LUT[idx];
    }

    /** Squared color distance between two ARGB pixels. */
    private static int colorDistSq(int c1, int c2) {
        int dr = ((c1 >> 16) & 0xff) - ((c2 >> 16) & 0xff);
        int dg = ((c1 >> 8) & 0xff) - ((c2 >> 8) & 0xff);
        int db = (c1 & 0xff) - (c2 & 0xff);
        return dr * dr + dg * dg + db * db;
    }

    /**
     * Edge-aware Atkinson dithering with perceptual luminance for e-ink.
     * Uses CIE L* for grayscale conversion (better color separation) and
     * detects color edges in RGB space to block error diffusion across
     * object boundaries — preserving edges between differently-colored
     * regions that would otherwise merge into the same gray.
     * Quantizes to 8 levels (0,36,73,...,255).
     */
    private static void atkinsonDither(int[] px, int w, int h) {
        /* Threshold for color edge detection (squared RGB distance).
         * ~3000 catches most meaningful color boundaries while ignoring
         * noise and subtle gradients. */
        final int EDGE_THRESH = 3000;

        int[] lum = new int[w * h];
        for (int i = 0; i < w * h; i++) {
            int c = px[i];
            lum[i] = perceptualGray((c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff);
        }

        for (int y = 0; y < h; y++) {
            for (int x = 0; x < w; x++) {
                int idx = y * w + x;
                int old = Math.max(0, Math.min(255, lum[idx]));
                /* Quantize to nearest of 8 levels: 0,36,73,109,146,182,219,255 */
                int level = (old * 7 + 128) / 255;
                int nw = level * 255 / 7;
                int err = (old - nw) / 8;
                lum[idx] = nw;

                int src = px[idx];
                /* Diffuse error only to neighbors that aren't across a color edge */
                if (x + 1 < w && colorDistSq(src, px[idx + 1]) < EDGE_THRESH)
                    lum[idx + 1] += err;
                if (x + 2 < w && colorDistSq(src, px[idx + 2]) < EDGE_THRESH)
                    lum[idx + 2] += err;
                if (y + 1 < h) {
                    if (x > 0 && colorDistSq(src, px[idx + w - 1]) < EDGE_THRESH)
                        lum[idx + w - 1] += err;
                    if (colorDistSq(src, px[idx + w]) < EDGE_THRESH)
                        lum[idx + w] += err;
                    if (x + 1 < w && colorDistSq(src, px[idx + w + 1]) < EDGE_THRESH)
                        lum[idx + w + 1] += err;
                }
                if (y + 2 < h && colorDistSq(src, px[idx + w + w]) < EDGE_THRESH)
                    lum[idx + w + w] += err;
            }
        }

        for (int i = 0; i < w * h; i++) {
            int v = Math.max(0, Math.min(255, lum[i]));
            px[i] = 0xff000000 | (v << 16) | (v << 8) | v;
        }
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
        /* x,y are in viewport coords; add page offset for document coords */
        final int tapX = x;
        final int tapY = y;
        final int pageOffset = curPage * viewH;
        handler.post(() -> {
            /* Scroll to page position, find element, click it, then scroll back */
            float scale = webView.getScale();
            int cssOffY = (scale > 0) ? (int)(pageOffset / scale) : pageOffset;
            int cssX = (scale > 0) ? (int)(tapX / scale) : tapX;
            int cssY = (scale > 0) ? (int)(tapY / scale) : tapY;
            String js = "(function(){" +
                        "window.scrollTo(0," + cssOffY + ");" +
                        "var e=document.elementFromPoint(" + cssX + "," + cssY + ");" +
                        "window.scrollTo(0,0);" +
                        "if(e){e.click();return e.tagName+(e.href?' '+e.href:'');}return 'none';})()";
            webView.evaluateJavascript(js, (result) -> {
                Log.i("Vibe", "WebView tap: cssX=" + cssX + " cssY=" + cssY + " page=" + curPage + " hit=" + result);
            });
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
