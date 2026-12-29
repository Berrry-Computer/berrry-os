// _android.js — Android API helpers via env.jni bridge
// Usage: var android = require('./_android.js');

// --- Haptics ---

// iOS: the JS port over env.objc (lib/objc/haptics.js) in the DIY build, else
// env.haptics (hosts/ios/HapticController.m); Objc.portsOn (lib/_objc.js) has
// the kill switch. Android has neither and uses the Vibrator below.
var _hapticsPortFailed = false;
function _haptics(env) {
  if (!_hapticsPortFailed && require('_objc').portsOn(env)) {
    try {
      var port = require('objc/haptics').get(env);
      if (port) return port;
    } catch (e) {
      _hapticsPortFailed = true;
      env.log('haptics: objc port failed, using env.haptics: ' + (e && e.message || e));
    }
  }
  return (env && env.haptics && env.haptics.play) ? env.haptics : null;
}

// android.vibrate(env, ms) — single vibration pulse
function vibrate(env, ms) {
  if (!ms || ms <= 0) return;
  var hap = _haptics(env);
  if (hap) return hap.play([0, ms]);
  if (!env || !env.jni) return;
  env.jni.getService('vibrator', function(err, vib) {
    if (err) return;
    env.jni.callStatic('android/os/VibrationEffect', 'createOneShot',
      '(JI)Landroid/os/VibrationEffect;', [ms, -1], function(err, effect) {
        if (err) { env.jni.release(vib); return; }
        env.jni.call(vib, 'vibrate', '(Landroid/os/VibrationEffect;)V', [effect], function() {
          env.jni.release(effect);
          env.jni.release(vib);
        });
      });
  });
}

// android.vibratePattern(env, pattern) — pattern: [wait, vibe, wait, vibe, ...]
function vibratePattern(env, pattern) {
  if (!pattern || pattern.length === 0) return;
  var hap = _haptics(env);
  if (hap) return hap.play(pattern);
  if (!env || !env.jni) return;

  env.jni.newArray('long', pattern.length, function(err, arr) {
    if (err) return;

    var pending = pattern.length;
    for (var i = 0; i < pattern.length; i++) {
      (function(idx) {
        env.jni.setElement(arr, idx, pattern[idx], function() {
          pending--;
          if (pending === 0) {
            // All elements set — create waveform and vibrate
            env.jni.getService('vibrator', function(err, vib) {
              if (err) { env.jni.release(arr); return; }
              env.jni.callStatic('android/os/VibrationEffect', 'createWaveform',
                '([JI)Landroid/os/VibrationEffect;', [arr, -1], function(err, effect) {
                  env.jni.release(arr);
                  if (err) { env.jni.release(vib); return; }
                  env.jni.call(vib, 'vibrate', '(Landroid/os/VibrationEffect;)V', [effect], function() {
                    env.jni.release(effect);
                    env.jni.release(vib);
                  });
                });
            });
          }
        });
      })(i);
    }
  });
}

// --- Screen ---

// android.stopVibrate(env) — stop a pattern now (iOS: the port and env.haptics;
// nothing on Android, as before).
function stopVibrate(env) {
  if (!_hapticsPortFailed && require('_objc').portsOn(env)) {
    try { var port = require('objc/haptics').get(env); if (port) port.stop(); } catch (e) { /* native below */ }
  }
  if (env && env.haptics && env.haptics.stop) env.haptics.stop();
}

// android.keepScreenOn(env, on) — hold the screen on (navigation), or let it
// sleep again. A SCREEN_DIM wake lock through PowerManager: it can be taken
// from the JS thread, where the window flag (FLAG_KEEP_SCREEN_ON) would need
// the UI thread and a Java change. The pinned lock is parked in
// cacheShared('_screenWake') so it survives a hot reload and anyone can let
// it go; it lapses by itself after 4 h. On iOS (DIY build) it is
// UIApplication.idleTimerDisabled through env.objc (lib/_objc.js). Returns
// false where neither exists.
var SCREEN_DIM_WAKE_LOCK = 6, SCREEN_WAKE_MAX_MS = 4 * 3600 * 1000;
var _wakePending = false, _wakeOff = false;
function keepScreenOn(env, on) {
  if (env && !env.jni && env.objc) return require('_objc').keepScreenOn(env, on);
  if (!env || !env.jni || !env.jni.getService || !env.jni.pin || !env.cacheShared) return false;
  var held = env.cacheShared('_screenWake');
  if (!on) {
    if (_wakePending) _wakeOff = true;
    if (held) {
      env.cacheShared('_screenWake', null);
      env.jni.call(held, 'release', '()V', [], function() { env.jni.release(held); });
    }
    return true;
  }
  _wakeOff = false;
  if (held || _wakePending) return true;
  _wakePending = true;
  env.jni.getService('power', function(err, pm) {
    if (err || !pm || pm < 1) { _wakePending = false; return; }
    env.jni.call(pm, 'newWakeLock', '(ILjava/lang/String;)Landroid/os/PowerManager$WakeLock;',
      [SCREEN_DIM_WAKE_LOCK, 'vibe:screen'], function(e2, wl) {
        env.jni.release(pm);
        if (e2 || !wl || wl < 1) { _wakePending = false; return; }
        var n = env.jni.pin(wl);
        env.jni.call(n, 'setReferenceCounted', '(Z)V', [false], function() {
          env.jni.call(n, 'acquire', '(J)V', [SCREEN_WAKE_MAX_MS], function() {
            _wakePending = false;
            // Let go while we were acquiring: release now.
            if (_wakeOff) { _wakeOff = false; env.jni.call(n, 'release', '()V', [], function() { env.jni.release(n); }); }
            else env.cacheShared('_screenWake', n);
          });
        });
      });
  });
  return true;
}

// --- Intents ---

// android.openUrl(env, url) — open URL in default browser
function openUrl(env, url) {
  if (env.openUrl) return env.openUrl(url);
  if (!url) return;
  var activity = env.jni.getActivity();

  env.jni.callStatic('android/net/Uri', 'parse',
    '(Ljava/lang/String;)Landroid/net/Uri;', [url], function(err, uri) {
      if (err) return;

      env.jni.findClass('android/content/Intent', function(err, intentCls) {
        if (err) { env.jni.release(uri); return; }

        env.jni.newObject(intentCls, '(Ljava/lang/String;Landroid/net/Uri;)V',
          ['android.intent.action.VIEW', uri], function(err, intent) {
            env.jni.release(intentCls);
            env.jni.release(uri);
            if (err) return;

            // addFlags(FLAG_ACTIVITY_NEW_TASK = 0x10000000)
            env.jni.call(intent, 'addFlags', '(I)Landroid/content/Intent;',
              [0x10000000], function(err) {
                env.jni.call(activity, 'startActivity',
                  '(Landroid/content/Intent;)V', [intent], function(err) {
                    env.jni.release(intent);
                    if (err) env.log('openUrl error: ' + err);
                  });
              });
          });
      });
    });
}

