package com.vibe.os;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Parcelable;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Map;

/**
 * Every posted notification, for Berrry's own shade (app.notifications@full).
 * The system binds this once the user enables Berrry under Settings >
 * Notification access. Same shape as VibeInCallService: this class keeps the
 * truth and a revision counter; JS (lib/_notif.js, via service.notif) reads a
 * JSON snapshot with callStaticSync and acts through the static controls.
 * Each change also runs the JS listener (a createProxy Runnable), which only
 * says "changed": the JS side pulls the snapshot and coalesces bursts by rev.
 * See docs/notification-access.md.
 */
public class VibeNotificationListenerService extends NotificationListenerService {
    private static final String TAG = "VibeNotif";
    private static final int MAX_ITEMS = 100;
    private static volatile VibeNotificationListenerService sInstance;
    private static volatile Runnable sListener;
    private static volatile int sRev = 0;
    private static final Map<String, String> sLabels = new HashMap<>();

    @Override public void onListenerConnected() {
        sInstance = this;
        Log.i(TAG, "listener connected");
        bump();
    }

    @Override public void onListenerDisconnected() {
        if (sInstance == this) sInstance = null;
        Log.i(TAG, "listener disconnected");
        bump();
    }

    @Override public void onNotificationPosted(StatusBarNotification sbn) { bump(); }
    @Override public void onNotificationRemoved(StatusBarNotification sbn) { bump(); }

    private static void bump() {
        sRev++;
        Runnable r = sListener;
        if (r != null) {
            try { r.run(); } catch (Throwable t) { Log.w(TAG, "listener threw", t); }
        }
    }

    // ---- static facade (env.jni.callStaticSync) ----

    public static int rev() { return sRev; }

    public static boolean connected() { return sInstance != null; }

    /** The user enabled us under Notification access (true before the bind). */
    public static boolean granted(Context ctx) {
        try {
            String flat = Settings.Secure.getString(ctx.getContentResolver(),
                                                    "enabled_notification_listeners");
            if (flat == null) return false;
            String me = new ComponentName(ctx, VibeNotificationListenerService.class).flattenToString();
            for (String c : flat.split(":")) if (me.equals(c)) return true;
        } catch (Throwable t) {
            Log.w(TAG, "granted check failed", t);
        }
        return false;
    }

    /** Opens Settings > Notification access. */
    public static void openSettings(Context ctx) {
        try {
            Intent i = new Intent("android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS");
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        } catch (Throwable t) {
            Log.w(TAG, "openSettings failed", t);
        }
    }

    /** Granted but not bound (after process death): ask the system to rebind. */
    public static void rebind(Context ctx) {
        try {
            requestRebind(new ComponentName(ctx, VibeNotificationListenerService.class));
        } catch (Throwable t) {
            Log.w(TAG, "requestRebind failed", t);
        }
    }

    public static void setListener(Runnable r) { sListener = r; }
    public static void clearListener() { sListener = null; }

    /** Active notifications, newest first, capped, Berrry's own left out. */
    public static String activeJson() {
        VibeNotificationListenerService s = sInstance;
        JSONArray out = new JSONArray();
        if (s == null) return out.toString();
        try {
            StatusBarNotification[] all = s.getActiveNotifications();
            if (all == null) return out.toString();
            Arrays.sort(all, new Comparator<StatusBarNotification>() {
                @Override public int compare(StatusBarNotification a, StatusBarNotification b) {
                    return Long.compare(b.getNotification().when != 0 ? b.getNotification().when : b.getPostTime(),
                                        a.getNotification().when != 0 ? a.getNotification().when : a.getPostTime());
                }
            });
            String own = s.getPackageName();
            for (StatusBarNotification sbn : all) {
                if (out.length() >= MAX_ITEMS) break;
                if (own.equals(sbn.getPackageName())) continue;
                out.put(toJson(s, sbn));
            }
        } catch (Throwable t) {
            Log.w(TAG, "activeJson failed", t);
        }
        return out.toString();
    }

    private static String str(CharSequence cs) { return cs != null ? cs.toString() : null; }

    private static String label(Context ctx, String pkg) {
        synchronized (sLabels) {
            String l = sLabels.get(pkg);
            if (l != null) return l;
            try {
                PackageManager pm = ctx.getPackageManager();
                ApplicationInfo ai = pm.getApplicationInfo(pkg, 0);
                l = String.valueOf(pm.getApplicationLabel(ai));
            } catch (Throwable t) {
                l = pkg;
            }
            sLabels.put(pkg, l);
            return l;
        }
    }

