package com.vibe.os;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.MimeTypeMap;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;

/*
 * "Open in Berrry" on Android: ACTION_SEND / ACTION_SEND_MULTIPLE / ACTION_VIEW
 * from another app become one inbox entry that app.openin@full shows
 * (os/lib/_inbox.js has the schema; hosts/ios/OpenIn.m is the iOS producer).
 *
 *   VIBE_DATA/inbox/<id>/manifest.json  {v:1, id, ts, source, status:'new', items}
 *   VIBE_DATA/inbox/<id>/<files...>
 *
 * take() runs on the UI thread (onCreate / onNewIntent): it only decides
 * whether the intent is a share, puts navigate=app.openin@full() on it (so
 * the native side opens the chooser at once, cold start or not) and starts
 * a thread that copies each content:// stream into inbox/.tmp-<id>/, writes
 * manifest.json last and renames the directory to inbox/<id> (entries()
 * skips dot names, so the chooser never sees half an entry; it shows
 * "Receiving" while a .tmp- directory exists). When the copy is done it
 * calls nativeOnNewIntent again: a repaint, and the chooser comes back if
 * the user had left it.
 *
 * Any app can send these intents, so a file:// uri is taken only from
 * shared storage (never this app's private files, which a crafted uri could
 * otherwise copy out to /sdcard in Dev mode), and each stream is capped.
 */
final class InboxIntake {
    private static final String TAG = "VibeInbox";
    private static final String TAKEN = "com.vibe.os.INBOX_TAKEN";
    private static final long MAX_ITEM_BYTES = 2L * 1024 * 1024 * 1024;
    private static final int MAX_TEXT = 4000;
    private static final Pattern URL = Pattern.compile("^(https?|ftp)://\\S+$", Pattern.CASE_INSENSITIVE);

    private InboxIntake() {}

    /* What one intent carries, read on the UI thread (the uri grants live
     * with the intent; copying them later from a worker thread is fine). */
    private static final class Pending {
        String source;
        final ArrayList<Uri> streams = new ArrayList<>();
        final ArrayList<String> types = new ArrayList<>();
        String text, subject, url;
    }

    /** The active data dir, the same rule as hosts/android/jni/paths.c:
     *  Normal mode keeps the home in app-private storage, everything else
     *  (Dev, an install from before modes) on /sdcard. */
    static File dataDir(Context c) {
        String mode = "";
        try {
            byte[] b = java.nio.file.Files.readAllBytes(new File(c.getFilesDir(), "mode").toPath());
            mode = new String(b, "UTF-8").trim();
        } catch (Throwable t) { /* unset = dev */ }
        File home = mode.startsWith("normal") ? new File(c.getFilesDir(), "berry-os") : new File("/sdcard/berry-os");
        return new File(home, "vibe/data");
    }

    static File inboxDir(Context c) { return new File(dataDir(c), "inbox"); }

    /** UI thread. True when the intent was a share (and is now handled). */
    static boolean take(final Activity a, Intent intent) {
        if (intent == null || a == null) return false;
        /* Recents relaunches the original intent; an intent is taken once. */
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false;
        if (intent.getBooleanExtra(TAKEN, false)) return false;
        final Pending p = read(a, intent);
        if (p == null) return false;
        intent.putExtra(TAKEN, true);
        if (intent.getStringExtra("navigate") == null) intent.putExtra("navigate", "app.openin@full()");
        final String id = newEntryId();
        final File tmp = new File(inboxDir(a), ".tmp-" + id);
        tmp.mkdirs();
        Log.i(TAG, "share intent: " + p.streams.size() + " stream(s)" + (p.text != null ? " + text" : "")
            + (p.url != null ? " + url" : "") + " -> inbox/" + id);
        final Context app = a.getApplicationContext();
        new Thread(() -> {
            try {
                write(app, p, id, tmp);
            } catch (Throwable t) {
                Log.e(TAG, "inbox entry " + id + " failed", t);
                deleteTree(tmp);
            }
            a.runOnUiThread(() -> {
                if (a.isFinishing() || a.isDestroyed()) return;
                try { VibeNativeActivity.nativeOnNewIntent(); } catch (Throwable t) { /* native not up yet: it reads the intent at init */ }
            });
        }, "berrry-inbox").start();
        return true;
    }