// android.openSettings(env, action) — launch a system Settings screen by its
// intent action, e.g. 'android.settings.ACCESSIBILITY_SETTINGS'. Same shape as
// openUrl but a bare-action Intent (no data URI).
function openSettings(env, action, cb) {
  if (!action || !env.jni) { if (cb) cb('Android settings unavailable'); return; }
  var activity = env.jni.getActivity();

  env.jni.findClass('android/content/Intent', function(err, intentCls) {
    if (err) { if (cb) cb(err); return; }
    env.jni.newObject(intentCls, '(Ljava/lang/String;)V', [action], function(err, intent) {
      env.jni.release(intentCls);
      if (err || !intent) { if (cb) cb(err || 'No intent'); return; }
      // addFlags(FLAG_ACTIVITY_NEW_TASK = 0x10000000)
      env.jni.call(intent, 'addFlags', '(I)Landroid/content/Intent;', [0x10000000], function() {
        env.jni.call(activity, 'startActivity', '(Landroid/content/Intent;)V', [intent], function(err) {
          env.jni.release(intent);
          if (err) env.log('openSettings error: ' + err);
          if (cb) cb(err || null);
        });
      });
    });
  });
}

// --- System settings (Settings.System/Secure/Global) ---
// ns is 'System' | 'Secure' | 'Global'. Reads need no permission; writes need
// WRITE_SETTINGS (System) or WRITE_SECURE_SETTINGS (Secure/Global), so putInt/
// putFloat return false (or err) for an ungranted app -- callers must handle
// that and fall back to a Settings deep-link via openSettings.

// android.settingsGetInt(env, ns, key, def, cb) -> cb(err, val)
function settingsGetInt(env, ns, key, def, cb) {
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [],
    function(e, cr) {
      if (e || !cr) { if (cb) cb(e || 'no cr', null); return; }
      env.jni.callStatic('android/provider/Settings$' + ns, 'getInt',
        '(Landroid/content/ContentResolver;Ljava/lang/String;I)I',
        [cr, key, def], function(er, val) {
          env.jni.release(cr);            // release AFTER the read completes
          if (cb) cb(er, val);
        });
    });
}

// android.settingsPutInt(env, ns, key, val, cb) -> cb(err, ok)
function settingsPutInt(env, ns, key, val, cb) {
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [],
    function(e, cr) {
      if (e || !cr) { if (cb) cb(e || 'no cr', false); return; }
      env.jni.callStatic('android/provider/Settings$' + ns, 'putInt',
        '(Landroid/content/ContentResolver;Ljava/lang/String;I)Z',
        [cr, key, val], function(er, ok) {
          env.jni.release(cr);
          if (cb) cb(er, !!ok);
        });
    });
}

// android.settingsPutFloat(env, ns, key, val, cb) -> cb(err, ok)
function settingsPutFloat(env, ns, key, val, cb) {
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [],
    function(e, cr) {
      if (e || !cr) { if (cb) cb(e || 'no cr', false); return; }
      env.jni.callStatic('android/provider/Settings$' + ns, 'putFloat',
        '(Landroid/content/ContentResolver;Ljava/lang/String;F)Z',
        [cr, key, val], function(er, ok) {
          env.jni.release(cr);
          if (cb) cb(er, !!ok);
        });
    });
}

// android.shareText(env, text, [title]) — fire an ACTION_SEND chooser so the
// user can push `text` to any app (messages, mail, notes, ...). Pure JNI, the
// same shape as openUrl but SEND + EXTRA_TEXT + createChooser. On iOS env.share
// opens the system share sheet instead. Gate callers on hostSupports(env,
// 'share') or hasJni(env) || env.share; the Kindle host has neither.
function shareText(env, text, title) {
  if (!text) return;
  if (env.share) return env.share(text, title);   // iOS share sheet
  var activity = env.jni.getActivity();

  env.jni.findClass('android/content/Intent', function(err, intentCls) {
    if (err) return;

    // new Intent(Intent.ACTION_SEND)
    env.jni.newObject(intentCls, '(Ljava/lang/String;)V',
      ['android.intent.action.SEND'], function(err, intent) {
        if (err) { env.jni.release(intentCls); return; }

        env.jni.call(intent, 'setType', '(Ljava/lang/String;)Landroid/content/Intent;',
          ['text/plain'], function(err) {
            if (err) { env.jni.release(intent); env.jni.release(intentCls); return; }

            // putExtra(Intent.EXTRA_TEXT, text)
            env.jni.call(intent, 'putExtra',
              '(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;',
              ['android.intent.extra.TEXT', text], function(err) {
                if (err) { env.jni.release(intent); env.jni.release(intentCls); return; }

                // Intent.createChooser(intent, title) -> a fresh chooser Intent
                env.jni.callStatic('android/content/Intent', 'createChooser',
                  '(Landroid/content/Intent;Ljava/lang/CharSequence;)Landroid/content/Intent;',
                  [intent, title || 'Share'], function(err, chooser) {
                    env.jni.release(intent);
                    env.jni.release(intentCls);
                    if (err) return;

                    // addFlags(FLAG_ACTIVITY_NEW_TASK = 0x10000000)
                    env.jni.call(chooser, 'addFlags', '(I)Landroid/content/Intent;',
                      [0x10000000], function(err) {
                        env.jni.call(activity, 'startActivity',
                          '(Landroid/content/Intent;)V', [chooser], function(err) {
                            env.jni.release(chooser);
                            if (err) env.log('shareText error: ' + err);
                          });
                      });
                  });
              });
          });
      });
  });
}

// --- App drawer: enumerate + launch installed Android apps ---
//
// The HOME intent-filter claims the launcher ROLE, but Berry had no way to open
// other installed apps. These two make it a real launcher. LauncherApps is used
// (not PackageManager+ResolveInfo) because every field is a METHOD call, so the
// async env.jni chain mirrors wifi@full and needs zero instance-field reads.
// Gate callers on hasJni(env); no-op on Kindle.

