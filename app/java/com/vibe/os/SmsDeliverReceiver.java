package com.vibe.os;

import android.content.BroadcastReceiver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import android.util.Log;

/**
 * Receives SMS_DELIVER while Vibe is the default SMS app and writes the message
 * into content://sms. As the default app we OWN this write — the system no
 * longer auto-records inbound SMS, so if this fails the message is lost.
 *
 * The insert fires the SMS ContentObserver in the running app (see
 * data/providers/sms/index.js), so the inbox + open thread refresh live with
 * no polling.
 */
public class SmsDeliverReceiver extends BroadcastReceiver {
    private static final String TAG = "VibeSms";

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_DELIVER_ACTION.equals(intent.getAction())) return;

        try {
            SmsMessage[] msgs = Telephony.Sms.Intents.getMessagesFromIntent(intent);
            if (msgs == null || msgs.length == 0) return;

            String address = msgs[0].getDisplayOriginatingAddress();
            // Multipart SMS arrives as several parts of one logical message —
            // concatenate the bodies in order.
            StringBuilder body = new StringBuilder();
            for (SmsMessage m : msgs) {
                String b = m.getDisplayMessageBody();
                if (b != null) body.append(b);
            }
            long date = msgs[0].getTimestampMillis();
            if (date <= 0) date = System.currentTimeMillis();

            long threadId = Telephony.Threads.getOrCreateThreadId(ctx, address);

            ContentValues v = new ContentValues();
            v.put(Telephony.Sms.ADDRESS, address);
            v.put(Telephony.Sms.BODY, body.toString());
            v.put(Telephony.Sms.DATE, date);
            v.put(Telephony.Sms.READ, 0);
            v.put(Telephony.Sms.SEEN, 0);
            v.put(Telephony.Sms.TYPE, Telephony.Sms.MESSAGE_TYPE_INBOX);
            v.put(Telephony.Sms.THREAD_ID, threadId);

            ctx.getContentResolver().insert(Telephony.Sms.Inbox.CONTENT_URI, v);
        } catch (Throwable t) {
            // Never let a parse/insert failure crash the receiver — that would
            // ANR the SMS broadcast. Log and drop the single message.
            Log.e(TAG, "SmsDeliverReceiver failed", t);
        }
    }
}