    private static JSONObject toJson(Context ctx, StatusBarNotification sbn) throws Exception {
        Notification n = sbn.getNotification();
        Bundle x = n.extras != null ? n.extras : new Bundle();
        JSONObject o = new JSONObject();
        o.put("key", sbn.getKey());
        o.put("pkg", sbn.getPackageName());
        o.put("app", label(ctx, sbn.getPackageName()));
        o.put("when", n.when != 0 ? n.when : sbn.getPostTime());
        o.put("title", str(x.getCharSequence(Notification.EXTRA_TITLE)));
        o.put("text", str(x.getCharSequence(Notification.EXTRA_TEXT)));
        o.put("sub", str(x.getCharSequence(Notification.EXTRA_SUB_TEXT)));
        o.put("big", str(x.getCharSequence(Notification.EXTRA_BIG_TEXT)));
        CharSequence[] lines = x.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
        if (lines != null) {
            JSONArray a = new JSONArray();
            for (CharSequence l : lines) a.put(str(l));
            o.put("lines", a);
        }
        // MessagingStyle: each message as {t, who, text}, oldest first.
        Parcelable[] msgs = x.getParcelableArray(Notification.EXTRA_MESSAGES);
        if (msgs != null) {
            JSONArray a = new JSONArray();
            for (Parcelable p : msgs) {
                if (!(p instanceof Bundle)) continue;
                Bundle b = (Bundle) p;
                JSONObject m = new JSONObject();
                m.put("t", b.getLong("time"));
                m.put("who", str(b.getCharSequence("sender")));
                m.put("text", str(b.getCharSequence("text")));
                a.put(m);
            }
            o.put("messages", a);
        }
        o.put("ongoing", (n.flags & Notification.FLAG_ONGOING_EVENT) != 0);
        o.put("clearable", sbn.isClearable());
        o.put("group", sbn.getGroupKey());
        o.put("summary", (n.flags & Notification.FLAG_GROUP_SUMMARY) != 0);
        o.put("canOpen", n.contentIntent != null);
        JSONArray acts = new JSONArray();
        if (n.actions != null) {
            for (int i = 0; i < n.actions.length; i++) {
                Notification.Action a = n.actions[i];
                if (a == null) continue;
                JSONObject ao = new JSONObject();
                ao.put("idx", i);
                ao.put("label", str(a.title));
                RemoteInput[] ri = a.getRemoteInputs();
                ao.put("remoteInput", ri != null && ri.length > 0);
                acts.put(ao);
            }
        }
        o.put("actions", acts);
        return o;
    }

    private static StatusBarNotification find(String key) {
        VibeNotificationListenerService s = sInstance;
        if (s == null || key == null) return null;
        try {
            StatusBarNotification[] r = s.getActiveNotifications(new String[] { key });
            return r != null && r.length > 0 ? r[0] : null;
        } catch (Throwable t) {
            return null;
        }
    }

    /** Fires the notification's tap intent; auto-cancel ones are dismissed. */
    public static boolean open(String key) {
        StatusBarNotification sbn = find(key);
        if (sbn == null || sbn.getNotification().contentIntent == null) return false;
        try {
            sbn.getNotification().contentIntent.send();
            if ((sbn.getNotification().flags & Notification.FLAG_AUTO_CANCEL) != 0) cancel(key);
            return true;
        } catch (PendingIntent.CanceledException e) {
            Log.w(TAG, "open: intent canceled " + key);
            return false;
        }
    }

    public static boolean cancel(String key) {
        VibeNotificationListenerService s = sInstance;
        if (s == null || key == null) return false;
        try { s.cancelNotification(key); return true; }
        catch (Throwable t) { Log.w(TAG, "cancel failed", t); return false; }
    }

    /** Dismisses every clearable notification (ongoing ones stay). */
    public static boolean cancelAll() {
        VibeNotificationListenerService s = sInstance;
        if (s == null) return false;
        try { s.cancelAllNotifications(); return true; }
        catch (Throwable t) { Log.w(TAG, "cancelAll failed", t); return false; }
    }

    private static Notification.Action actionOf(String key, int idx) {
        StatusBarNotification sbn = find(key);
        if (sbn == null) return null;
        Notification.Action[] a = sbn.getNotification().actions;
        return a != null && idx >= 0 && idx < a.length ? a[idx] : null;
    }

    /** A plain action button ("Mark read", "Archive"). */
    public static boolean action(String key, int idx) {
        Notification.Action a = actionOf(key, idx);
        if (a == null || a.actionIntent == null) return false;
        try { a.actionIntent.send(); return true; }
        catch (PendingIntent.CanceledException e) { return false; }
    }

    /** Inline reply through the action's RemoteInput, like the stock shade. */
    public static boolean reply(Context ctx, String key, int idx, String text) {
        Notification.Action a = actionOf(key, idx);
        if (a == null || a.actionIntent == null) return false;
        RemoteInput[] ri = a.getRemoteInputs();
        if (ri == null || ri.length == 0) return false;
        try {
            Intent intent = new Intent();
            Bundle results = new Bundle();
            for (RemoteInput r : ri) results.putCharSequence(r.getResultKey(), text);
            RemoteInput.addResultsToIntent(ri, intent, results);
            a.actionIntent.send(ctx, 0, intent);
            return true;
        } catch (Throwable t) {
            Log.w(TAG, "reply failed", t);
            return false;
        }
    }
}