// android.listApps(env, cb) -> cb(err, [{label, pkg}]) sorted by label.
// Mirrors the wifi pattern: async JNI chain, gather into an array with a
// pending counter, call back once. Store the result in a MODULE var in the
// caller (env.state/env.cache no-op inside these jni callbacks).
function listApps(env, cb) {
  if (!hasJni(env)) { if (cb) cb('no jni', null); return; }
  var activity = env.jni.getActivity();

  env.jni.call(activity, 'getSystemService',
    '(Ljava/lang/String;)Ljava/lang/Object;', ['launcherapps'], function(err, la) {
      if (err || !la) { if (cb) cb(err || 'no launcherapps', null); return; }

      env.jni.callStatic('android/os/Process', 'myUserHandle',
        '()Landroid/os/UserHandle;', [], function(e1, user) {
          if (e1 || !user) { env.jni.release(la); if (cb) cb(e1 || 'no user', null); return; }

          // getActivityList(null, user) -> all launchable activities for this user
          env.jni.call(la, 'getActivityList',
            '(Ljava/lang/String;Landroid/os/UserHandle;)Ljava/util/List;',
            [null, user], function(e2, list) {
              env.jni.release(user);
              env.jni.release(la);
              if (e2 || !list) { if (cb) cb(e2 || 'no list', null); return; }

              env.jni.call(list, 'size', '()I', [], function(e3, n) {
                if (e3 || !n) { env.jni.release(list); if (cb) cb(null, []); return; }

                var apps = [];
                var pending = n;
                function done() {
                  if (--pending === 0) {
                    env.jni.release(list);
                    apps.sort(function(a, b) {
                      var al = a.label.toLowerCase(), bl = b.label.toLowerCase();
                      return al < bl ? -1 : al > bl ? 1 : 0;
                    });
                    if (cb) cb(null, apps);
                  }
                }

                for (var i = 0; i < n; i++) {
                  env.jni.call(list, 'get', '(I)Ljava/lang/Object;', [i], function(e4, info) {
                    // getComponentName().getPackageName() -> pkg (String auto-converts)
                    env.jni.call(info, 'getComponentName',
                      '()Landroid/content/ComponentName;', [], function(e5, cn) {
                        function withPkg(pkg) {
                          // getLabel() -> CharSequence. The bridge auto-converts
                          // a String-runtime return straight to a JS string
                          // (make_result_from_return in hosts/android/jni/jni_bridge_qjs.c), and app labels ARE Strings, so
                          // lbl is usually the text already. Only a rare non-
                          // String CharSequence comes back as a handle to
                          // toString.
                          env.jni.call(info, 'getLabel', '()Ljava/lang/CharSequence;', [], function(e6, lbl) {
                            if (e6 || lbl == null) { env.jni.release(info); done(); return; }
                            if (typeof lbl === 'string') {
                              env.jni.release(info);
                              if (lbl) apps.push({ label: lbl, pkg: pkg || '' });
                              done();
                              return;
                            }
                            env.jni.call(lbl, 'toString', '()Ljava/lang/String;', [], function(e7, label) {
                              env.jni.release(lbl);
                              env.jni.release(info);
                              if (label) apps.push({ label: String(label), pkg: pkg || '' });
                              done();
                            });
                          });
                        }
                        if (e5 || !cn) { withPkg(''); return; }
                        env.jni.call(cn, 'getPackageName', '()Ljava/lang/String;', [], function(e8, pkg) {
                          env.jni.release(cn);
                          withPkg(pkg || '');
                        });
                      });
                  });
                }
              });
            });
        });
    });
}

// android.launchApp(env, pkg) — open an installed app by package name via its
// launcher intent. No-op (logged) if the package has no launchable activity.
function launchApp(env, pkg, cb) {
  if (!pkg || !hasJni(env)) { if (cb) cb('App launching unavailable'); return; }
  var activity = env.jni.getActivity();

  env.jni.call(activity, 'getPackageManager',
    '()Landroid/content/pm/PackageManager;', [], function(err, pm) {
      if (err || !pm) { if (cb) cb(err || 'No package manager'); return; }

      env.jni.call(pm, 'getLaunchIntentForPackage',
        '(Ljava/lang/String;)Landroid/content/Intent;', [pkg], function(e1, intent) {
          env.jni.release(pm);
          if (e1 || !intent) { env.log('launchApp: no launch intent for ' + pkg); if (cb) cb(e1 || 'App not installed'); return; }

          // addFlags(FLAG_ACTIVITY_NEW_TASK = 0x10000000)
          env.jni.call(intent, 'addFlags', '(I)Landroid/content/Intent;',
            [0x10000000], function() {
              env.jni.call(activity, 'startActivity',
                '(Landroid/content/Intent;)V', [intent], function(e2) {
                  env.jni.release(intent);
                  if (e2) env.log('launchApp error: ' + e2);
                  if (cb) cb(e2 || null);
                });
            });
        });
    });
}

