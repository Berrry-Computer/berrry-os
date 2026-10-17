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

// Wifi/Bluetooth control is WifiManager + BluetoothAdapter over JNI.
function connAvailable(env) {
  return hasJni(env) &&
         (hostSupports(env, 'wifiControl') || hostSupports(env, 'bluetoothControl'));
}

// iOS exposes no radio control or scan results to apps, only the current
// network path; show that read-only and point at Settings for the rest.
function pathOnly(env) {
  return !connAvailable(env) && !!env.network && !!(env.capabilities || {}).networkStatus;
}

function renderPathStatus(ctx, env) {
  var W = env.w;
  var st = env.network.status() || {};
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Connectivity') + GAP * 2;
  var rowH = uiTouchSize(env, 48);
  function row(label, value) {
    ctx.setFont(FONT.body);
    ctx.fillText(label, PAD, y + Math.floor((rowH - FONT.body) / 2));
    rightText(ctx, value, y + Math.floor((rowH - FONT.body) / 2), W);
    y += rowH;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;
  }
  if (!st.known) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Checking network...', y + rowH, W);
    return;
  }
  var via = [];
  if (st.wifi) via.push('Wi-Fi');
  if (st.cellular) via.push('Cellular');
  if (st.wired) via.push('Wired');
  row('Status', st.connected ? 'Online' : 'Offline');
  row('Connection', st.connected ? (via.join(' + ') || 'Other') : 'None');
  var ip = [];
  if (st.ipv4) ip.push('IPv4');
  if (st.ipv6) ip.push('IPv6');
  row('Addresses', ip.join(' + ') || 'None');
  if (st.expensive || st.constrained) {
    row('Data', st.constrained ? 'Low Data Mode' : 'Metered');
  }
  y += GAP * 2;
  ctx.setFont(FONT.small);
  var lines = wrapText(ctx, 'Wi-Fi and Bluetooth are switched on and off in iOS Settings or Control Center. Apps cannot change them.', W - PAD * 2);
  for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], PAD, y); y += FONT.small + GAP; }
}

function loadState(env) {
  if (!connAvailable(env)) return;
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
  if (!connAvailable(env)) return;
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
  if (!connAvailable(env)) return;
  if (!_wifiManager) return;
  _wifiEnabled = on;
  env.jni.call(_wifiManager, 'setWifiEnabled', '(Z)Z', [on], function() {});
}

function toggleBluetooth(env, on) {
  if (!connAvailable(env)) return;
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

  // Toggles and scan are side effects, so they run here; render() only draws.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      if (!connAvailable(env)) return false;

      var hit = (env.input || {}).hit;
      if (hit === 'wifi_toggle') { toggleWifi(env, !_wifiEnabled); return true; }
      if (hit === 'wifi_scan') { scanWifi(env); return true; }
      if (hit === 'bt_toggle') { toggleBluetooth(env, !_btEnabled); return true; }
      return false;
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (pathOnly(env)) { renderPathStatus(ctx, env); return; }
    if (!connAvailable(env)) {
      drawUnavailable(ctx, env, 'Connectivity',
        'Wifi and Bluetooth control need Android system services, which this device does not provide.');
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(drawHeader(ctx, env, 'Connectivity'));
    ly.gap();

    if (!_loaded) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading...', H / 2, W);
      env.timer(300);
      return;
    }

    ctx.setFont(FONT.body);
    var toggleW = Math.max(uiSize(60, env), buttonWidth(ctx, 'OFF') + GAP * 2);
    var toggleH = uiTouchSize(env, 48);
    var lx = layoutX(PAD, W - PAD * 2);

    // WiFi section
    ctx.setFont(FONT.label);
    var ry = ly.reserve(toggleH);
    ctx.fillText('WIFI', PAD, ry + Math.floor((toggleH - FONT.label) / 2));
    drawButton(ctx, env, _wifiEnabled ? 'ON' : 'OFF', W - PAD - toggleW, ry, toggleW, toggleH, 'wifi_toggle', { filled: _wifiEnabled });

    ly.rule(ctx, W - PAD * 2, PAD);

    if (_wifiEnabled) {
      if (_connectedSSID) {
        ctx.setFont(FONT.body);
        ctx.fillText(_connectedSSID, PAD + GAP, ly.y);
        ctx.setFont(FONT.small);
        rightText(ctx, 'Connected', ly.y, W);
        ly.advance(FONT.body + GAP);
      }

      if (_wifiNetworks && _wifiNetworks.length > 0) {
        for (var i = 0; i < Math.min(_wifiNetworks.length, 6); i++) {
          var net = _wifiNetworks[i];
          var isConnected = net.ssid === _connectedSSID;
          ctx.setFont(FONT.body);
          ctx.fillText(net.ssid, PAD + GAP, ly.y);
          if (isConnected) {
            ctx.setFont(FONT.small);
            rightText(ctx, 'Connected', ly.y, W);
          }
          ly.advance(FONT.body + GAP);
          ctx.fillRect(PAD + GAP, ly.y, W - PAD * 2 - GAP, RULE);
          ly.advance(RULE + GAP);
        }
      }

      ctx.setFont(FONT.body);
      var scanBtnW = Math.max(uiSize(120, env), buttonWidth(ctx, 'Scanning...') + GAP * 2);
      var scanRy = ly.reserve(toggleH);
      drawButton(ctx, env, _scanning ? 'Scanning...' : 'Scan', PAD, scanRy, scanBtnW, toggleH, 'wifi_scan');
      ly.gap();
    }

    ly.gap(GAP * 2);

    // Bluetooth section
    ctx.setFont(FONT.label);
    var btRy = ly.reserve(toggleH);
    ctx.fillText('BLUETOOTH', PAD, btRy + Math.floor((toggleH - FONT.label) / 2));
    drawButton(ctx, env, _btEnabled ? 'ON' : 'OFF', W - PAD - toggleW, btRy, toggleW, toggleH, 'bt_toggle', { filled: _btEnabled });

    ly.rule(ctx, W - PAD * 2, PAD);

    if (_btEnabled && _btDevices && _btDevices.length > 0) {
      for (var i = 0; i < _btDevices.length; i++) {
        ctx.setFont(FONT.body);
        ctx.fillText(_btDevices[i].name, PAD + GAP, ly.y);
        ctx.setFont(FONT.small);
        rightText(ctx, 'Paired', ly.y, W);
        ly.advance(FONT.body + GAP);
        ctx.fillRect(PAD + GAP, ly.y, W - PAD * 2 - GAP, RULE);
        ly.advance(RULE + GAP);
      }
    } else if (_btEnabled) {
      ctx.setFont(FONT.small);
      ctx.fillText('No paired devices', PAD + GAP, ly.y);
      ly.advance(FONT.small + GAP);
    }

    ly.gap(GAP * 2);

    // IP address
    if (_ipAddress) {
      ctx.setFont(FONT.small);
      ctx.fillText('IP: ' + _ipAddress, PAD, ly.y);
      ly.advance(FONT.small + GAP);
    }

    if (_scanning) env.timer(500);
  },

  destroy(env) { env.cancelTimers(); }
};
