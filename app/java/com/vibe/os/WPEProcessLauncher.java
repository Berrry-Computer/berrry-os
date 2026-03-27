package com.vibe.os;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Message;
import android.os.Messenger;
import android.os.ParcelFileDescriptor;
import android.os.RemoteException;
import android.util.Log;

import java.io.IOException;

/**
 * Launches WPE subprocess via Android Service.
 * Called from C via JNI: WPEProcessLauncher.launch(activity, pid, type, fd, libDir)
 */
public class WPEProcessLauncher {
    static final String TAG = "VibeWPE";

    /**
     * @param activity  The NativeActivity context
     * @param pid       WebKit process identifier
     * @param type      0=WebProcess, 1=NetworkProcess
     * @param fd        Raw file descriptor for IPC socket
     * @param libDir    Path to native libraries
     */
    public static void launch(Activity activity, long pid, int type, int fd, String libDir) {
        Log.i(TAG, "Launching subprocess via Service: pid=" + pid +
                   " type=" + (type == 0 ? "Web" : "Network") + " fd=" + fd);

        // Wrap the raw FD in a ParcelFileDescriptor for cross-process transfer
        ParcelFileDescriptor pfd;
        try {
            pfd = ParcelFileDescriptor.fromFd(fd);
        } catch (IOException e) {
            Log.e(TAG, "Cannot wrap fd " + fd, e);
            return;
        }

        Class<?> serviceClass = (type == 0) ? WPEProcessService.class : WPENetworkService.class;
        Intent intent = new Intent(activity, serviceClass);
        activity.bindService(intent, new ServiceConnection() {
            @Override
            public void onServiceConnected(ComponentName name, IBinder service) {
                Log.i(TAG, "Subprocess service connected");
                Messenger svc = new Messenger(service);

                Bundle data = new Bundle();
                data.putLong("pid", pid);
                data.putInt("type", type);
                data.putParcelable("fd", pfd);
                data.putString("lib_dir", libDir);

                Message msg = Message.obtain(null, WPEProcessService.MSG_LAUNCH);
                msg.setData(data);
                try {
                    svc.send(msg);
                } catch (RemoteException e) {
                    Log.e(TAG, "Failed to send launch message", e);
                }
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                Log.i(TAG, "Subprocess service disconnected");
            }
        }, Context.BIND_AUTO_CREATE | Context.BIND_IMPORTANT);
    }
}