// android.appIconLuma(env, pkg, size, cb) -> cb(err, Uint8Array luma[size*size])
// Rasterize an app's launcher icon to an 8-bit grayscale buffer that
// ctx.blitLuma can dither onto the e-ink fb. Pipeline:
//   getApplicationIcon -> Drawable
//   -> draw onto an ARGB_8888 Bitmap via a Canvas
//   -> copyPixelsToBuffer(direct ByteBuffer) -> readBuffer -> RGBA
//   -> composite over white by alpha, luma-weight -> grayscale
// ~12 async jni calls; caller should cache the result per pkg (icons don't
// change) and rasterize lazily for visible tiles only.
function appIconLuma(env, pkg, size, cb) {
  if (!pkg || !hasJni(env)) { if (cb) cb('no jni'); return; }
  var S = size | 0;
  if (S < 1) { if (cb) cb('bad size'); return; }
  var activity = env.jni.getActivity();

  env.jni.call(activity, 'getPackageManager',
    '()Landroid/content/pm/PackageManager;', [], function(e0, pm) {
      if (e0 || !pm) { if (cb) cb(e0 || 'no pm'); return; }

      env.jni.call(pm, 'getApplicationIcon',
        '(Ljava/lang/String;)Landroid/graphics/drawable/Drawable;', [pkg], function(e1, dr) {
          env.jni.release(pm);
          if (e1 || !dr) { if (cb) cb(e1 || 'no icon'); return; }

          // Bitmap.Config.ARGB_8888 (enum handle)
          env.jni.getStaticField('android/graphics/Bitmap$Config', 'ARGB_8888',
            'Landroid/graphics/Bitmap$Config;', function(e2, cfg) {
              if (e2 || !cfg) { env.jni.release(dr); if (cb) cb(e2 || 'no cfg'); return; }

              env.jni.callStatic('android/graphics/Bitmap', 'createBitmap',
                '(IILandroid/graphics/Bitmap$Config;)Landroid/graphics/Bitmap;',
                [S, S, cfg], function(e3, bmp) {
                  env.jni.release(cfg);
                  if (e3 || !bmp) { env.jni.release(dr); if (cb) cb(e3 || 'no bmp'); return; }

                  env.jni.findClass('android/graphics/Canvas', function(e4, canvasCls) {
                    if (e4 || !canvasCls) { env.jni.release(bmp); env.jni.release(dr); if (cb) cb(e4 || 'no canvasCls'); return; }

                    env.jni.newObject(canvasCls, '(Landroid/graphics/Bitmap;)V', [bmp], function(e5, canvas) {
                      env.jni.release(canvasCls);
                      if (e5 || !canvas) { env.jni.release(bmp); env.jni.release(dr); if (cb) cb(e5 || 'no canvas'); return; }

                      // Guard: some icons come back as an 8-byte/px (F16/wide-
                      // gamut) bitmap, so the RGBA parse + buffer size below
                      // (S*S*4) don't apply -- skip to the monogram instead of
                      // overflowing copyPixelsToBuffer.
                      env.jni.call(bmp, 'getByteCount', '()I', [], function(eBC, byteCount) {
                        if (!eBC && byteCount && byteCount !== S * S * 4) {
                          env.jni.release(canvas); env.jni.release(dr); env.jni.release(bmp);
                          if (cb) cb('unsupported bitmap fmt (' + byteCount + 'B)');
                          return;
                        }
                      env.jni.call(dr, 'setBounds', '(IIII)V', [0, 0, S, S], function() {
                        env.jni.call(dr, 'draw', '(Landroid/graphics/Canvas;)V', [canvas], function(e6) {
                          env.jni.release(canvas);
                          env.jni.release(dr);
                          if (e6) { env.jni.release(bmp); if (cb) cb(e6); return; }

                          // ByteBuffer.allocateDirect(S*S*4)
                          env.jni.callStatic('java/nio/ByteBuffer', 'allocateDirect',
                            '(I)Ljava/nio/ByteBuffer;', [S * S * 4], function(e7, bb) {
                              if (e7 || !bb) { env.jni.release(bmp); if (cb) cb(e7 || 'no bb'); return; }

                              env.jni.call(bmp, 'copyPixelsToBuffer', '(Ljava/nio/Buffer;)V', [bb], function(e8) {
                                env.jni.release(bmp);
                                if (e8) { env.jni.release(bb); if (cb) cb(e8); return; }

                                // rewind: copyPixelsToBuffer leaves position at end,
                                // so remaining would be 0 without this.
                                env.jni.call(bb, 'rewind', '()Ljava/nio/Buffer;', [], function(e9, bb2) {
                                  var rgba = new Uint8Array(S * S * 4);
                                  var got = env.jni.readBuffer(bb, rgba);
                                  if (bb2) env.jni.release(bb2);
                                  env.jni.release(bb);
                                  if (!got) { if (cb) cb('readBuffer empty'); return; }

                                  var luma = new Uint8Array(S * S);
                                  for (var p = 0; p < S * S; p++) {
                                    var o = p * 4;
                                    var r = rgba[o], g = rgba[o + 1], bl = rgba[o + 2], al = rgba[o + 3];
                                    var lum = (r * 77 + g * 150 + bl * 29) >> 8;   // ~0.299/0.587/0.114
                                    // composite over white background by alpha
                                    luma[p] = (lum * al + 255 * (255 - al)) / 255 | 0;
                                  }
                                  if (cb) cb(null, luma);
                                });
                              });
                            });
                        });
                      });
                      });
                    });
                  });
                });
            });
        });
    });
}

// --- Clipboard ---

// android.clipboardSet(env, text, callback)
function clipboardSet(env, text, cb) {
  if (!env.jni && env.clipboard) { var ok = env.clipboard.set(text || ""); if (cb) cb(ok ? null : "Clipboard write failed"); return; }
  if (!text) return;

  env.jni.getService('clipboard', function(err, cm) {
    if (err) { if (cb) cb(err); return; }

    env.jni.callStatic('android/content/ClipData', 'newPlainText',
      '(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;',
      ['', text], function(err, clip) {
        if (err) { env.jni.release(cm); if (cb) cb(err); return; }

        env.jni.call(cm, 'setPrimaryClip', '(Landroid/content/ClipData;)V',
          [clip], function(err) {
            env.jni.release(clip);
            env.jni.release(cm);
            if (cb) cb(err);
          });
      });
  });
}

// android.clipboardGet(env, callback) — callback(err, text)
function clipboardGet(env, cb) {
  if (!env.jni && env.clipboard) { if (cb) cb(null, env.clipboard.get()); return; }
  if (!cb) return;
  var activity = env.jni.getActivity();

  env.jni.getService('clipboard', function(err, cm) {
    if (err) { cb(err, null); return; }

    env.jni.call(cm, 'getPrimaryClip', '()Landroid/content/ClipData;', [], function(err, clip) {
      if (err || clip < 0) { env.jni.release(cm); cb(err, null); return; }

      env.jni.call(clip, 'getItemCount', '()I', [], function(err, count) {
        if (err || count < 1) {
          env.jni.release(clip);
          env.jni.release(cm);
          cb(err, null);
          return;
        }

        env.jni.call(clip, 'getItemAt', '(I)Landroid/content/ClipData$Item;', [0], function(err, item) {
          env.jni.release(clip);
          if (err || item < 0) { env.jni.release(cm); cb(err, null); return; }

          env.jni.call(item, 'coerceToText', '(Landroid/content/Context;)Ljava/lang/CharSequence;', [activity], function(err, cs) {
            env.jni.release(item);
            if (err || cs < 0) { env.jni.release(cm); cb(err, null); return; }

            env.jni.call(cs, 'toString', '()Ljava/lang/String;', [], function(err, text) {
              env.jni.release(cs);
              env.jni.release(cm);
              if (err) cb(err, null);
              else cb(null, text);
            });
          });
        });
      });
    });
  });
}

// --- Location ---

// android.locationRequest(env, callback) — callback(err, {lat, lon, accuracy, timestamp})
function locationRequest(env, cb) {
  var activity = env.jni.getActivity();

  env.jni.getService('location', function(err, lm) {
    if (err) { if (cb) cb(err); return; }

    // Try GPS then network
    tryProvider(env, activity, lm, 'gps', function(err, loc) {
      if (!err && loc) {
        env.jni.release(lm);
        if (cb) cb(null, loc);
      } else {
        tryProvider(env, activity, lm, 'network', function(err, loc) {
          env.jni.release(lm);
          if (cb) cb(err, loc);
        });
      }
    });
  });
}

function requestLocationPermission(env, activity, cb) {
  env.jni.newArray('java/lang/String', 2, function(err, perms) {
    if (err) { cb('array creation failed'); return; }
    env.jni.setElement(perms, 0, 'android.permission.ACCESS_FINE_LOCATION', function() {
      env.jni.setElement(perms, 1, 'android.permission.ACCESS_COARSE_LOCATION', function() {
        env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
          [perms, 1], function(err) {
            env.jni.release(perms);
            cb(err);
          });
      });
    });
  });
}

