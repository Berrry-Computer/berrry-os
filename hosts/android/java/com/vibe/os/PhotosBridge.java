package com.vibe.os;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Log;
import android.util.Size;
import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/*
 * The device photo library for os/lib/_photos.js on Android: MediaStore.Images.
 * The lib calls these through env.jni.callStatic, each on its own JNI worker
 * thread (never the JS or UI thread), and gets JSON or a path back. Same
 * contract as the iOS env.photos (hosts/ios/PhotosProvider.m):
 *
 *   status(ctx)                    authorized | notDetermined | denied
 *   request(activity)              the system prompt; blocks this worker
 *                                  until the answer, returns status
 *   albums(ctx)                    [{id, title, count, kind}]: 'recents'
 *                                  first, then one per BUCKET_DISPLAY_NAME
 *   assets(ctx, album, off, n)     {total, items:[{id, ts, w, h}]} newest first
 *   thumbs(ctx, "id,id,..", px)    {id: jpeg path}: loadThumbnail on API 29+,
 *                                  a sampled decode on 27-28
 *   image(ctx, id, px)             a view-size JPEG path
 *   export(ctx, id, dir)           the original file copied into dir
 *   save(ctx, path)                a MediaStore insert (Pictures/Berrry)
 *
 * Paths are JPEGs in <cache>/berrry-photos, drawn with env.image. A failure
 * from image/export/save comes back as "!message".
 *
 * Permission: READ_MEDIA_IMAGES on API 33+ for an app targeting 33+, else
 * READ_EXTERNAL_STORAGE (this APK targets 28, where Android 13+ maps that one
 * to the photos prompt). All-files access counts as granted.
 */
public final class PhotosBridge {
    private static final String TAG = "VibePhotos";
    static final int REQ_PHOTOS = 7301;
    private static final Object DECODE_LOCK = new Object();   /* one big bitmap at a time */
    private static volatile CountDownLatch sAsk;

    private PhotosBridge() {}

