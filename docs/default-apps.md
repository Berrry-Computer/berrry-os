# Default Apps: SMS + Dialer

Makes Vibe the system default SMS app and default dialer, so it owns messaging
and calls end to end — receive/send/store SMS, place/answer/hang-up calls, render
the in-call screen. The relevant permissions are already declared
(`SEND_SMS`, `READ_SMS`, `RECEIVE_SMS`, `CALL_PHONE`, `READ_CALL_LOG`,
`READ_CONTACTS`). This is the heaviest surface: each role has a **component
contract** — Java pieces Android requires before it will even offer Vibe the
role — and being default SMS makes Vibe *responsible* for message storage.

Explicitly out of scope: MMS (stubbed), RCS (unavailable), `ROLE_BROWSER`.

## Phasing (do this in order)

```
PHASE 0  read-only, NO role.  Works TODAY with existing perms.
         Query content://sms and content://call_log via _content.js. A
         messaging/call-log viewer with zero new Java. Ship this first to
         de-risk the UI before touching the role contracts.

PHASE 1  send + place.  SmsManager.sendTextMessage; TelecomManager.placeCall /
         ACTION_CALL. Sending SMS works without the role, but received messages
         won't reach us until Phase 2.

PHASE 2  default SMS role.  Receive SMS_DELIVER, write to the SMS provider,
         own the inbox. This is the real commitment.

PHASE 3  default dialer + InCallService.  In-call UI, answer/reject, call
         state. Largest Java piece.

PHASE 4  visual voicemail.  Default dialer enables VisualVoicemailService;
         Java receives carrier/system events and touches VoicemailContract,
         while JS owns inbox UI, policy, playback state, retries, and
         transcription presentation.
```

## Grant (Tier 3 — RoleManager)

See `system-grants.md`. API 29+ uses `RoleManager`; min-sdk 28 needs the legacy
fallback.

```
SMS     29+: roleManager.createRequestRoleIntent(ROLE_SMS) → startActivityForResult
             roleManager.isRoleHeld(ROLE_SMS)
        28:  Telephony.Sms.Intents ACTION_CHANGE_DEFAULT (EXTRA_PACKAGE_NAME)
             Telephony.Sms.getDefaultSmsPackage(ctx) == our pkg
DIALER  29+: createRequestRoleIntent(ROLE_DIALER)
        28:  TelecomManager ACTION_CHANGE_DEFAULT_DIALER / getDefaultDialerPackage
```

`isRoleAvailable` can be false on OEM builds — fall back to legacy or surface
"not supported on this device."

## SMS role contract

Android only offers `ROLE_SMS` to an app that declares **all four**
components below. The system broadcasts/binds to them; the app does **not** need
to be *granted* `BROADCAST_SMS` etc. — those are declared as the
`android:permission` on the receiver so only the system can invoke it.

```xml
<!-- 1. Compose activity: handle sms/smsto/mms/mmsto ACTION_SENDTO -->
<activity android:name="com.vibe.os.VibeNativeActivity" ...>  <!-- reuse main activity -->
  <intent-filter>
    <action android:name="android.intent.action.SENDTO"/>
    <category android:name="android.intent.category.DEFAULT"/>
    <data android:scheme="sms"/>   <data android:scheme="smsto"/>
    <data android:scheme="mms"/>   <data android:scheme="mmsto"/>
  </intent-filter>
</activity>

<!-- 2. SMS_DELIVER receiver (system holds BROADCAST_SMS) -->
<receiver android:name="com.vibe.os.SmsDeliverReceiver"
          android:permission="android.permission.BROADCAST_SMS" android:exported="true">
  <intent-filter><action android:name="android.provider.Telephony.SMS_DELIVER"/></intent-filter>
</receiver>

<!-- 3. MMS WAP_PUSH receiver (stub OK) -->
<receiver android:name="com.vibe.os.MmsWapPushReceiver"
          android:permission="android.permission.BROADCAST_WAP_PUSH" android:exported="true">
  <intent-filter>
    <action android:name="android.provider.Telephony.WAP_PUSH_DELIVER"/>
    <data android:mimeType="application/vnd.wap.mms-message"/>
  </intent-filter>
</receiver>

<!-- 4. Respond-via-message service (quick reply from dialer; stub OK) -->
<service android:name="com.vibe.os.HeadlessSmsSendService"
         android:permission="android.permission.SEND_RESPOND_VIA_MESSAGE" android:exported="true">
  <intent-filter><action android:name="android.intent.action.RESPOND_VIA_MESSAGE"/>
    <data android:scheme="sms"/><data android:scheme="smsto"/>
    <data android:scheme="mms"/><data android:scheme="mmsto"/>
  </intent-filter>
</service>
```

### The storage responsibility