function tryProvider(env, activity, lm, provider, cb) {
  // Check permission first
  env.jni.call(activity, 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.ACCESS_FINE_LOCATION'],
    function(err, result) {
      if (err || result !== 0) {
        requestLocationPermission(env, activity, function() {});
        cb('no permission', null);
        return;
      }

      env.jni.call(lm, 'getLastKnownLocation',
        '(Ljava/lang/String;)Landroid/location/Location;', [provider],
        function(err, loc) {
          if (err || loc < 0) { cb(err, null); return; }

          // Extract lat/lon/accuracy/time from Location object
          env.jni.call(loc, 'getLatitude', '()D', [], function(err, lat) {
            env.jni.call(loc, 'getLongitude', '()D', [], function(err, lon) {
              env.jni.call(loc, 'getAccuracy', '()F', [], function(err, acc) {
                env.jni.call(loc, 'getTime', '()J', [], function(err, ts) {
                  env.jni.release(loc);
                  cb(null, { lat: lat, lon: lon, accuracy: acc, timestamp: ts, valid: true });
                });
              });
            });
          });
        });
    });
}

// --- MediaPlayer (Radio) ---

// android.radioPlay(env, state, url, [cb]) — creates MediaPlayer, stores handle
// in state._playerHandle. Sets state.buffering while connecting; cb(err) fires
// on failure (err is a short string) or cb(null) once playback starts.
function radioPlay(env, state, url, cb) {
  if (state._playerHandle > 0) {
    radioStop(env, state);
  }
  // Generation token: prepare() can take seconds on a slow stream. A second
  // radioPlay (or radioStop) during that window bumps _playSeq, so the stale
  // in-flight request releases its player instead of starting a duplicate.
  var seq = state._playSeq = (state._playSeq || 0) + 1;
  state.playing = true;
  state.buffering = true;
  if (env.log) env.log('radio: play seq=' + seq + ' url=' + String(url || '').slice(0, 96));

  function stale() { return state._playSeq !== seq; }

  // release() also stops playback if the player already started
  function discard(mp) {
    env.jni.call(mp, 'release', '()V', [], function() { env.jni.release(mp); });
  }

  function fail(err, mp) {
    if (mp) discard(mp);
    if (stale()) return; // a newer play/stop owns state now
    state.playing = false;
    state.buffering = false;
    if (env.log) env.log('radio: play failed seq=' + seq + ' err=' + String(err || 'playback failed').slice(0, 120));
    if (cb) cb(String(err || 'playback failed'));
  }

  env.jni.findClass('android/media/MediaPlayer', function(err, cls) {
    if (err) { fail(err); return; }
    if (stale()) { env.jni.release(cls); return; }

    env.jni.newObject(cls, '()V', [], function(err, mp) {
      env.jni.release(cls);
      if (err) { fail(err); return; }
      if (stale()) { discard(mp); return; }

      env.jni.call(mp, 'setDataSource', '(Ljava/lang/String;)V', [url], function(err) {
        if (err) { fail(err, mp); return; }
        env.jni.call(mp, 'setAudioStreamType', '(I)V', [3], function() {
          if (env.log) env.log('radio: prepare start seq=' + seq);
          env.jni.call(mp, 'prepare', '()V', [], function(err) {
            if (err) { fail(err, mp); return; }
            if (stale()) { discard(mp); return; }
            env.jni.call(mp, 'start', '()V', [], function(err) {
              if (err) { fail(err, mp); return; }
              if (stale()) { discard(mp); return; }
              state._playerHandle = mp;
              // Park the live handle in env.cache: it survives hot reload /
              // JS context reload (same lifetime as the JNI handle itself), so a
              // re-init'd widget can re-adopt the playing stream instead of
              // orphaning it. env.state is reset on init and can't carry it.
              if (env.cache) env.cache('radioHandle', mp);
              state.playing = true;
              state.buffering = false;
              var vol = (state.volume || 100) / 100;
              env.jni.call(mp, 'setVolume', '(FF)V', [vol, vol], function() {});
              if (env.log) env.log('radio: start ok seq=' + seq + ' handle=' + mp);
              if (cb) cb(null);
            });
          });
        });
      });
    });
  });
}

// android.radioStop(env, state)
function radioStop(env, state) {
  state._playSeq = (state._playSeq || 0) + 1; // cancel any in-flight radioPlay
  if (env.log) env.log('radio: stop seq=' + state._playSeq + ' handle=' + state._playerHandle);
  state.playing = false;
  state.buffering = false;
  if (state._playerHandle > 0) {
    var mp = state._playerHandle;
    state._playerHandle = -1;
    if (env.cache) env.cache('radioHandle', null);
    env.jni.call(mp, 'stop', '()V', [], function() {
      env.jni.call(mp, 'release', '()V', [], function() {
        env.jni.release(mp);
      });
    });
  }
}

// android.radioAdopt(env, state) — re-attach a stream that survived hot
// reload. Returns true if a live player was adopted from env.cache; false
// means there is no player (or the process restarted and the handle died
// with it) and state should be reset the old way.
function radioAdopt(env, state) {
  var mp = env.cache && env.cache('radioHandle');
  if (typeof mp === 'number' && mp > 0) {
    state._playerHandle = mp;
    state.playing = true;
    state.buffering = false;
    return true;
  }
  return false;
}

// android.radioSetVolume(env, state, vol) — vol 0.0-1.0
function radioSetVolume(env, state, vol) {
  if (state._playerHandle > 0) {
    env.jni.call(state._playerHandle, 'setVolume', '(FF)V', [vol, vol], function() {});
  }
}

// android.radioIsPlaying(env, state, cb) — cb(true|false). MediaPlayer gives
// us no callback when an HTTP stream silently dies (WiFi<->cellular switch,
// remote drop), so the widget polls this and re-tunes when it goes false.
// false if there is no live handle.
function radioIsPlaying(env, state, cb) {
  if (!(state._playerHandle > 0)) { cb(false); return; }
  env.jni.call(state._playerHandle, 'isPlaying', '()Z', [], function(err, v) {
    cb(!err && !!v);
  });
}

// Request CAMERA (+ optional RECORD_AUDIO) at runtime. Mirrors
// requestLocationPermission: build a String[], call
// activity.requestPermissions, then poll checkSelfPermission to confirm.
// Android delivers the result through Activity.onRequestPermissionsResult
// which we don't observe yet — poll instead.
function requestCameraPermission(env, activity, withAudio, cb) {
  var n = withAudio ? 2 : 1;
  env.jni.newArray('java/lang/String', n, function(err, perms) {
    if (err) { cb('array creation failed'); return; }
    env.jni.setElement(perms, 0, 'android.permission.CAMERA', function() {
      var done = function() {
        env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
          [perms, 2], function(err) {
            env.jni.release(perms);
            cb(err);
          });
      };
      if (withAudio) {
        env.jni.setElement(perms, 1, 'android.permission.RECORD_AUDIO', done);
      } else {
        done();
      }
    });
  });
}

