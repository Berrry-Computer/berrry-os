package com.vibe.os;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Receives WAP_PUSH_DELIVER (MMS notifications) while Vibe is the default SMS
 * app. Declaring this receiver is REQUIRED for default-SMS eligibility.
 *
 * P1 STUB: MMS is not stored yet. A real handler must download the MMS from the
 * carrier MMSC over the MMS APN and parse the PDU into content://mms +
 * content://mms/part — that's P2 (see docs/sms-default-app.md). For now we
 * acknowledge the broadcast and drop it, matching today's Vibe (which ignores
 * MMS entirely). Picture / group MMS will not appear until P2.
 */
public class MmsWapPushReceiver extends BroadcastReceiver {
    private static final String TAG = "VibeSms";

    @Override
    public void onReceive(Context ctx, Intent intent) {
        Log.i(TAG, "WAP_PUSH (MMS) received — dropped in P1 (no MMS support yet)");
    }
}