This is the part that bites. **As the default SMS app, the system no longer
writes incoming messages to the SMS provider — Vibe must.** `SmsDeliverReceiver`
gets the raw PDUs in `SMS_DELIVER`, and is responsible for:

```
1. Reassemble multipart PDUs → body, sender, timestamp.
2. Insert into Telephony.Sms.Inbox (content://sms/inbox) via ContentResolver.
3. Notify JS if alive (push via JsProxyHandler/pump) so the open messaging
   widget refreshes; otherwise the widget reads it from the provider next time.
```

A bug here means lost texts. Phase 2 must be careful and well-tested on-device.

Sending (Phase 1): `SmsManager.getDefault().sendTextMessage(addr, null, body,
sentPI, deliveredPI)`, then insert into `Telephony.Sms.Sent`. Multipart bodies
use `divideMessage` + `sendMultipartTextMessage`.

Reading: pure `_content.js` — no role needed (Phase 0).

```js
var content = require('./_content.js');
// threads: content://mms-sms/conversations?simple=true
// messages in a thread:
content.queryAsObjects(env, 'content://sms', ['_id','address','body','date','type','read'],
  'thread_id=?', [String(threadId)], 'date ASC').then(render);
// type: 1=inbox 2=sent ; date: epoch ms
```

## Dialer role contract

```xml
<!-- Dialer UI: handle tel: DIAL/VIEW -->
<activity android:name="com.vibe.os.VibeNativeActivity" ...>
  <intent-filter>
    <action android:name="android.intent.action.DIAL"/>
    <category android:name="android.intent.category.DEFAULT"/>
    <data android:scheme="tel"/>
  </intent-filter>
</activity>

<!-- In-call UI service -->
<service android:name="com.vibe.os.VibeInCallService"
         android:permission="android.permission.BIND_INCALL_SERVICE" android:exported="true">
  <meta-data android:name="android.telecom.IN_CALL_SERVICE_UI" android:value="true"/>
  <intent-filter><action android:name="android.telecom.InCallService"/></intent-filter>
</service>
```

`VibeInCallService extends InCallService`: `onCallAdded(Call)` / `onCallRemoved`
push call state to JS via the pump; the JS dialer widget renders the in-call
screen and drives the `Call`:

```
answer:   call.answer(VideoProfile.STATE_AUDIO_ONLY)
reject:   call.reject(false, null)
hang up:  call.disconnect()
hold:     call.hold() / call.unhold()
dtmf:     call.playDtmfTone(c) / stopDtmfTone()
state:    call.getState()  (RINGING/DIALING/ACTIVE/DISCONNECTED...)  via Call.Callback
```

Placing a call (Phase 1): `TelecomManager.placeCall(uri, extras)` (needs
`CALL_PHONE`, have it) or `ACTION_CALL` intent. Call log: `_content.js` over
`content://call_log/calls` (`READ_CALL_LOG`, have it) — works Phase 0.

The `IN_CALL_SERVICE_UI` meta-data is a manifest boolean, **not** a resource, so
the dialer/SMS roles need **no `res/xml`** — they avoid the aapt2 wrinkle the
a11y service has.

## Visual voicemail contract

Visual voicemail should follow the same rule as calls: Java is a small Android
adapter, JS owns product behavior.

```xml
<service
    android:name="com.vibe.os.VibeVisualVoicemailService"
    android:permission="android.permission.BIND_VISUAL_VOICEMAIL_SERVICE"
    android:exported="true">
  <intent-filter>
    <action android:name="android.telephony.VisualVoicemailService"/>
  </intent-filter>
</service>
```

`VibeVisualVoicemailService extends VisualVoicemailService`. Android binds it
only for the default dialer/visual-voicemail stack. It should normalize
callbacks into small JSON events and either emit them to the JS bus when Vibe is
alive or append a raw event log under `vibe/data/` for JS to replay on next
launch.

Java may do direct platform work that cannot safely live in JS:

```
- receive VisualVoicemailService callbacks
- build source URIs with VoicemailContract.Voicemails.buildSourceUri(package)
- insert/update provider rows when Android requires it during cold start
- perform direct Telephony/Telecom calls requested by JS
- persist raw events before JS is running
```

JS owns everything else:

```
- voicemail inbox UI
- read/unread/archive/delete UX
- retry/backoff policy
- playback state and controls
- transcription display/import
- filtering and notification decisions
- carrier-sync policy once Java exposes the primitive operations
```

Provider rows remain the durable source of truth for the inbox. Vibe-side files
are for raw event logs, debug capture, and replay safety, not a competing
voicemail database.

## JS surface

Thin libs over `_content.js` (reads) + `createProxy` (live events) + a small Java
facade (`SmsManager` / `TelecomManager` / `InCallService` calls).