function hasCameraPermission(env, activity, cb) {
  env.jni.call(activity, 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.CAMERA'],
    function(err, result) {
      // PackageManager.PERMISSION_GRANTED = 0
      cb(!err && result === 0);
    });
}

// Standalone RECORD_AUDIO grant (mirrors hasCameraPermission /
// requestCameraPermission). The OS prompt is dispatched to the activity
// and Android delivers the result via onRequestPermissionsResult — we
// don't observe that, so callers poll hasAudioPermission after asking.
function hasAudioPermission(env, activity, cb) {
  env.jni.call(activity, 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.RECORD_AUDIO'],
    function(err, result) {
      cb(!err && result === 0);
    });
}

function requestAudioPermission(env, activity, cb) {
  env.jni.newArray('java/lang/String', 1, function(err, perms) {
    if (err) { cb('array creation failed'); return; }
    env.jni.setElement(perms, 0, 'android.permission.RECORD_AUDIO', function() {
      env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
        [perms, 3], function(err) {
          env.jni.release(perms);
          cb(err);
        });
    });
  });
}

// READ_CONTACTS + WRITE_CONTACTS grant. Same poll-after-ask pattern as
// the camera/audio shims above — we don't yet observe the
// onRequestPermissionsResult callback so the caller is expected to
// re-check via hasContactsPermission after a tap.
function hasContactsPermission(env, activity, cb) {
  env.jni.call(activity, 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.READ_CONTACTS'],
    function(err, read) {
      if (err || read !== 0) { cb(false); return; }
      env.jni.call(activity, 'checkSelfPermission',
        '(Ljava/lang/String;)I', ['android.permission.WRITE_CONTACTS'],
        function(err2, write) {
          cb(!err2 && write === 0);
        });
    });
}

function requestContactsPermission(env, activity, cb) {
  // The newArray(type, [values]) form lands in the same bridge update as
  // env.jni.content.* — single dispatch instead of newArray + N setElement.
  env.jni.newArray('java/lang/String',
    ['android.permission.READ_CONTACTS', 'android.permission.WRITE_CONTACTS'],
    function(err, perms) {
      if (err) { cb('perm array alloc failed'); return; }
      env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
        [perms, 4], function(err2) {
          env.jni.release(perms);
          cb(err2);
        });
    });
}

// READ_CALENDAR + WRITE_CALENDAR grant. Same poll-after-ask pattern as the
// contacts shim above — Android delivers the grant via
// onRequestPermissionsResult, which we don't observe, so callers re-check
// via hasCalendarPermission after a tap. Note: both perms must be declared
// in AndroidManifest.xml or the OS auto-denies without showing a prompt.
function hasCalendarPermission(env, activity, cb) {
  env.jni.call(activity, 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.READ_CALENDAR'],
    function(err, read) {
      if (err || read !== 0) { cb(false); return; }
      env.jni.call(activity, 'checkSelfPermission',
        '(Ljava/lang/String;)I', ['android.permission.WRITE_CALENDAR'],
        function(err2, write) {
          cb(!err2 && write === 0);
        });
    });
}

// Device default IANA timezone id (e.g. "America/New_York"), async.
// Used as the eventTimezone for calendar writes when the target calendar
// reports no zone of its own. Falls back to null on any failure.
function deviceTimezone(env, cb) {
  env.jni.callStatic('java/util/TimeZone', 'getDefault',
    '()Ljava/util/TimeZone;', [], function(err, tz) {
      if (err || !tz) { cb(null); return; }
      env.jni.call(tz, 'getID', '()Ljava/lang/String;', [], function(err2, id) {
        env.jni.release(tz);
        cb(err2 ? null : id);
      });
    });
}

function requestCalendarPermission(env, activity, cb) {
  env.jni.newArray('java/lang/String',
    ['android.permission.READ_CALENDAR', 'android.permission.WRITE_CALENDAR'],
    function(err, perms) {
      if (err) { cb('perm array alloc failed'); return; }
      env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
        [perms, 5], function(err2) {
          env.jni.release(perms);
          cb(err2);
        });
    });
}

// --- Alarms (AlarmManager.setAlarmClock — no permission, fires through Doze) ---

// FLAG_IMMUTABLE | FLAG_UPDATE_CURRENT ; cancel uses IMMUTABLE | NO_CREATE.
var ALARM_PI_NEW = 0x4000000 | 0x8000000;
var ALARM_PI_FIND = 0x4000000 | 0x20000000;
var ALARM_NAV_SPEC = 'app.clock@full()';
var ALARM_ACTION = 'com.vibe.os.ALARM';

function _pad2(n) { return ('0' + n).slice(-2); }

// Next future epoch-ms for hour:minute. `days` is an optional array of weekday
// indices (0=Sun..6=Sat) the alarm may fire on; empty/omitted = any day (today
// if still ahead, else tomorrow). With days set, scans forward to the next
// allowed weekday whose time is still in the future.
function nextAlarmTime(hour, minute, days) {
  var now = new Date();
  for (var i = 0; i < 8; i++) {
    var t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hour, minute, 0, 0);
    if (t.getTime() <= now.getTime()) continue;
    if (!days || days.length === 0 || days.indexOf(t.getDay()) !== -1) return t.getTime();
  }
  return now.getTime() + 86400000; // fallback (shouldn't hit)
}

// Build the launch Intent → PendingIntent for alarm `id`. create=false uses
// NO_CREATE (returns existing PI for cancel, or null). cb(pi|null).
function buildAlarmPI(env, id, hm, create, cb) {
  var activity = env.jni.getActivity();
  env.jni.findClass('com/vibe/os/VibeNativeActivity', function(err, actCls) {
    if (err) { cb(null); return; }
    env.jni.findClass('android/content/Intent', function(err, intentCls) {
      if (err) { env.jni.release(actCls); cb(null); return; }
      env.jni.newObject(intentCls, '(Landroid/content/Context;Ljava/lang/Class;)V',
        [activity, actCls], function(err, intent) {
          env.jni.release(intentCls);
          env.jni.release(actCls);
          if (err) { cb(null); return; }
          env.jni.call(intent, 'setAction', '(Ljava/lang/String;)Landroid/content/Intent;',
            [ALARM_ACTION], function() {
              env.jni.call(intent, 'putExtra',
                '(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;',
                ['navigate', ALARM_NAV_SPEC], function() {
                  env.jni.call(intent, 'putExtra',
                    '(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;',
                    ['alarm', hm || ''], function() {
                      var flags = create ? ALARM_PI_NEW : ALARM_PI_FIND;
                      env.jni.callStatic('android/app/PendingIntent', 'getActivity',
                        '(Landroid/content/Context;ILandroid/content/Intent;I)Landroid/app/PendingIntent;',
                        [activity, id, intent, flags], function(err, pi) {
                          env.jni.release(intent);
                          if (err || pi < 0) { cb(null); return; }
                          cb(pi);
                        });
                    });
                });
            });
        });
    });
  });
}

