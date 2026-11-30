// calls provider (vibe-data calls ...): the live call and Telecom's calling
// accounts, for debugging the default-phone-app path (docs/phone-default-dialer.md).
//
//   state     -> lib/_calls.js state (calls, mute, speaker, lastEnded)
//   accounts  -> {default, accounts:[{id, component, label, enabled, caps}]}
//                the SIMs / SIP / Wi-Fi calling accounts and the tel: default

var calls = require('./_calls.js');

function state(env) {
  var st = calls.state(env);
  return st ? Promise.resolve(st) : Promise.reject(new Error('no VibeInCallService in this build'));
}

function accounts(env) {
  if (!env.jni) return Promise.reject(new Error('needs Android JNI'));
  return new Promise(function(resolve, reject) {
    env.jni.getService('telecom', function(err, tm) {
      if (err || !tm) { reject(new Error('no telecom: ' + err)); return; }
      function str(h, m) {
        try { var v = env.jni.callSync(h, m, '()Ljava/lang/String;', []); return typeof v === 'string' ? v : null; }
        catch (e) { return 'ERR ' + e; }
      }
      function describe(handle) {
        var a = { id: str(handle, 'getId'), component: null };
        try {
          var cn = env.jni.callSync(handle, 'getComponentName', '()Landroid/content/ComponentName;', []);
          a.component = cn ? str(cn, 'flattenToShortString') : null;
        } catch (e) {}
        try {
          var pa = env.jni.callSync(tm, 'getPhoneAccount',
            '(Landroid/telecom/PhoneAccountHandle;)Landroid/telecom/PhoneAccount;', [handle]);
          if (pa) {
            var label = env.jni.callSync(pa, 'getLabel', '()Ljava/lang/CharSequence;', []);
            a.label = typeof label === 'string' ? label : null;
            a.enabled = env.jni.callSync(pa, 'isEnabled', '()Z', []);
            a.caps = env.jni.callSync(pa, 'getCapabilities', '()I', []);
          }
        } catch (e) { a.err = String(e); }
        return a;
      }
      var out = { accounts: [] };
      try {
        var def = env.jni.callSync(tm, 'getDefaultOutgoingPhoneAccount',
          '(Ljava/lang/String;)Landroid/telecom/PhoneAccountHandle;', ['tel']);
        out['default'] = def ? describe(def) : null;
      } catch (e) { out.defaultErr = String(e); }
      try {
        var list = env.jni.callSync(tm, 'getCallCapablePhoneAccounts', '()Ljava/util/List;', []);
        var n = list ? env.jni.callSync(list, 'size', '()I', []) : 0;
        for (var i = 0; i < n; i++) {
          out.accounts.push(describe(env.jni.callSync(list, 'get', '(I)Ljava/lang/Object;', [i])));
        }
      } catch (e) { out.listErr = String(e); }
      resolve(out);
    });
  });
}

module.exports = { state: state, accounts: accounts };
