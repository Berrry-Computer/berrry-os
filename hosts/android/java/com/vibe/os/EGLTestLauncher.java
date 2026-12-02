package com.vibe.os;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.util.Log;

/**
 * Static helper to launch EGLTestService and report results via logcat.
 * Called from C via JNI: EGLTestLauncher.run(activity)
 */
public class EGLTestLauncher {
    static final String TAG = "VibeEGLTest";

    public static void run(Activity activity) {
        Log.i(TAG, "Starting EGL test service from PID " + android.os.Process.myPid());

        Intent intent = new Intent(activity, EGLTestService.class);
        final ServiceConnection[] conn = new ServiceConnection[1];
        conn[0] = new ServiceConnection() {
            @Override
            public void onServiceConnected(ComponentName name, IBinder service) {
                Log.i(TAG, "Service connected");
                Messenger svc = new Messenger(service);

                Messenger replyTo = new Messenger(new Handler(Looper.getMainLooper()) {
                    @Override
                    public void handleMessage(Message msg) {
                        Bundle data = msg.getData();
                        int pid = data.getInt("pid", -1);
                        boolean success = data.getBoolean("success", false);
                        String error = data.getString("error");
                        String renderer = data.getString("renderer");
                        String glVersion = data.getString("gl_version");
                        String eglVersion = data.getString("egl_version");

                        if (success) {
                            Log.i(TAG, "=== EGL TEST PASSED ===");
                            Log.i(TAG, "  Service PID: " + pid);
                            Log.i(TAG, "  EGL: " + eglVersion);
                            Log.i(TAG, "  Renderer: " + renderer);
                            Log.i(TAG, "  GL: " + glVersion);
                        } else {
                            Log.e(TAG, "=== EGL TEST FAILED ===");
                            Log.e(TAG, "  Service PID: " + pid);
                            Log.e(TAG, "  Error: " + error);
                        }

                        try { activity.unbindService(conn[0]); } catch (Exception e) {}
                    }
                });

                Message msg = Message.obtain(null, EGLTestService.MSG_TEST_EGL);
                msg.replyTo = replyTo;
                try {
                    svc.send(msg);
                } catch (RemoteException e) {
                    Log.e(TAG, "Send failed", e);
                }
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                Log.i(TAG, "Service disconnected");
            }
        };
        activity.bindService(intent, conn[0], Context.BIND_AUTO_CREATE);
    }
}