// android.scheduleAlarm(env, id, hour, minute) — arm a one-shot OS alarm for
// the next occurrence of hour:minute. Re-arm daily on fire / on boot.
function scheduleAlarm(env, id, hour, minute, days) {
  if (!env.jni || !env.jni.getActivity) return;  // no JNI (Kindle, iOS): nothing to arm
  var triggerMs = nextAlarmTime(hour, minute, days);
  var hm = _pad2(hour) + ':' + _pad2(minute);
  buildAlarmPI(env, id, hm, true, function(pi) {
    if (pi === null) { env.log('scheduleAlarm ' + id + ': PI build failed'); return; }
    env.jni.getService('alarm', function(err, am) {
      if (err) { env.jni.release(pi); return; }
      env.jni.findClass('android/app/AlarmManager$AlarmClockInfo', function(err, infoCls) {
        if (err) { env.jni.release(am); env.jni.release(pi); return; }
        env.jni.newObject(infoCls, '(JLandroid/app/PendingIntent;)V',
          [triggerMs, pi], function(err, info) {
            env.jni.release(infoCls);
            if (err) { env.jni.release(am); env.jni.release(pi); return; }
            env.jni.call(am, 'setAlarmClock',
              '(Landroid/app/AlarmManager$AlarmClockInfo;Landroid/app/PendingIntent;)V',
              [info, pi], function(err) {
                env.jni.release(info);
                env.jni.release(am);
                env.jni.release(pi);
                if (err) env.log('setAlarmClock ' + id + ' error: ' + err);
                else env.log('alarm ' + id + ' armed for ' + hm);
              });
          });
      });
    });
  });
}

// android.cancelAlarm(env, id) — cancel a previously-armed alarm.
function cancelAlarm(env, id) {
  if (!env.jni || !env.jni.getActivity) return;
  buildAlarmPI(env, id, '', false, function(pi) {
    if (pi === null) return;  // nothing armed
    env.jni.getService('alarm', function(err, am) {
      if (err) { env.jni.release(pi); return; }
      env.jni.call(am, 'cancel', '(Landroid/app/PendingIntent;)V', [pi], function() {
        env.jni.release(am);
        env.jni.release(pi);
        env.log('alarm ' + id + ' canceled');
      });
    });
  });
}

// android.scheduleAlarmAt(env, id, epochMs, tag) -- arm a one-shot OS alarm at
// an absolute time (the clock's countdown timer uses id 9001, tag 'timer').
// Same PendingIntent path as scheduleAlarm; the "alarm" extra carries `tag`
// so env.consumeAlarmFire() hands the clock a recognisable token.
function scheduleAlarmAt(env, id, epochMs, tag) {
  if (!env.jni || !env.jni.getActivity) return;
  buildAlarmPI(env, id, tag || 'timer', true, function(pi) {
    if (pi === null) { env.log('scheduleAlarmAt ' + id + ': PI build failed'); return; }
    env.jni.getService('alarm', function(err, am) {
      if (err) { env.jni.release(pi); return; }
      env.jni.findClass('android/app/AlarmManager$AlarmClockInfo', function(err, infoCls) {
        if (err) { env.jni.release(am); env.jni.release(pi); return; }
        env.jni.newObject(infoCls, '(JLandroid/app/PendingIntent;)V',
          [epochMs, pi], function(err, info) {
            env.jni.release(infoCls);
            if (err) { env.jni.release(am); env.jni.release(pi); return; }
            env.jni.call(am, 'setAlarmClock',
              '(Landroid/app/AlarmManager$AlarmClockInfo;Landroid/app/PendingIntent;)V',
              [info, pi], function(err) {
                env.jni.release(info);
                env.jni.release(am);
                env.jni.release(pi);
                if (err) env.log('setAlarmClock ' + id + ' error: ' + err);
                else env.log('alarm ' + id + ' armed at ' + new Date(epochMs).toISOString());
              });
          });
      });
    });
  });
}

// android.cancelAlarmAt(env, id) -- cancel an alarm armed by scheduleAlarmAt.
// The PendingIntent match ignores extras, so this is cancelAlarm by id.
function cancelAlarmAt(env, id) {
  if (!env.jni || !env.jni.getActivity) return;
  cancelAlarm(env, id);
}

// android.clearAlarmMode(env) — drop the over-lock / keep-awake state the
// activity entered when an alarm PendingIntent woke it, so the device can
// re-lock and the screen can sleep. Call when the ring overlay is dismissed.
function clearAlarmMode(env) {
  if (!env.jni) return;
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'exitAlarmMode', '()V', [], function() {});
}

// --- Downloads (system DownloadManager, see VibeNativeActivity.downloadStart) ---
// The OS keeps a download going with the screen off and after this process
// dies; service.jobs polls downloadQuery for every job of kind 'download'
// (docs/background-jobs.md). destPath must be on external storage
// (/sdcard/berry-os/vibe/data/...). Ids are Java longs, delivered as JS
// numbers (the bridge widens 'J' returns to double).

function _canJni(env) {
  if (typeof hasJni === 'function') return hasJni(env);
  return !!(env && env.jni);
}

// android.downloadStart(env, url, destPath, title, cb) -- cb(id) with the
// DownloadManager id, or -1 when enqueue failed / no JNI.
function downloadStart(env, url, destPath, title, cb) {
  if (!_canJni(env) || !url || !destPath) { if (cb) cb(-1); return; }
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'downloadStart',
    '(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)J',
    [url, destPath, title || ''], function(err, id) {
      if (err || typeof id !== 'number' || id < 0) {
        if (env.log && err) env.log('downloadStart error: ' + err);
        if (cb) cb(-1);
        return;
      }
      if (cb) cb(id);
    });
}

var DL_GONE = { status: 'gone', bytes: 0, total: 0, reason: 0 };

