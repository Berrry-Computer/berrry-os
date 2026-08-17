package com.vibe.os;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

/**
 * Agent keepalive foreground service.
 *
 * Berry OS is a plain app when backgrounded, so Android's low-memory killer
 * reaps it (this is the "app crashed / restarted on its own" symptom — a
 * process kill, not a native crash: no tombstone, just a fresh pid on resume).
 * The HOME/launcher intent-filter fixes the backgrounded-kill case; this
 * service fixes the *screen-off* case: while a local Claude/Codex agent is
 * actively working we run a foreground notification (keeps the process alive)
 * and hold a PARTIAL_WAKE_LOCK (keeps the CPU scheduling the PTY subprocess so
 * a long agent run does not stall the moment the screen locks).
 *
 * Control comes from the terminal through VibeNativeActivity.agentRunnerSync /
 * agentRunnerStop (JS -> env.jni.call). Contract:
 *   ACTION_SYNC + EXTRA_WAKE=true   -> foreground on, wake lock held
 *   ACTION_SYNC + EXTRA_WAKE=false  -> foreground on, wake lock released
 *                                      (agent alive but waiting/auth/idle)
 *   ACTION_STOP                     -> release + stopSelf
 *
 * Backstop: every sync arms a watchdog. If the terminal stops syncing for
 * WATCHDOG_MS (process wedged, terminal not rendering), the service releases
 * the wake lock and stops itself so a stuck heartbeat can't pin the CPU and
 * drain the battery. The terminal re-syncs on its own render cadence (~2.5s),
 * well under the watchdog window.
 *
 * targetSdk is 28, so no foregroundServiceType / FGS timeout applies; only the
 * FOREGROUND_SERVICE permission (declared in the manifest) is needed.
 */
public class AgentRunnerService extends Service {
    private static final String TAG = "VibeAgentRunner";

    public static final String ACTION_SYNC = "com.vibe.os.agent.SYNC";
    public static final String ACTION_STOP = "com.vibe.os.agent.STOP";
    public static final String EXTRA_WAKE = "wake";
    public static final String EXTRA_STATUS = "status";

    private static final String CHANNEL_ID = "vibe_agent_runner";
    private static final int NOTIF_ID = 0x5A11; // arbitrary, stable

    // If no sync arrives within this window, assume the driver is gone and let
    // go of the wake lock + foreground state. Terminal syncs every ~2.5s.
    private static final long WATCHDOG_MS = 90_000L;

    private PowerManager.WakeLock wakeLock;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable watchdog = new Runnable() {
        @Override public void run() {
            Log.i(TAG, "watchdog: no sync in " + WATCHDOG_MS + "ms, self-stopping");
            stopEverything();
        }
    };
    private boolean isForeground = false;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            stopEverything();
            return START_NOT_STICKY;
        }

        // Default (including null intent after a restart) is a sync.
        boolean wake = intent == null || intent.getBooleanExtra(EXTRA_WAKE, false);
        String status = intent != null ? intent.getStringExtra(EXTRA_STATUS) : null;
        if (status == null || status.isEmpty()) status = "Agent running";

        ensureForeground(status);
        if (wake) acquireWake(); else releaseWake();

        // (Re)arm the watchdog on every heartbeat.
        handler.removeCallbacks(watchdog);
        handler.postDelayed(watchdog, WATCHDOG_MS);

        // Not sticky: if the OS kills us under real memory pressure we do NOT
        // want a null-intent auto-restart re-acquiring a wake lock with no
        // agent behind it. The terminal re-syncs when it renders again.
        return START_NOT_STICKY;
    }

    private void ensureForeground(String status) {
        Notification n = buildNotification(status);
        if (!isForeground) {
            startForeground(NOTIF_ID, n);
            isForeground = true;
            Log.i(TAG, "foreground started: " + status);
        } else {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIF_ID, n);
        }
    }

    private Notification buildNotification(String status) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "Agent keepalive", NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("Keeps Claude/Codex sessions running with the screen off");
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
        }

        Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        b.setContentTitle("Berrry OS")
         .setContentText(status)
         .setSmallIcon(android.R.drawable.stat_notify_sync)
         .setOngoing(true)
         .setWhen(0);
        if (Build.VERSION.SDK_INT >= 21) b.setCategory(Notification.CATEGORY_SERVICE);
        return b.build();
    }

    private void acquireWake() {
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vibe:agent");
            wakeLock.setReferenceCounted(false);
        }
        if (!wakeLock.isHeld()) {
            wakeLock.acquire();
            Log.i(TAG, "wake lock acquired");
        }
    }

    private void releaseWake() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
            Log.i(TAG, "wake lock released");
        }
    }

    private void stopEverything() {
        handler.removeCallbacks(watchdog);
        releaseWake();
        if (isForeground) {
            if (Build.VERSION.SDK_INT >= 24) stopForeground(Service.STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
            isForeground = false;
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(watchdog);
        releaseWake();
        super.onDestroy();
    }
}