    private static String permission(Context c) {
        if (Build.VERSION.SDK_INT >= 33 && c.getApplicationInfo().targetSdkVersion >= 33)
            return "android.permission.READ_MEDIA_IMAGES";
        return android.Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    private static boolean granted(Context c) {
        if (Build.VERSION.SDK_INT >= 30) {
            try { if (Environment.isExternalStorageManager()) return true; } catch (Throwable t) { }
        }
        return c.checkSelfPermission(permission(c)) == PackageManager.PERMISSION_GRANTED;
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("berrry-photos", Context.MODE_PRIVATE);
    }

    public static String status(Context c) {
        try {
            if (granted(c)) return "authorized";
            if (!prefs(c).getBoolean("asked", false)) return "notDetermined";
            /* Asked before, and Android would no longer show the prompt. */
            if (c instanceof Activity && !((Activity) c).shouldShowRequestPermissionRationale(permission(c)))
                return "denied";
            return "notDetermined";
        } catch (Throwable t) {
            Log.w(TAG, "status failed", t);
            return "denied";
        }
    }

    /** Worker thread. The prompt, or the app's Settings page once Android stopped showing it. */
    public static String request(final Activity a) {
        String st = status(a);
        if ("authorized".equals(st)) return st;
        if ("denied".equals(st)) {
            a.runOnUiThread(() -> {
                try {
                    a.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                               Uri.parse("package:" + a.getPackageName())));
                } catch (Throwable t) { Log.w(TAG, "settings failed", t); }
            });
            return st;
        }
        final CountDownLatch done = new CountDownLatch(1);
        sAsk = done;
        prefs(a).edit().putBoolean("asked", true).apply();
        a.runOnUiThread(() -> {
            try { a.requestPermissions(new String[] { permission(a) }, REQ_PHOTOS); }
            catch (Throwable t) { Log.w(TAG, "requestPermissions failed", t); done.countDown(); }
        });
        try { done.await(120, TimeUnit.SECONDS); } catch (InterruptedException e) { }
        return status(a);
    }

    /** VibeNativeActivity.onRequestPermissionsResult. */
    static void onPermissionResult() {
        CountDownLatch d = sAsk;
        sAsk = null;
        if (d != null) d.countDown();
    }

    private static Uri images() { return MediaStore.Images.Media.EXTERNAL_CONTENT_URI; }

    public static String albums(Context c) {
        JSONArray out = new JSONArray();
        if (!granted(c)) return out.toString();
        Map<String, Object[]> buckets = new LinkedHashMap<>();   /* id -> {title, count} */
        int total = 0;
        String[] cols = { MediaStore.Images.ImageColumns.BUCKET_ID, MediaStore.Images.ImageColumns.BUCKET_DISPLAY_NAME };
        try (Cursor cur = c.getContentResolver().query(images(), cols, null, null,
                MediaStore.Images.ImageColumns.DATE_ADDED + " DESC")) {
            while (cur != null && cur.moveToNext()) {
                total++;
                String id = cur.isNull(0) ? "" : cur.getString(0);
                Object[] b = buckets.get(id);
                if (b == null) {
                    String title = cur.isNull(1) ? "" : cur.getString(1);
                    buckets.put(id, b = new Object[] { title.isEmpty() ? "Unsorted" : title, 0 });
                }
                b[1] = (Integer) b[1] + 1;
            }
            out.put(new JSONObject().put("id", "recents").put("title", "Recents").put("count", total).put("kind", "smart"));
            /* The camera roll next, then the rest by size (newest-first order breaks ties). */
            java.util.ArrayList<Map.Entry<String, Object[]>> list = new java.util.ArrayList<>(buckets.entrySet());
            list.sort((x, y) -> {
                boolean cx = "Camera".equalsIgnoreCase((String) x.getValue()[0]);
                boolean cy = "Camera".equalsIgnoreCase((String) y.getValue()[0]);
                if (cx != cy) return cx ? -1 : 1;
                return (Integer) y.getValue()[1] - (Integer) x.getValue()[1];
            });
            for (Map.Entry<String, Object[]> e : list) {
                out.put(new JSONObject().put("id", "b:" + e.getKey()).put("title", e.getValue()[0])
                    .put("count", e.getValue()[1]).put("kind", "user"));
            }
        } catch (Throwable t) {
            Log.w(TAG, "albums failed", t);
        }
        return ascii(out.toString());
    }

    public static String assets(Context c, String album, int offset, int n) {
        JSONObject out = new JSONObject();
        JSONArray items = new JSONArray();
        try {
            out.put("total", 0);
            if (!granted(c)) return out.put("items", items).toString();
            String sel = null;
            String[] args = null;
            if (album != null && album.startsWith("b:")) {
                sel = MediaStore.Images.ImageColumns.BUCKET_ID + "=?";
                args = new String[] { album.substring(2) };
            }
            String[] cols = { MediaStore.Images.ImageColumns._ID, MediaStore.Images.ImageColumns.DATE_TAKEN,
                              MediaStore.Images.ImageColumns.DATE_ADDED, MediaStore.Images.ImageColumns.WIDTH,
                              MediaStore.Images.ImageColumns.HEIGHT, MediaStore.Images.ImageColumns.ORIENTATION };
            String order = MediaStore.Images.ImageColumns.DATE_ADDED + " DESC, " + MediaStore.Images.ImageColumns._ID + " DESC";
            try (Cursor cur = c.getContentResolver().query(images(), cols, sel, args, order)) {
                if (cur != null) {
                    out.put("total", cur.getCount());
                    n = Math.max(0, Math.min(n, 500));
                    if (offset >= 0 && cur.moveToPosition(offset)) {
                        for (int k = 0; k < n; k++) {
                            long taken = cur.isNull(1) ? 0 : cur.getLong(1);
                            long added = cur.isNull(2) ? 0 : cur.getLong(2) * 1000L;
                            int w = cur.isNull(3) ? 0 : cur.getInt(3), h = cur.isNull(4) ? 0 : cur.getInt(4);
                            int rot = cur.isNull(5) ? 0 : cur.getInt(5);
                            if (rot == 90 || rot == 270) { int t = w; w = h; h = t; }
                            items.put(new JSONObject().put("id", cur.getString(0)).put("ts", taken > 0 ? taken : added)
                                .put("w", w).put("h", h));
                            if (!cur.moveToNext()) break;
                        }
                    }
                }
            }
            out.put("items", items);
        } catch (Throwable t) {
            Log.w(TAG, "assets failed", t);
        }
        return out.toString();
    }

    private static File cacheDir(Context c) {
        File d = new File(c.getCacheDir(), "berrry-photos");
        d.mkdirs();
        return d;
    }

    private static Uri uriFor(String id) {
        return ContentUris.withAppendedId(images(), Long.parseLong(id));
    }

    private static int orientation(Context c, Uri u) {
        try (Cursor cur = c.getContentResolver().query(u, new String[] { MediaStore.Images.ImageColumns.ORIENTATION }, null, null, null)) {
            if (cur != null && cur.moveToFirst() && !cur.isNull(0)) return cur.getInt(0);
        } catch (Throwable t) { }
        return 0;
    }

    /* A decode at most px on the long side (sampled, then scaled), upright. */
    private static Bitmap decode(Context c, Uri u, int px) throws Exception {
        ContentResolver cr = c.getContentResolver();
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        try (InputStream in = cr.openInputStream(u)) { BitmapFactory.decodeStream(in, null, o); }
        if (o.outWidth <= 0 || o.outHeight <= 0) throw new java.io.IOException("not an image");
        int sample = 1;
        while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= px) sample *= 2;
        BitmapFactory.Options d = new BitmapFactory.Options();
        d.inSampleSize = sample;
        Bitmap bm;
        try (InputStream in = cr.openInputStream(u)) { bm = BitmapFactory.decodeStream(in, null, d); }
        if (bm == null) throw new java.io.IOException("decode failed");
        float scale = Math.min(1f, px / (float) Math.max(bm.getWidth(), bm.getHeight()));
        int rot = orientation(c, u);
        if (scale < 1f || rot != 0) {
            Matrix m = new Matrix();
            m.postScale(scale, scale);
            if (rot != 0) m.postRotate(rot);
            Bitmap r = Bitmap.createBitmap(bm, 0, 0, bm.getWidth(), bm.getHeight(), m, true);
            if (r != bm) bm.recycle();
            bm = r;
        }
        return bm;
    }

    private static void writeJpeg(Bitmap bm, File f) throws Exception {
        File tmp = new File(f.getPath() + ".tmp");
        try (OutputStream o = new FileOutputStream(tmp)) { bm.compress(Bitmap.CompressFormat.JPEG, 85, o); }
        if (!tmp.renameTo(f)) throw new java.io.IOException("rename " + tmp);
    }

    private static String thumbOne(Context c, String id, int px) {
        try {
            File f = new File(cacheDir(c), "t" + px + "-" + Long.parseLong(id) + ".jpg");
            if (f.length() > 0) return f.getPath();
            Uri u = uriFor(id);
            Bitmap bm = null;
            synchronized (DECODE_LOCK) {
                if (Build.VERSION.SDK_INT >= 29) {
                    try { bm = c.getContentResolver().loadThumbnail(u, new Size(px, px), null); }
                    catch (Throwable t) { bm = null; }
                }
                if (bm == null) bm = decode(c, u, px);
                writeJpeg(bm, f);
                bm.recycle();
            }
            return f.getPath();
        } catch (Throwable t) {
            Log.w(TAG, "thumb " + id + " failed: " + t);
            return "";
        }
    }

    public static String thumbs(Context c, String ids, int px) {
        JSONObject out = new JSONObject();
        px = Math.max(64, Math.min(1024, px));
        if (ids == null || !granted(c)) return "{}";
        for (String id : ids.split(",")) {
            if (id.isEmpty()) continue;
            try { out.put(id, thumbOne(c, id, px)); } catch (Throwable t) { }
        }
        return out.toString();
    }

    public static String image(Context c, String id, int px) {
        try {
            if (!granted(c)) return "!not authorized";
            px = Math.max(256, Math.min(2048, px));
            File f = new File(cacheDir(c), "v" + px + "-" + Long.parseLong(id) + ".jpg");
            if (f.length() > 0) return f.getPath();
            synchronized (DECODE_LOCK) {
                Bitmap bm = decode(c, uriFor(id), px);
                writeJpeg(bm, f);
                bm.recycle();
            }
            return f.getPath();
        } catch (Throwable t) {
            Log.w(TAG, "image " + id + " failed: " + t);
            return "!" + t.getMessage();
        }
    }

    public static String export(Context c, String id, String dir) {
        try {
            if (!granted(c)) return "!not authorized";
            Uri u = uriFor(id);
            String name = null, mime = null;
            try (Cursor cur = c.getContentResolver().query(u, new String[] {
                    MediaStore.Images.ImageColumns.DISPLAY_NAME, MediaStore.Images.ImageColumns.MIME_TYPE }, null, null, null)) {
                if (cur != null && cur.moveToFirst()) { name = cur.getString(0); mime = cur.getString(1); }
            }
            if (name == null || name.isEmpty()) {
                String ext = mime != null ? MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) : null;
                name = "photo-" + id + (ext != null ? "." + ext : ".jpg");
            }
            File d = new File(dir);
            d.mkdirs();
            File out = new File(d, InboxIntake.freeName(d, InboxIntake.safeName(name)));
            try (InputStream in = c.getContentResolver().openInputStream(u); OutputStream o = new FileOutputStream(out)) {
                if (in == null) return "!no stream";
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
            }
            return out.getPath();
        } catch (Throwable t) {
            Log.w(TAG, "export " + id + " failed: " + t);
            return "!" + t.getMessage();
        }
    }

    public static String save(Context c, String path) {
        try {
            File src = new File(path);
            if (!src.isFile()) return "!no such file";
            String name = src.getName();
            int dot = name.lastIndexOf('.');
            String ext = dot > 0 ? name.substring(dot + 1).toLowerCase(java.util.Locale.US) : "jpg";
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (mime == null || !mime.startsWith("image/")) mime = "image/jpeg";
            ContentResolver cr = c.getContentResolver();
            ContentValues v = new ContentValues();
            v.put(MediaStore.Images.ImageColumns.DISPLAY_NAME, name);
            v.put(MediaStore.Images.ImageColumns.MIME_TYPE, mime);
            v.put(MediaStore.Images.ImageColumns.DATE_TAKEN, src.lastModified());
            Uri u;
            if (Build.VERSION.SDK_INT >= 29) {
                v.put(MediaStore.Images.ImageColumns.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Berrry");
                v.put(MediaStore.Images.ImageColumns.IS_PENDING, 1);
                u = cr.insert(images(), v);
                if (u == null) return "!insert refused";
                copyTo(cr, src, u);
                ContentValues done = new ContentValues();
                done.put(MediaStore.Images.ImageColumns.IS_PENDING, 0);
                cr.update(u, done, null, null);
            } else {
                /* 27-28: a real file under Pictures/Berrry, then the row for it. */
                File d = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES), "Berrry");
                d.mkdirs();
                File out = new File(d, InboxIntake.freeName(d, InboxIntake.safeName(name)));
                try (InputStream in = new FileInputStream(src); OutputStream o = new FileOutputStream(out)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                }
                v.put(MediaStore.Images.ImageColumns.DATA, out.getPath());
                v.put(MediaStore.Images.ImageColumns.DISPLAY_NAME, out.getName());
                u = cr.insert(images(), v);
                if (u == null) return "!insert refused";
            }
            return u.toString();
        } catch (Throwable t) {
            Log.w(TAG, "save " + path + " failed: " + t);
            return "!" + t.getMessage();
        }
    }

    private static void copyTo(ContentResolver cr, File src, Uri u) throws Exception {
        try (InputStream in = new FileInputStream(src); OutputStream o = cr.openOutputStream(u)) {
            if (o == null) throw new java.io.IOException("no output stream");
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
        }
    }

    /* JNI hands Strings over as modified UTF-8, which mangles anything past
     * the BMP (an emoji in an album name): send JSON as ASCII with \\u escapes. */
    private static String ascii(String s) {
        StringBuilder b = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch < 0x80) b.append(ch);
            else b.append(String.format("\\u%04x", (int) ch));
        }
        return b.toString();
    }
}
