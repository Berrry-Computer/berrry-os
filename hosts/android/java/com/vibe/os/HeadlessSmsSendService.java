package com.vibe.os;

import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

/**
 * Handles ACTION_RESPOND_VIA_MESSAGE (the in-call "reply with message" quick
 * responses). Declaring this service is REQUIRED for default-SMS eligibility.
 *
 * P1 STUB: we don't implement quick-reply sending yet, so this is an inert
 * service that satisfies the eligibility check. onBind returns null; a started
 * intent stops the service immediately.
 */
public class HeadlessSmsSendService extends Service {
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        stopSelf(startId);
        return START_NOT_STICKY;
    }
}
