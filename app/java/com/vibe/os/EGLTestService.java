package com.vibe.os;

import android.app.Service;
import android.content.Intent;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.util.Log;

/**
 * Minimal Service that tests EGL context creation in a separate Android process.
 * If this works, it proves Android Services get proper GPU access (via Zygote)
 * where fork+exec'd processes don't.
 */
public class EGLTestService extends Service {
    static final String TAG = "VibeEGLTest";
    static final int MSG_TEST_EGL = 1;

    final Messenger messenger = new Messenger(new Handler(Looper.getMainLooper()) {
        @Override
        public void handleMessage(Message msg) {
            if (msg.what == MSG_TEST_EGL) {
                Bundle result = testEGL();
                // Reply back
                if (msg.replyTo != null) {
                    Message reply = Message.obtain(null, MSG_TEST_EGL);
                    reply.setData(result);
                    try {
                        msg.replyTo.send(reply);
                    } catch (RemoteException e) {
                        Log.e(TAG, "Reply failed", e);
                    }
                }
            }
        }
    });

    @Override
    public IBinder onBind(Intent intent) {
        Log.i(TAG, "EGLTestService bound in PID " + android.os.Process.myPid());
        return messenger.getBinder();
    }

    Bundle testEGL() {
        Bundle b = new Bundle();
        b.putInt("pid", android.os.Process.myPid());

        try {
            // 1. Get display
            EGLDisplay display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
            if (display == EGL14.EGL_NO_DISPLAY) {
                b.putString("error", "eglGetDisplay failed");
                return b;
            }

            // 2. Initialize
            int[] version = new int[2];
            if (!EGL14.eglInitialize(display, version, 0, version, 1)) {
                b.putString("error", "eglInitialize failed: " + EGL14.eglGetError());
                return b;
            }
            b.putString("egl_version", version[0] + "." + version[1]);

            // 3. Choose config
            int[] configAttribs = {
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_RED_SIZE, 8,
                EGL14.EGL_GREEN_SIZE, 8,
                EGL14.EGL_BLUE_SIZE, 8,
                EGL14.EGL_ALPHA_SIZE, 8,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_NONE
            };
            EGLConfig[] configs = new EGLConfig[1];
            int[] numConfigs = new int[1];
            if (!EGL14.eglChooseConfig(display, configAttribs, 0, configs, 0, 1, numConfigs, 0) || numConfigs[0] == 0) {
                b.putString("error", "eglChooseConfig failed: " + EGL14.eglGetError());
                return b;
            }
            b.putInt("num_configs", numConfigs[0]);

            // 4. Create context (the critical test — this is what fails in fork+exec'd WebProcess)
            int[] contextAttribs = {
                EGL14.EGL_CONTEXT_CLIENT_VERSION, 2,
                EGL14.EGL_NONE
            };
            EGLContext context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, contextAttribs, 0);
            if (context == EGL14.EGL_NO_CONTEXT) {
                b.putString("error", "eglCreateContext failed: " + EGL14.eglGetError());
                return b;
            }

            // 5. Create pbuffer surface
            int[] surfAttribs = { EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE };
            EGLSurface surface = EGL14.eglCreatePbufferSurface(display, configs[0], surfAttribs, 0);

            // 6. Make current
            if (!EGL14.eglMakeCurrent(display, surface, surface, context)) {
                b.putString("error", "eglMakeCurrent failed: " + EGL14.eglGetError());
                return b;
            }

            // 7. Get renderer info
            String renderer = android.opengl.GLES20.glGetString(android.opengl.GLES20.GL_RENDERER);
            String glVersion = android.opengl.GLES20.glGetString(android.opengl.GLES20.GL_VERSION);

            // Cleanup
            EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
            EGL14.eglDestroySurface(display, surface);
            EGL14.eglDestroyContext(display, context);
            EGL14.eglTerminate(display);

            b.putString("renderer", renderer);
            b.putString("gl_version", glVersion);
            b.putBoolean("success", true);
            Log.i(TAG, "EGL test PASSED in PID " + android.os.Process.myPid() +
                       ": " + renderer + " / " + glVersion);
        } catch (Exception e) {
            b.putString("error", "Exception: " + e.getMessage());
            Log.e(TAG, "EGL test FAILED", e);
        }
        return b;
    }
}