```
env.sms.threads()             -> [{threadId, address, snippet, date, unread}]
env.sms.messages(threadId)    -> [{id, address, body, date, type, read}]
env.sms.send(addr, body)      -> bool
env.sms.watch(cb)             -> cb(message)   // live incoming (Phase 2)
env.sms.markRead(threadId)    -> bool

env.call.place(number)        -> bool
env.call.log(limit)           -> [{number, type, date, duration}]
env.call.watch(cb)            -> cb(state, call)   // Phase 3, InCallService
env.call.answer() / reject() / hangup() / hold() / dtmf(c)

env.voicemail.list()          -> [{id, number, date, duration, read, hasContent}]
env.voicemail.play(id)        -> bool / playback handle
env.voicemail.markRead(id)    -> bool
env.voicemail.delete(id)      -> bool
env.voicemail.watch(cb)       -> cb(event)     // Phase 4 VVM events
```

## Known limits / risks

```
- Default-SMS storage burden: a bug in SmsDeliverReceiver = lost texts. The
  single biggest risk in this doc. Test exhaustively on-device, keep Phase 2
  behind a flag, and consider mirroring to env.fs as a backup log.
- MMS is genuinely a lot of work (transaction service, APN, content-type
  handling). Stub the receiver, show "MMS not supported" — don't half-build it.
- Emergency calls (911/112) must defer to the platform; don't intercept.
- InCallService is fiddly: audio routing, multiple/conference calls, call
  waiting. Phase 3 should start with single-call answer/hang-up only.
- Visual voicemail is carrier-dependent. A correct service skeleton may still
  receive little or no useful data on some networks until OMTP/carrier sync is
  implemented and tested on the target SIM.
- Role prompts and availability vary by OEM (isRoleAvailable). Always provide
  the legacy ACTION_CHANGE_DEFAULT path for API 28.
- Cross-process cold start: SMS_DELIVER / InCallService may start the process
  with no JS engine/window. Receivers must do their job (write provider, manage call)
  in Java regardless of whether JS is up; JS is a view layer over the providers
  + live events, never the source of truth.
- Becoming default SMS/dialer replaces the stock apps system-wide. On a shared
  test device this is disruptive — only claim the role on the target phone.
```

## Implementation plan

```
PHASE 0 (no role, no new Java):
  vibe/.../lib/_sms.js (read)      +120
  vibe/.../lib/_call.js (read)     +80
  vibe/.../apps/communication/messages@full   +280
  vibe/.../apps/communication/phone@full      +260

PHASE 1 (send/place):
  Java SmsSendHelper / placeCall facade        +80
  _sms.js / _call.js send paths                +60

PHASE 2 (default SMS role):
  Java SmsDeliverReceiver (PDU → provider)     +160
  Java HeadlessSmsSendService (stub)           +30
  Java MmsWapPushReceiver (stub)               +20
  Manifest: 4 components + SENDTO filter       +35
  _grants.js roleSms (see system-grants)        — 
  _sms.js watch (live incoming)                +40

PHASE 3 (default dialer + in-call):
  Java VibeInCallService (+ Call.Callback)     +220
  Manifest: InCallService + tel: DIAL filter   +20
  _call.js in-call control + watch             +90
  apps/communication/phone@full in-call screen +200

PHASE 4 (visual voicemail, JS-heavy):
  Java VibeVisualVoicemailService skeleton     +120
  Manifest: VVM service                         +8
  Java VoicemailContract helper facade          +90
  _voicemail.js list/actions/watch             +140
  apps/communication/voicemail@full inbox UI    +260

Rough total across phases: ~2700 lines, mostly JS + ~900 Java.
```

## Open questions

```
Q1. Reuse VibeNativeActivity for SENDTO/DIAL intents, or a separate routing
    activity that navigates the right widget? Reuse is fewer components but
    means the native activity must inspect the launch intent and nav-push the
    messaging/dialer widget. Proposal: reuse + intent inspection.
Q2. Source of truth for messages: always the SMS provider, or a Vibe-side cache?
    Provider is canonical and survives crashes — read-through, cache only for
    render. Proposal: provider canonical, no separate store.
Q3. Should Phase 2 ship behind a runtime flag so a bad receiver can be disabled
    without losing the role? Proposal: yes — a kill-switch that routes
    SMS_DELIVER straight to the provider with no JS notify if the JS path is
    suspected.
Q4. InCallService gating: dialer is sensitive (can answer/place calls). Same
    trusted-path widget gate as a11y/notif (see a11y doc Q1)? Proposal: yes.
```

## See also

- `docs/system-grants.md` — Tier-3 role request/check, legacy fallback.
- `docs/notification-access.md` — inline reply pairs with the messaging UI.
- `lib/_content.js` — the ContentResolver query path all the reads use.
- `hosts/android/java/com/vibe/os/JsProxyHandler.java` — live SMS/call event delivery.
