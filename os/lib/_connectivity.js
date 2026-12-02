// _connectivity.js -- Wi-Fi and Bluetooth radios (app.wifi). Layer-4 platform lib.
//
//   Android  WifiManager + BluetoothAdapter over env.jni: radio state, the
//            connected SSID and IP, scan results, paired devices, on/off
//   iOS      env.network.status(): the current network path, read-only (apps
//            get no radio control or scan results)
//   Kindle   neither
//
//   control(env)        -> bool  radios can be read and switched (Android)
//   pathOnly(env)       -> bool  no control, but a read-only path status (iOS)
//   pathStatus(env)     -> {known, connected, wifi, cellular, wired, ipv4,
//                           ipv6, expensive, constrained}
//   state               the live radio facts, filled in by load()/scan():
//                       {loaded, wifiEnabled, btEnabled, ssid, ip,
//                        networks:[{ssid}]|null, devices:[{name,address}]|null,
//                        scanning}
//   load(env)           (re)read everything; state.loaded once Wi-Fi answered
//   scan(env)           start a Wi-Fi scan and read the last results; asks for
//                       one more render 3s later (env.timeout) to show them
//   setWifi(env, on) / setBluetooth(env, on)

var state = {
  loaded: false,
  wifiEnabled: false,
  btEnabled: false,
  ssid: null,
  ip: '',
  networks: null,
  devices: null,
  scanning: false
};

var _wifiManager = 0;
var _btAdapter = 0;

function control(env) {
  return hasJni(env) &&
         (hostSupports(env, 'wifiControl') || hostSupports(env, 'bluetoothControl'));
}

function pathOnly(env) {
  return !control(env) && !!env.network && !!(env.capabilities || {}).networkStatus;
}

function pathStatus(env) {
  return (pathOnly(env) && env.network.status()) || {};
}

function load(env) {
  if (!control(env)) return;
  var activity = env.jni.getActivity();

  // WiFi Manager
  env.jni.call(activity, 'getSystemService', '(Ljava/lang/String;)Ljava/lang/Object;', ['wifi'], function(err, mgr) {
    if (err || !mgr) return;
    _wifiManager = mgr;

    env.jni.call(mgr, 'isWifiEnabled', '()Z', [], function(e1, enabled) {
      state.wifiEnabled = !!enabled;
    });

    env.jni.call(mgr, 'getConnectionInfo', '()Landroid/net/wifi/WifiInfo;', [], function(e2, info) {
      if (!e2 && info) {
        env.jni.call(info, 'getSSID', '()Ljava/lang/String;', [], function(e3, ssid) {
          if (ssid && ssid !== '<unknown ssid>') state.ssid = ssid.replace(/^"|"$/g, '');
          env.jni.release(info);
        });
        env.jni.call(info, 'getIpAddress', '()I', [], function(e4, ip) {
          if (ip) {
            state.ip = (ip & 0xFF) + '.' + ((ip >> 8) & 0xFF) + '.' + ((ip >> 16) & 0xFF) + '.' + ((ip >> 24) & 0xFF);
          }
        });
      }
    });
    state.loaded = true;
  });

  // Bluetooth
  env.jni.callStatic('android/bluetooth/BluetoothAdapter', 'getDefaultAdapter',
    '()Landroid/bluetooth/BluetoothAdapter;', [], function(err, adapter) {
      if (err || !adapter) return;
      _btAdapter = adapter;
      env.jni.call(adapter, 'isEnabled', '()Z', [], function(e1, enabled) {
        state.btEnabled = !!enabled;
      });

      env.jni.call(adapter, 'getBondedDevices', '()Ljava/util/Set;', [], function(e2, set) {
        if (e2 || !set) return;
        env.jni.call(set, 'toArray', '()[Ljava/lang/Object;', [], function(e3, arr) {
          if (e3 || !arr) { env.jni.release(set); return; }
          state.devices = [];
          env.jni.getArrayLength(arr, function(e4, len) {
            if (!len) { env.jni.release(arr); env.jni.release(set); return; }
            var pending = len;
            for (var i = 0; i < len; i++) {
              (function(idx) {
                env.jni.getArrayElement(arr, idx, function(e5, dev) {
                  if (dev) {
                    env.jni.call(dev, 'getName', '()Ljava/lang/String;', [], function(e6, name) {
                      env.jni.call(dev, 'getAddress', '()Ljava/lang/String;', [], function(e7, addr) {
                        state.devices.push({ name: name || 'Unknown', address: addr || '' });
                        env.jni.release(dev);
                        if (--pending === 0) { env.jni.release(arr); env.jni.release(set); }
                      });
                    });
                  } else {
                    if (--pending === 0) { env.jni.release(arr); env.jni.release(set); }
                  }
                });
              })(i);
            }
          });
        });
      });
    });
}

function scan(env) {
  if (!control(env)) return;
  if (!_wifiManager || state.scanning) return;
  state.scanning = true;
  env.jni.call(_wifiManager, 'startScan', '()Z', [], function() {
    // Results come asynchronously — poll after a delay
    env.timeout(3000);
  });

  env.jni.call(_wifiManager, 'getScanResults', '()Ljava/util/List;', [], function(err, list) {
    state.scanning = false;
    if (err || !list) return;
    env.jni.call(list, 'size', '()I', [], function(e1, size) {
      if (!size) { env.jni.release(list); return; }
      state.networks = [];
      var pending = size;
      for (var i = 0; i < Math.min(size, 20); i++) {
        (function(idx) {
          env.jni.call(list, 'get', '(I)Ljava/lang/Object;', [idx], function(e2, result) {
            if (!result) { if (--pending === 0) env.jni.release(list); return; }
            env.jni.call(result, 'toString', '()Ljava/lang/String;', [], function(e3, str) {
              // Parse SSID from toString output
              var ssid = '';
              if (str) {
                var m = str.match(/SSID:\s*(.+?)(?:,|$)/);
                if (m) ssid = m[1].trim();
              }
              env.jni.release(result);
              if (ssid) state.networks.push({ ssid: ssid });
              if (--pending === 0) env.jni.release(list);
            });
          });
        })(i);
      }
    });
  });
}

function setWifi(env, on) {
  if (!control(env)) return;
  if (!_wifiManager) return;
  state.wifiEnabled = on;
  env.jni.call(_wifiManager, 'setWifiEnabled', '(Z)Z', [on], function() {});
}

function setBluetooth(env, on) {
  if (!control(env)) return;
  if (!_btAdapter) return;
  state.btEnabled = on;
  if (on) env.jni.call(_btAdapter, 'enable', '()Z', [], function() {});
  else env.jni.call(_btAdapter, 'disable', '()Z', [], function() {});
}

module.exports = {
  control: control,
  pathOnly: pathOnly,
  pathStatus: pathStatus,
  state: state,
  load: load,
  scan: scan,
  setWifi: setWifi,
  setBluetooth: setBluetooth
};
