# Berrry as the default phone app

While Berrry holds Android's default-phone-app role (`ROLE_DIALER`), calls
show in Berrry's own in-call screen instead of the system phone app.

## Pieces

- `hosts/android/java/com/vibe/os/VibeInCallService.java` — the `InCallService` Telecom
  binds for every call. Keeps the `Call` objects, exposes `stateJson()` and
  static controls (`answer`, `hangup`, `mute`, `speaker`, `dtmf`), and on
  `onCallAdded` starts the activity with `navigate=app.incall@full()` plus a
  `call` extra (wake and show over the keyguard, the same path as alarms).
  Telecom binding the service exempts it from background activity-start limits.
- Manifest: the service (`BIND_INCALL_SERVICE`, `IN_CALL_SERVICE_UI`) and
  `DIAL` / `tel:` filters on the activity. Android only offers the role to an
  app that has both. No `IN_CALL_SERVICE_RINGING`, so the system plays the ringtone.
- `VibeNativeActivity`: `isDefaultDialer()`, `requestDefaultDialer()` (RoleManager
  on Q+, else `ACTION_CHANGE_DEFAULT_DIALER`), and `takeDialIntent`: a `tel:` link
  opens `app.phone`, which takes the number with `takePendingDial()`.
- `lib/_calls.js` — the JS face of the above. It reports unavailable on other
  hosts and on an APK built before the service.
- `apps/communication/incall@full` — ringing (Decline / Answer), dialing / active
  (duration, Mute, Speaker, Keypad tones, End call), ended (then Back). It polls
  `state()` once a second while shown.
- `apps/communication/phone@full` — a "Use Berrry for calls" bar until the role is
  held, and "Return to call" while a call is live.

## Notes

- Without the role nothing changes: `ACTION_CALL` still opens the system in-call UI.
- An arriving call resets the nav stack to home before it pushes `app.incall`
  (that is how every outside link lands), so ending a call returns to home.
- Testbed: `--fakes` takes `statics: {"com/vibe/os/VibeInCallService.stateJson": "<json>"}`
  and `sync: {"isDefaultDialer": false}` to render each state offscreen.
- Switching back: Android Settings > Apps > Default apps > Phone app.
