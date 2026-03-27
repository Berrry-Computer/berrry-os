package com.vibe.os;

import android.app.Service;
import android.content.Intent;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.ParcelFileDescriptor;
import android.util.Log;

/**
 * Service for WPE subprocesses (WebProcess, NetworkProcess).
 * Runs in a separate Android process (android:process=":wpe"),
 * giving it proper GPU access via Zygote.
 */
public class WPEProcessService extends Service {
    static final String TAG = "VibeWPE";
    static final int MSG_LAUNCH = 1;

    final Messenger messenger = new Messenger(new Handler(Looper.getMainLooper()) {
        @Override
        public void handleMessage(Message msg) {
            if (msg.what == MSG_LAUNCH) {
                Bundle data = msg.getData();
                data.setClassLoader(ParcelFileDescriptor.class.getClassLoader());

                long pid = data.getLong("pid");
                int type = data.getInt("type");
                String libDir = data.getString("lib_dir");
                ParcelFileDescriptor pfd = data.getParcelable("fd");

                if (pfd == null) {
                    Log.e(TAG, "No fd in launch message");
                    return;
                }

                int fd = pfd.detachFd();
                Log.i(TAG, "Service launching subprocess: pid=" + pid +
                           " type=" + type + " fd=" + fd +
                           " in PID " + android.os.Process.myPid());

                new Thread(() -> {
                    try {
                        // nativeMain sets env vars, dlopen's the subprocess .so,
                        // and calls its main(). Blocks until subprocess exits.
                        nativeMain(pid, type, fd, libDir);
                        Log.i(TAG, "Subprocess main returned");
                    } catch (UnsatisfiedLinkError e) {
                        Log.e(TAG, "Native call failed", e);
                    }
                    stopSelf();
                }, "WPESubprocess").start();
            }
        }
    });

    @Override
    public IBinder onBind(Intent intent) {
        Log.i(TAG, "WPEProcessService bound in PID " + android.os.Process.myPid());
        return messenger.getBinder();
    }

    /** Implemented in libvibe_subprocess.so */
    static native void nativeMain(long pid, int type, int fd, String libDir);

    static {
        try {
            System.loadLibrary("vibe_subprocess");
        } catch (UnsatisfiedLinkError e) {
            Log.e(TAG, "Cannot load libvibe_subprocess.so", e);
        }
    }
}