    private static Pending read(Context c, Intent intent) {
        String action = intent.getAction();
        if (action == null) return null;
        Pending p = new Pending();
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            p.source = "share";
            if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                ArrayList<Uri> list = null;
                try { list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM); } catch (Throwable t) { }
                if (list != null) for (Uri u : list) if (u != null) p.streams.add(u);
            } else {
                Uri u = null;
                try { u = intent.getParcelableExtra(Intent.EXTRA_STREAM); } catch (Throwable t) { }
                if (u != null) p.streams.add(u);
            }
            /* Some senders only fill ClipData (it is where the grants ride). */
            ClipData clip = intent.getClipData();
            if (p.streams.isEmpty() && clip != null) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri u = clip.getItemAt(i).getUri();
                    if (u != null) p.streams.add(u);
                }
            }
            CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (text == null && p.streams.isEmpty() && clip != null && clip.getItemCount() > 0)
                text = clip.getItemAt(0).getText();
            String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            if (subject == null) subject = intent.getStringExtra(Intent.EXTRA_TITLE);
            p.subject = subject;
            if (text != null) {
                String t = text.toString().trim();
                if (URL.matcher(t).matches()) p.url = t;
                else if (!t.isEmpty()) p.text = text.toString();
            }
        } else if (Intent.ACTION_VIEW.equals(action)) {
            Uri d = intent.getData();
            if (d == null || d.getScheme() == null) return null;
            String scheme = d.getScheme().toLowerCase(Locale.US);
            p.source = "open";
            if (scheme.equals("content") || scheme.equals("file")) p.streams.add(d);
            else if (scheme.equals("http") || scheme.equals("https")) p.url = d.toString();
            else return null;   /* berrry:, tel: and the rest have their own paths */
        } else {
            return null;
        }
        for (Uri u : p.streams) p.types.add(intent.getType());
        if (p.streams.isEmpty() && p.text == null && p.url == null) return null;
        return p;
    }

    private static void write(Context c, Pending p, String id, File tmp) throws Exception {
        JSONArray items = new JSONArray();
        ContentResolver cr = c.getContentResolver();
        for (int i = 0; i < p.streams.size(); i++) {
            Uri u = p.streams.get(i);
            String name = freeName(tmp, displayName(c, u, p.types.get(i)));
            if (!copy(c, cr, u, new File(tmp, name))) continue;
            JSONObject it = new JSONObject();
            it.put("kind", "file");
            it.put("name", name);
            it.put("file", name);
            items.put(it);
        }
        if (p.url != null) {
            JSONObject it = new JSONObject();
            it.put("kind", "url");
            it.put("url", p.url);
            it.put("title", p.subject != null ? p.subject : "");
            items.put(it);
        }
        if (p.text != null) {
            /* The text, and a .txt the agent can read (the iOS share extension's shape). */
            String file = freeName(tmp, "shared-text.txt");
            try (OutputStream o = new FileOutputStream(new File(tmp, file))) { o.write(p.text.getBytes("UTF-8")); }
            JSONObject it = new JSONObject();
            it.put("kind", "text");
            it.put("text", p.text.length() > MAX_TEXT ? p.text.substring(0, MAX_TEXT) : p.text);
            it.put("file", file);
            it.put("name", file);
            items.put(it);
        }
        if (items.length() == 0) { deleteTree(tmp); Log.w(TAG, "inbox " + id + ": nothing readable"); return; }
        JSONObject m = new JSONObject();
        m.put("v", 1);
        m.put("id", id);
        m.put("ts", System.currentTimeMillis());
        m.put("source", p.source);
        m.put("status", "new");
        m.put("items", items);
        try (OutputStream o = new FileOutputStream(new File(tmp, "manifest.json"))) { o.write(m.toString(2).getBytes("UTF-8")); }
        File dst = new File(tmp.getParentFile(), id);
        if (!tmp.renameTo(dst)) throw new java.io.IOException("rename " + tmp + " -> " + dst);
        Log.i(TAG, "inbox " + id + ": " + items.length() + " item(s)");
    }

    /* A file:// uri only from shared storage (see the header). */
    private static boolean fileAllowed(Context c, Uri u) {
        try {
            String path = new File(u.getPath()).getCanonicalPath();
            String priv = new File(c.getApplicationInfo().dataDir).getCanonicalPath();
            if (path.startsWith(priv + "/") || path.startsWith("/data/")) return false;
            return path.startsWith("/storage/") || path.startsWith("/sdcard/") || path.startsWith("/mnt/");
        } catch (Throwable t) { return false; }
    }

    private static boolean copy(Context c, ContentResolver cr, Uri u, File out) {
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.US);
        if (scheme.equals("file") && !fileAllowed(c, u)) { Log.w(TAG, "refused file uri outside shared storage"); return false; }
        if (!scheme.equals("file") && !scheme.equals("content")) return false;
        long total = 0;
        try (InputStream in = cr.openInputStream(u); OutputStream o = new FileOutputStream(out)) {
            if (in == null) return false;
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_ITEM_BYTES) throw new java.io.IOException("item over " + MAX_ITEM_BYTES + " bytes");
                o.write(buf, 0, n);
            }
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "copy failed: " + t);
            out.delete();
            return false;
        }
    }

    private static String displayName(Context c, Uri u, String type) {
        String name = null;
        if ("content".equalsIgnoreCase(u.getScheme())) {
            try (Cursor cur = c.getContentResolver().query(u, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (cur != null && cur.moveToFirst() && !cur.isNull(0)) name = cur.getString(0);
            } catch (Throwable t) { /* some providers refuse the projection */ }
            if (type == null || type.endsWith("/*")) {
                try { type = c.getContentResolver().getType(u); } catch (Throwable t) { }
            }
        }
        if (name == null || name.isEmpty()) name = u.getLastPathSegment();
        name = safeName(name);
        if (name.indexOf('.') < 0 && type != null) {
            String ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(type);
            if (ext != null) name = name + "." + ext;
        }
        return name;
    }

    static String safeName(String n) {
        if (n == null) n = "";
        n = n.replaceAll("[/:\\\\\\x00]", "_").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..") || n.startsWith(".")) n = "item" + n;
        return n.length() > 120 ? n.substring(0, 120) : n;
    }

    /* name, or "name 2.ext" ... when it is taken (manifest.json included). */
    static String freeName(File dir, String name) {
        if (!name.equals("manifest.json") && !new File(dir, name).exists()) return name;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name, ext = dot > 0 ? name.substring(dot) : "";
        for (int k = 2; k < 1000; k++) {
            String n = base + " " + k + ext;
            if (!new File(dir, n).exists()) return n;
        }
        return base + " " + UUID.randomUUID().toString().substring(0, 6) + ext;
    }

    static String newEntryId() {
        String t = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
        return t + "-" + UUID.randomUUID().toString().substring(0, 6);
    }

    static void deleteTree(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        f.delete();
    }
}
