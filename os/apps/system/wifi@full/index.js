// Radio state and control live in lib/_connectivity.js (Android: WifiManager +
// BluetoothAdapter; iOS: the read-only network path). This file only draws.
var conn = require('./_connectivity.js');
var R = conn.state;

function connAvailable(env) {
  return conn.control(env);
}

// iOS exposes no radio control or scan results to apps, only the current
// network path; show that read-only and point at Settings for the rest.
function pathOnly(env) {
  return conn.pathOnly(env);
}

function renderPathStatus(ctx, env) {
  var W = env.w;
  var st = conn.pathStatus(env);
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, 'Connectivity');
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

module.exports = {
  name: 'app.wifi',
  params: {},

  init(env) {
    initState(env, { scrollY: 0 });
    conn.load(env);
  },

  // Toggles and scan are side effects, so they run here; render() only draws.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      if (!connAvailable(env)) return false;

      var hit = (env.input || {}).hit;
      if (hit === 'wifi_toggle') { conn.setWifi(env, !R.wifiEnabled); return true; }
      if (hit === 'wifi_scan') { conn.scan(env); return true; }
      if (hit === 'bt_toggle') { conn.setBluetooth(env, !R.btEnabled); return true; }
      return false;
    });
  },

  // Retained tree (uiTreeMode): header and one card for the radios (they
  // change together, on a toggle or a scan). The iOS read-only path screen
  // stays immediate. Without a layer engine render() paints the same tree.
  layout(env) {
    if (pathOnly(env) || !connAvailable(env) || !uiTreeMode(env)) return null;
    return wifiTree(env);
  },

  render(ctx, env) {
    if (pathOnly(env)) { renderPathStatus(ctx, env); return; }
    if (!connAvailable(env)) {
      drawUnavailable(ctx, env, 'Connectivity',
        'Wifi and Bluetooth control need Android system services, which this device does not provide.');
      return;
    }
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, wifiTree(env));
  },

  destroy(env) { env.cancelTimers(); }
};

function wifiTree(env) {
  var W = env.w, H = env.h;
  var top = uiHeaderHeight(env) - GAP;
  var hdr = ui.header(env, 'Connectivity');

  if (!R.loaded) {
    env.timer(300);
    return ui.zstack({ key: 'wifi' }, [hdr, ui.canvas({
      key: 'body', x: 0, y: top, w: W, h: H - top, origin: 'widget', zones: true,
      deps: ['loading', W, H], transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        centerText(ctx, 'Loading...', H / 2, W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  if (R.scanning) env.timer(500);
  // z 21: the body starts inside the header's blank band and was drawn after it.
  return ui.zstack({ key: 'wifi' }, [hdr, ui.canvas({
    key: 'body', x: 0, y: top, w: W, h: H - top, z: 21, origin: 'widget', zones: true,
    deps: [R.wifiEnabled, R.btEnabled, R.ssid || null, R.scanning,
           (R.networks || []).map(function(n) { return n.ssid; }),
           (R.devices || []).map(function(d) { return d.name; }), R.ip || null,
           env.input.pressed, W, H, top],  // lint-render-input: allow
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#000000');
      var ly = layoutY(top);

      ctx.setFont(FONT.body, 'bold');
      var toggleW = Math.max(uiSize(60, env), buttonWidth(ctx, 'Off') + GAP * 4);
      var toggleH = uiTouchSize(env, 48);
      var lx = layoutX(PAD, W - PAD * 2);

      // WiFi section: a caps section label, the toggle a plain key (on = black).
      var ry = ly.reserve(toggleH);
      sectionLabel(ctx, env, 'Wi-Fi', ry + Math.floor((toggleH - FONT.label) / 2));
      drawButton(ctx, env, R.wifiEnabled ? 'On' : 'Off', W - PAD - toggleW, ry, toggleW, toggleH, 'wifi_toggle', { filled: R.wifiEnabled, size: FONT.body });

      ly.rule(ctx, W - PAD * 2, PAD);

      if (R.wifiEnabled) {
        if (R.ssid) {
          ctx.setFont(FONT.body);
          ctx.fillText(R.ssid, PAD + GAP, ly.y);
          ctx.setFont(FONT.small);
          rightText(ctx, 'Connected', ly.y, W);
          ly.advance(FONT.body + GAP);
        }

        if (R.networks && R.networks.length > 0) {
          for (var i = 0; i < Math.min(R.networks.length, 6); i++) {
            var net = R.networks[i];
            var isConnected = net.ssid === R.ssid;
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
        drawButton(ctx, env, R.scanning ? 'Scanning...' : 'Scan', PAD, scanRy, scanBtnW, toggleH, 'wifi_scan');
        ly.gap();
      }

      ly.gap(GAP * 2);

      // Bluetooth section
      var btRy = ly.reserve(toggleH);
      sectionLabel(ctx, env, 'Bluetooth', btRy + Math.floor((toggleH - FONT.label) / 2));
      drawButton(ctx, env, R.btEnabled ? 'On' : 'Off', W - PAD - toggleW, btRy, toggleW, toggleH, 'bt_toggle', { filled: R.btEnabled, size: FONT.body });

      ly.rule(ctx, W - PAD * 2, PAD);

      if (R.btEnabled && R.devices && R.devices.length > 0) {
        for (var i = 0; i < R.devices.length; i++) {
          ctx.setFont(FONT.body);
          ctx.fillText(R.devices[i].name, PAD + GAP, ly.y);
          ctx.setFont(FONT.small);
          rightText(ctx, 'Paired', ly.y, W);
          ly.advance(FONT.body + GAP);
          ctx.fillRect(PAD + GAP, ly.y, W - PAD * 2 - GAP, RULE);
          ly.advance(RULE + GAP);
        }
      } else if (R.btEnabled) {
        ctx.setFont(FONT.small);
        ctx.fillText('No paired devices', PAD + GAP, ly.y);
        ly.advance(FONT.small + GAP);
      }

      ly.gap(GAP * 2);

      // IP address
      if (R.ip) {
        ctx.setFont(FONT.small);
        ctx.fillText('IP: ' + R.ip, PAD, ly.y);
        ly.advance(FONT.small + GAP);
      }

    }
  }).enter({ opacity: 1, scale: 1 })]);
}
