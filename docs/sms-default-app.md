# Default SMS App — Design

Make Vibe the Android **default SMS app** so the Messages app can own the SMS
store. This fixes three things the non-default build can't do:

- **Sent messages persist reliably** — we write them ourselves instead of
  relying on the OEM telephony stack's non-standard auto-write.
- **Mark-read works** — writing the `read` flag on `content://sms` is only
  honored for the default app (confirmed: a non-default `content.update`
  returns 0 rows even on a known-unread thread).
- **Inbound SMS is ours** — delivered straight to our receiver, no dependence
  on whatever currently writes the store.

## Why this is bigger than a manifest flag

Becoming default **flips ownership of the write path to us**. While Vibe is not
default, the OEM/telephony stack auto-writes incoming + sent SMS to
`content://sms` and our `ContentObserver` (see `data/providers/sms/index.js`
`observe()` and the per-widget `ensureObserver`) just reacts. Once we are
default:

- `SMS_DELIVER` routes **only** to us; the system stops auto-writing inbound.
  Our receiver **must** insert incoming messages or they are lost.
- Our send path **must** insert into `content://sms/sent` (the OEM auto-write
  may stop once a proper default app exists).
- `markRead` (already wired in the provider) **starts working**.

So the optimistic-only sent bubble and the no-op `markRead` both become real
writes we own.

## Decisions (locked)

- **Risk posture: Standard.** The `SMS_DELIVER` receiver writes inbound the
  normal way (`getOrCreateThreadId` + insert into `content://sms/inbox`).
  Verify by testing rather than adding a PDU file-fallback.
- **Sequencing: SMS-default first, MMS as a follow-up.** Ship SMS-as-default
  this cycle. Tackle MMS receive only after confirming the device actually
  routes `WAP_PUSH_DELIVER` to us.

## Eligibility — the four required components

Android only lists an app as a default-SMS candidate if it declares all four.
Manifest: `hosts/android/src/main/AndroidManifest.xml`.

| # | Component | Intent / filter | System permission | P1 behavior |
|---|-----------|-----------------|-------------------|-------------|
| 1 | receiver `SmsDeliverReceiver` | `android.provider.Telephony.SMS_DELIVER` | `BROADCAST_SMS` | parse PDUs, write inbox |
| 2 | receiver `MmsWapPushReceiver` | `WAP_PUSH_DELIVER`, mime `application/vnd.wap.mms-message` | `BROADCAST_WAP_PUSH` | **stub: ack + drop** (P2 fills in) |
| 3 | service `HeadlessSmsSendService` | `android.intent.action.RESPOND_VIA_MESSAGE`, schemes `sms/smsto/mms/mmsto` | `SEND_RESPOND_VIA_MESSAGE` | stub `onBind`→null |
| 4 | activity (main NativeActivity) | `ACTION_SENDTO`, schemes `sms/smsto/mms/mmsto` | — | filter only; deep-link compose is P2 |

The `android:permission` on receivers 1–2 means only the **system** can deliver
those broadcasts to us — it does not grant us anything.

Extra `uses-permission`: keep existing `SEND_SMS` / `READ_SMS` / `RECEIVE_SMS`;
add `RECEIVE_MMS`, `RECEIVE_WAP_PUSH`, `BROADCAST_WAP_PUSH` as needed for
component declarations. `WRITE_SMS` write access comes from being default, not
from the permission alone.

## Become-default flow (Android 12 → RoleManager)

A "Set as default SMS app" button in the Messages app (`apps/communication/
sms@full`) triggers a JNI helper that launches the system chooser:

```
RoleManager.createRequestRoleIntent(RoleManager.ROLE_SMS)
  -> Activity.startActivityForResult(intent, ...)
```

The NativeActivity is an `Activity`, so `startActivityForResult` works; we don't
need to read the result (the role state is observable via `RoleManager
.isRoleHeld`). New JS surface: `data/providers/sms/index.js` gains
`requestDefault(env)` and `isDefault(env)`, backed by an `env.jni` helper.
Reversible: the user can switch the default back in system Settings.

## Data flow once we are default

```
 incoming SMS:
   modem -> SMS_DELIVER -> SmsDeliverReceiver.java
     Telephony.Sms.Intents.getMessagesFromIntent(intent)
     concat multipart bodies
     Telephony.Threads.getOrCreateThreadId(ctx, address)
     insert content://sms/inbox  {address, body, date,
                                   type=1, read=0, thread_id}
     -> ContentObserver wakes the UI (no polling)

 outgoing SMS:
   convo/compose -> provider.send()
     SmsManager.sendTextMessage(...)            (transmit)
     content.insert('content://sms/sent',
       {address, body, date, type=2, read=1})   (store, NEW)
     -> ContentObserver wakes the UI

 read:
   open thread -> provider.markRead()  (now honored)
```

## Files

P1 (SMS-as-default):

- `hosts/android/src/main/AndroidManifest.xml` — +perms, +4 components.
- `hosts/android/java/com/vibe/os/SmsDeliverReceiver.java` — **new**, writes inbound.
- `hosts/android/java/com/vibe/os/MmsWapPushReceiver.java` — **new**, P1 stub.
- `hosts/android/java/com/vibe/os/HeadlessSmsSendService.java` — **new**, stub.
- `hosts/android/jni/jni_bridge_qjs.c` — `env.jni` helper for `requestDefault` / `isDefault`
  (RoleManager). Native build.
- `data/providers/sms/index.js` — `send()` gains `content.insert` of the sent
  row; add `requestDefault()` / `isDefault()`. `markRead()` already present.
- `apps/communication/sms@full/index.js` — "Set as default" affordance (shown
  only when `!isDefault`).
- `widgets/view/sms_convo@full/index.js` — no change (markRead already wired).

P2 (MMS — separate cycle): vendored MMS PDU parser (hidden
`com.google.android.mms.pdu.*` equivalent, ~30 files), `downloadMultimedia
Message` over the MMS APN, writes to `content://mms` + `content://mms/part`,
and image-part rendering in `sms_convo`.

## Risks / callouts

- **We own inbound-write.** A bug in `SmsDeliverReceiver` = lost texts. Keep it
  defensive; the `ContentObserver` refresh path is unchanged so a successful
  insert still surfaces immediately.
- **MMS dropped while default in P1.** The stub acks and ignores WAP_PUSH, so
  picture/group MMS are not stored until P2. (Today's Vibe ignores MMS anyway.)
- **This OEM stack is non-standard** — it auto-writes SMS without us being
  default. How it behaves once we *seize* default (inbound routing, MMS) is
  unknown until tested on-device.
- **Requires an APK rebuild + reinstall.** Box pipeline, `release.keystore`
  signing, and the versionCode bump are already sorted (see
  `docs/ascii-box-builds.md` and the memory `reference_box_builds.md`).

## Test plan (P1, on-device after install + set-default)

1. Set Vibe as default via the new button; confirm `isDefault` flips true.
2. **Inbound:** receive a real SMS → appears in the thread live (observer), is
   stored (survives reopen + process restart).
3. **Outbound:** send → bubble appears, stored in `content://sms/sent`, survives
   reopen + process restart.
4. **Mark-read:** open an unread thread → inbox dot clears AND the system unread
   badge clears; `markRead` returns rows > 0.
5. **Failure path (already shipped):** send with no signal → text kept, button
   shows Retry, "Send failed" notice.
6. Switch default back in Settings → confirm Vibe degrades gracefully to the
   current observer/poll behavior.