// android.downloadQuery(env, id, cb) -- cb({status, bytes, total, reason});
// status is pending|running|paused|done|failed|gone ('gone' = unknown id, no
// JNI, or any error). reason is DownloadManager.COLUMN_REASON (an int).
function downloadQuery(env, id, cb) {
  if (!cb) return;
  if (!_canJni(env) || typeof id !== 'number' || id < 0) { cb(DL_GONE); return; }
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'downloadQuery', '(J)Ljava/lang/String;', [id], function(err, str) {
    if (err || typeof str !== 'string') { cb(DL_GONE); return; }
    var p = str.split('|');
    cb({
      status: p[0] || 'gone',
      bytes: parseInt(p[1], 10) || 0,
      total: parseInt(p[2], 10) || 0,
      reason: parseInt(p[3], 10) || 0
    });
  });
}

// android.downloadCancel(env, id) -- cancel an in-flight download and delete
// its partial file. NOTE: DownloadManager.remove() also deletes the file of a
// FINISHED download, so only call this for entries that are not done.
function downloadCancel(env, id, cb) {
  if (!_canJni(env) || typeof id !== 'number' || id < 0) { if (cb) cb(); return; }
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'downloadCancel', '(J)V', [id], function() { if (cb) cb(); });
}

// WRITE_EXTERNAL_STORAGE grant. The app writes /sdcard through legacy
// storage without it, but DownloadProvider enforces this exact permission on
// the calling uid before it will write a file outside the app's own external
// dir (seen on the Minimal Phone, Android 14, targetSdk 28: "No permission to
// write to /storage/emulated/0/berry-os/...: Neither user ... has
// android.permission.WRITE_EXTERNAL_STORAGE"). Same poll-after-ask pattern as
// the other permission shims: callers re-check after the OS dialog.
function hasStoragePermission(env, cb) {
  if (!_canJni(env)) { cb(false); return; }
  env.jni.call(env.jni.getActivity(), 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.WRITE_EXTERNAL_STORAGE'],
    function(err, result) { cb(!err && result === 0); });
}

function requestStoragePermission(env, cb) {
  if (!_canJni(env)) { if (cb) cb('no jni'); return; }
  var activity = env.jni.getActivity();
  env.jni.newArray('java/lang/String', ['android.permission.WRITE_EXTERNAL_STORAGE'],
    function(err, perms) {
      if (err) { if (cb) cb('perm array alloc failed'); return; }
      env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
        [perms, 6], function(err2) {
          env.jni.release(perms);
          if (cb) cb(err2);
        });
    });
}

module.exports = {
  vibrate: vibrate,
  vibratePattern: vibratePattern,
  stopVibrate: stopVibrate,
  keepScreenOn: keepScreenOn,
  scheduleAlarm: scheduleAlarm,
  cancelAlarm: cancelAlarm,
  scheduleAlarmAt: scheduleAlarmAt,
  cancelAlarmAt: cancelAlarmAt,
  clearAlarmMode: clearAlarmMode,
  openUrl: openUrl,
  clipboardSet: clipboardSet,
  clipboardGet: clipboardGet,
  locationRequest: locationRequest,
  requestCameraPermission: requestCameraPermission,
  hasCameraPermission: hasCameraPermission,
  requestAudioPermission: requestAudioPermission,
  hasAudioPermission: hasAudioPermission,
  hasContactsPermission: hasContactsPermission,
  requestContactsPermission: requestContactsPermission,
  hasCalendarPermission: hasCalendarPermission,
  requestCalendarPermission: requestCalendarPermission,
  deviceTimezone: deviceTimezone,
  radioPlay: radioPlay,
  radioStop: radioStop,
  radioAdopt: radioAdopt,
  radioSetVolume: radioSetVolume,
  radioIsPlaying: radioIsPlaying,
  downloadStart: downloadStart,
  downloadQuery: downloadQuery,
  downloadCancel: downloadCancel,
  hasStoragePermission: hasStoragePermission,
  requestStoragePermission: requestStoragePermission,
  shareText: shareText,
  listApps: listApps,
  launchApp: launchApp,
  appIconLuma: appIconLuma,
  openSettings: openSettings,
  settingsGetInt: settingsGetInt,
  settingsPutInt: settingsPutInt,
  settingsPutFloat: settingsPutFloat,
};

// ---- Berrry activity hooks (step 3: env.jni out of widgets) -----------------
// Methods of com.vibe.os.VibeNativeActivity (and helpers it ships) that only the
// Android host has. Callers check activityHooks(env) first; every hook is a
// no-op (or null) where it is false -- iOS and Kindle have no such activity.

function activityHooks(env) {
  return _canJni(env) && !!env.jni.getActivity;
}

// Foreground-service keepalive for background jobs (service.jobs).
function keepaliveSync(env, wake, status) {
  if (!activityHooks(env)) return;
  env.jni.call(env.jni.getActivity(), 'agentRunnerSync', '(ZLjava/lang/String;)V',
    [!!wake, status], function() {});
}

function keepaliveStop(env) {
  if (!activityHooks(env)) return;
  env.jni.call(env.jni.getActivity(), 'agentRunnerStop', '()V', [], function() {});
}

// Hardware-key bridge switches and state (dev/keydebug).
function setHardwareBridgeEnabled(env, on) {
  if (!activityHooks(env)) return;
  env.jni.call(env.jni.getActivity(), 'setHardwareBridgeEnabled', '(Z)V', [!!on], function() {});
}

function setConsumeHardwareKeys(env, on) {
  if (!activityHooks(env)) return;
  env.jni.call(env.jni.getActivity(), 'setConsumeHardwareKeys', '(Z)V', [!!on], function() {});
}

// Sync string from the activity, or null with no activity / no callSync.
// Throws what callSync throws; the caller decides how to show a failure.
function inputDebugState(env) {
  if (!activityHooks(env) || !env.jni.callSync) return null;
  return env.jni.callSync(env.jni.getActivity(), 'inputDebugState', '()Ljava/lang/String;', []);
}

// dev/egl_service: start com.vibe.os.EGLTestLauncher. cb(err).
function eglTestLaunch(env, cb) {
  if (!activityHooks(env)) { if (cb) cb('no activity'); return; }
  env.jni.callStatic('com/vibe/os/EGLTestLauncher', 'run', '(Landroid/app/Activity;)V',
    [env.jni.getActivity()], function(err) { if (cb) cb(err); });
}

// DownloadManager (downloadStart/Query/Cancel above) exists only with JNI.
function canDownload(env) {
  return _canJni(env);
}

module.exports.canDownload = canDownload;
module.exports.activityHooks = activityHooks;
module.exports.keepaliveSync = keepaliveSync;
module.exports.keepaliveStop = keepaliveStop;
module.exports.setHardwareBridgeEnabled = setHardwareBridgeEnabled;
module.exports.setConsumeHardwareKeys = setConsumeHardwareKeys;
module.exports.inputDebugState = inputDebugState;
module.exports.eglTestLaunch = eglTestLaunch;
