package com.vibe.os;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.telecom.Call;
import android.telecom.CallAudioState;
import android.telecom.DisconnectCause;
import android.telecom.InCallService;
import android.telecom.VideoProfile;
import android.util.Log;

import java.util.ArrayList;
import java.util.List;

/**
 * Berrry's in-call UI while it is the default phone app (ROLE_DIALER). Telecom
 * binds this for every call; we keep the Call objects here and bring the
 * activity up on app.incall@full, which polls stateJson() and drives the call
 * through the static controls below (env.jni.callStaticSync / callStatic).
 *
 * Telecom binding InCallService also exempts us from the background
 * activity-start limits, so an incoming call can open the screen.
 * See docs/phone-default-dialer.md.
 */
public class VibeInCallService extends InCallService {
    private static final String TAG = "VibeCall";
    private static VibeInCallService sInstance;
    private static final List<Call> sCalls = new ArrayList<>();
    private static int sRev = 0;
    /* Why the last call ended, for the "Call ended" screen and the log:
     * {"number":..,"code":n,"label":..,"description":..,"reason":..}. */
    private static String sLastEnded = "null";

    private final Call.Callback callback = new Call.Callback() {
        @Override public void onStateChanged(Call call, int state) {
            synchronized (sCalls) { sRev++; }
            Log.i(TAG, "state " + stateName(state) + " " + handleOf(call));
            if (state == Call.STATE_DISCONNECTED) {
                noteEnded(call);
                synchronized (sCalls) { sCalls.remove(call); }
                call.unregisterCallback(this);
            }
        }
        @Override public void onDetailsChanged(Call call, Call.Details d) {
            synchronized (sCalls) { sRev++; }
        }
    };

    @Override public void onCreate() { super.onCreate(); sInstance = this; }
    @Override public void onDestroy() { if (sInstance == this) sInstance = null; super.onDestroy(); }

    private static String handleOf(Call call) {
        Call.Details d = call.getDetails();
        Uri h = d != null ? d.getHandle() : null;
        return h != null ? h.getSchemeSpecificPart() : "";
    }

    private static void noteEnded(Call call) {
        Call.Details d = call.getDetails();
        DisconnectCause dc = d != null ? d.getDisconnectCause() : null;
        String j = "{\"number\":\"" + esc(handleOf(call)) + "\""
            + ",\"code\":" + (dc != null ? dc.getCode() : -1)
            + ",\"label\":\"" + esc(dc != null && dc.getLabel() != null ? dc.getLabel().toString() : "") + "\""
            + ",\"description\":\"" + esc(dc != null && dc.getDescription() != null ? dc.getDescription().toString() : "") + "\""
            + ",\"reason\":\"" + esc(dc != null ? dc.getReason() : "") + "\"}";
        synchronized (sCalls) { sLastEnded = j; sRev++; }
        Log.i(TAG, "ended " + j);
    }

    @Override
    public void onCallAdded(Call call) {
        synchronized (sCalls) { sCalls.add(call); sRev++; }
        Log.i(TAG, "added " + stateName(call.getState()) + " " + handleOf(call));
        call.registerCallback(callback);
        showUi(this, call.getState() == Call.STATE_RINGING);
    }

    @Override
    public void onCallRemoved(Call call) {
        if (call.getState() == Call.STATE_DISCONNECTED) noteEnded(call);
        call.unregisterCallback(callback);
        synchronized (sCalls) { sCalls.remove(call); sRev++; }
    }

    @Override
    public void onCallAudioStateChanged(CallAudioState s) {
        synchronized (sCalls) { sRev++; }
    }

    private static void showUi(Context ctx, boolean ringing) {
        try {
            Intent i = new Intent(ctx, VibeNativeActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            i.putExtra("navigate", "app.incall@full()");
            // Wake + show over the keyguard, like an alarm.
            i.putExtra("call", ringing ? "ringing" : "active");
            ctx.startActivity(i);
        } catch (Throwable t) {
            Log.w(TAG, "showUi failed", t);
        }
    }

    private static Call find(int index) {
        synchronized (sCalls) {
            return index >= 0 && index < sCalls.size() ? sCalls.get(index) : null;
        }
    }

    private static String esc(String s) {
        if (s == null) return "";
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20) b.append(' ');
            else b.append(c);
        }
        return b.toString();
    }

    private static String stateName(int s) {
        switch (s) {
            case Call.STATE_NEW: return "new";
            case Call.STATE_DIALING: return "dialing";
            case Call.STATE_CONNECTING: return "connecting";
            case Call.STATE_RINGING: return "ringing";
            case Call.STATE_ACTIVE: return "active";
            case Call.STATE_HOLDING: return "holding";
            case Call.STATE_DISCONNECTING: return "disconnecting";
            case Call.STATE_DISCONNECTED: return "ended";
            case Call.STATE_SELECT_PHONE_ACCOUNT: return "select";
            default: return "unknown";
        }
    }

    /**
     * {"bound":bool,"rev":n,"muted":bool,"speaker":bool,"calls":[{"i":0,
     *  "number":"..","name":"..","state":"active","connectMs":n}]}
     * rev changes whenever anything does, so a poller can skip a repaint.
     */
    public static String stateJson() {
        StringBuilder b = new StringBuilder();
        VibeInCallService svc = sInstance;
        CallAudioState a = svc != null ? svc.getCallAudioState() : null;
        synchronized (sCalls) {
            b.append("{\"bound\":").append(svc != null)
             .append(",\"rev\":").append(sRev)
             .append(",\"muted\":").append(a != null && a.isMuted())
             .append(",\"speaker\":").append(a != null && a.getRoute() == CallAudioState.ROUTE_SPEAKER)
             .append(",\"lastEnded\":").append(sLastEnded)
             .append(",\"calls\":[");
            for (int i = 0; i < sCalls.size(); i++) {
                Call c = sCalls.get(i);
                Call.Details d = c.getDetails();
                Uri h = d != null ? d.getHandle() : null;
                if (i > 0) b.append(',');
                b.append("{\"i\":").append(i)
                 .append(",\"number\":\"").append(esc(h != null ? h.getSchemeSpecificPart() : "")).append('"')
                 .append(",\"name\":\"").append(esc(d != null ? d.getCallerDisplayName() : "")).append('"')
                 .append(",\"state\":\"").append(stateName(c.getState())).append('"')
                 .append(",\"connectMs\":").append(d != null ? d.getConnectTimeMillis() : 0)
                 .append('}');
            }
            b.append("]}");
        }
        return b.toString();
    }

    public static void answer(int i) {
        Call c = find(i);
        if (c != null) c.answer(VideoProfile.STATE_AUDIO_ONLY);
    }

    /** Ringing: decline. Otherwise: hang up. */
    public static void hangup(int i) {
        Call c = find(i);
        if (c == null) return;
        if (c.getState() == Call.STATE_RINGING) c.reject(false, null);
        else c.disconnect();
    }

    public static void mute(boolean on) {
        VibeInCallService s = sInstance;
        if (s != null) s.setMuted(on);
    }

    public static void speaker(boolean on) {
        VibeInCallService s = sInstance;
        if (s != null) s.setAudioRoute(on ? CallAudioState.ROUTE_SPEAKER : CallAudioState.ROUTE_WIRED_OR_EARPIECE);
    }

    public static void dtmf(int i, String digit) {
        Call c = find(i);
        if (c == null || digit == null || digit.isEmpty()) return;
        c.playDtmfTone(digit.charAt(0));
        c.stopDtmfTone();
    }
}
