var _wifiManager = 0;
var _btAdapter = 0;
var _wifiEnabled = false;
var _btEnabled = false;
var _wifiNetworks = null;
var _scanning = false;
var _connectedSSID = null;
var _btDevices = null;
var _loaded = false;
var _ipAddress = '';

function loadState(env) {
  var activity = env.jni.getActivity();

  // WiFi Manager
  env.jni.call(activity, 'getSystemService', '(Ljava/lang/String;)Ljava/lang/Object;', ['wifi'], function(err, mgr) {
    if (err || !mgr) return;
    _wifiManager = mgr;

    env.jni.call(mgr, 'isWifiEnabled', '()Z', [], function(e1, enabled) {
      _wifiEnabled = !!enabled;
    });

    env.jni.call(mgr, 'getConnectionInfo', '()Landroid/net/wifi/WifiInfo;', [], function(e2, info) {
      if (!e2 && info) {
        env.jni.call(info, 'getSSID', '()Ljava/lang/String;', [], function(e3, ssid) {
          if (ssid && ssid !== '<unknown ssid>') _connectedSSID = ssid.replace(/^"|"$/g, '');
          env.jni.release(info);
        });
        env.jni.call(info, 'getIpAddress', '()I', [], function(e4, ip) {
          if (ip) {
            _ipAddress = (ip & 0xFF) + '.' + ((ip >> 8) & 0xFF) + '.' + ((ip >> 16) & 0xFF) + '.' + ((ip >> 24) & 0xFF);
          }
        });
      }
    });
    _loaded = true;
  });

  // Bluetooth
  env.jni.callStatic('android/bluetooth/BluetoothAdapter', 'getDefaultAdapter',
    '()Landroid/bluetooth/BluetoothAdapter;', [], function(err, adapter) {
      if (err || !adapter) return;
      _btAdapter = adapter;
      env.jni.call(adapter, 'isEnabled', '()Z', [], function(e1, enabled) {
        _btEnabled = !!enabled;
      });

      env.jni.call(adapter, 'getBondedDevices', '()Ljava/util/Set;', [], function(e2, set) {
        if (e2 || !set) return;
        env.jni.call(set, 'toArray', '()[Ljava/lang/Object;', [], function(e3, arr) {
          if (e3 || !arr) { env.jni.release(set); return; }
          _btDevices = [];
          env.jni.getArrayLength(arr, function(e4, len) {
            if (!len) { env.jni.release(arr); env.jni.release(set); return; }
            var pending = len;
            for (var i = 0; i < len; i++) {
              (function(idx) {
                env.jni.getArrayElement(arr, idx, function(e5, dev) {
                  if (dev) {
                    env.jni.call(dev, 'getName', '()Ljava/lang/String;', [], function(e6, name) {
                      env.jni.call(dev, 'getAddress', '()Ljava/lang/String;', [], function(e7, addr) {
                        _btDevices.push({ name: name || 'Unknown', address: addr || '' });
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

function scanWifi(env) {
  if (!_wifiManager || _scanning) return;
  _scanning = true;
  env.jni.call(_wifiManager, 'startScan', '()Z', [], function() {
    // Results come asynchronously — poll after a delay
    env.timeout(3000);
  });

  env.jni.call(_wifiManager, 'getScanResults', '()Ljava/util/List;', [], function(err, list) {
    _scanning = false;
    if (err || !list) return;
    env.jni.call(list, 'size', '()I', [], function(e1, size) {
      if (!size) { env.jni.release(list); return; }
      _wifiNetworks = [];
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
              if (ssid) _wifiNetworks.push({ ssid: ssid });
              if (--pending === 0) env.jni.release(list);
            });
          });
        })(i);
      }
    });
  });
}

function toggleWifi(env, on) {
  if (!_wifiManager) return;
  _wifiEnabled = on;
  env.jni.call(_wifiManager, 'setWifiEnabled', '(Z)Z', [on], function() {});
}

function toggleBluetooth(env, on) {
  if (!_btAdapter) return;
  _btEnabled = on;
  if (on) env.jni.call(_btAdapter, 'enable', '()Z', [], function() {});
  else env.jni.call(_btAdapter, 'disable', '()Z', [], function() {});
}

module.exports = {
  name: 'app.wifi',
  params: {},

  init(env) {
    initState(env, { scrollY: 0 });
    loadState(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CONNECTIVITY');
    y += GAP;

    if (!_loaded) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading...', H / 2, W);
      env.timer(300);
      return;
    }

    // WiFi section
    ctx.setFont(FONT.label);
    ctx.fillText('WIFI', PAD, y);

    var toggleW = 60;
    drawButton(ctx, env, _wifiEnabled ? 'ON' : 'OFF', W - PAD - toggleW, y - 4, toggleW, 28, 'wifi_toggle', { filled: _wifiEnabled });
    if (env.input.hit === 'wifi_toggle') toggleWifi(env, !_wifiEnabled);
    y += FONT.label + GAP;

    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    if (_wifiEnabled) {
      if (_connectedSSID) {
        ctx.setFont(FONT.body);
        ctx.fillText(_connectedSSID, PAD + 10, y);
        ctx.setFont(FONT.small);
        rightText(ctx, 'Connected', y, W);
        y += FONT.body + GAP;
      }

      if (_wifiNetworks && _wifiNetworks.length > 0) {
        for (var i = 0; i < Math.min(_wifiNetworks.length, 6); i++) {
          var net = _wifiNetworks[i];
          var isConnected = net.ssid === _connectedSSID;
          ctx.setFont(FONT.body);
          ctx.fillText(net.ssid, PAD + 10, y);
          if (isConnected) {
            ctx.setFont(FONT.small);
            rightText(ctx, 'Connected', y, W);
          }
          y += FONT.body + GAP;
          ctx.fillRect(PAD + 10, y - 1, W - PAD * 2 - 10, 1);
          y += GAP;
        }
      }

      drawButton(ctx, env, _scanning ? 'Scanning...' : 'Scan', PAD, y, 100, 36, 'wifi_scan');
      if (env.input.hit === 'wifi_scan') scanWifi(env);
      y += 36 + GAP;
    }

    y += GAP * 2;

    // Bluetooth section
    ctx.setFont(FONT.label);
    ctx.fillText('BLUETOOTH', PAD, y);
    drawButton(ctx, env, _btEnabled ? 'ON' : 'OFF', W - PAD - toggleW, y - 4, toggleW, 28, 'bt_toggle', { filled: _btEnabled });
    if (env.input.hit === 'bt_toggle') toggleBluetooth(env, !_btEnabled);
    y += FONT.label + GAP;

    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    if (_btEnabled && _btDevices && _btDevices.length > 0) {
      for (var i = 0; i < _btDevices.length; i++) {
        ctx.setFont(FONT.body);
        ctx.fillText(_btDevices[i].name, PAD + 10, y);
        ctx.setFont(FONT.small);
        rightText(ctx, 'Paired', y, W);
        y += FONT.body + GAP;
        ctx.fillRect(PAD + 10, y - 1, W - PAD * 2 - 10, 1);
        y += GAP;
      }
    } else if (_btEnabled) {
      ctx.setFont(FONT.small);
      ctx.fillText('No paired devices', PAD + 10, y);
      y += FONT.small + GAP;
    }

    y += GAP * 2;

    // IP address
    if (_ipAddress) {
      ctx.setFont(FONT.small);
      ctx.fillText('IP: ' + _ipAddress, PAD, y);
      y += FONT.small + GAP;
    }

    if (_scanning) env.timer(500);
  },

  destroy(env) { env.cancelTimers(); }
};
