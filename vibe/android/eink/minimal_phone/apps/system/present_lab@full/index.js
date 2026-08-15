// PRESENT Lab — one paged tour of the retained-layer engine.
//
// Immediate-mode JS draws each page's stage once. Cached card layers then move,
// rotate, scale and fade in C. On fast-refresh panels, the whole composed scene
// tracks a horizontal drag and settles at vsync; e-ink retains one-refresh page
// snaps. The selected dot follows through the same retained engine.

var DEMOS = [
  { title: 'Constellation', action: 'Shuffle', copy: 'Catch a moving card. Touch follows what is on glass.' },
  { title: 'Magnetic Field', action: 'Pulse', copy: 'Eight cached chips spring between two magnetic rings.' },
  { title: 'Cascade', action: 'Deal', copy: 'Fifteen layers reorder visually without rebuilding contents.' },
  { title: 'MODEL / PRESENT', action: 'Retarget', copy: 'The target jumps now; PRESENT travels there independently.' },
  { title: 'Depth Warp', action: 'Warp', copy: 'Near shards snap past while distant layers drift toward one focus.' },
  { title: 'Layer Storm', action: 'Stress', copy: 'Nearly 16K particles move in one batch. Stress toggles a real 25-tap filter.' },
  { title: 'Shader Portal', action: 'Pulse', copy: 'JS encodes one draw; the render worker paints a custom shader into a retained layer.' },
  { title: 'Reconcile Deck', action: 'Mutate', copy: 'Keys preserve identity; layout changes move layers and repaint only changed deps.' }
];

var CONSTELLATION = [
  { key: 'signal', label: 'SIGNAL', fill: '#DCEBFF', border: '#163A63' },
  { key: 'pulse',  label: 'PULSE',  fill: '#FFE4CF', border: '#7A3214' },
  { key: 'drift',  label: 'DRIFT',  fill: '#DEF3DE', border: '#245B2A' }
];

var CHIP_COLORS = [
  ['#DCEBFF', '#163A63'], ['#FFE4CF', '#7A3214'],
  ['#DEF3DE', '#245B2A'], ['#F1E3FF', '#56306E']
];

module.exports = {
  name: 'app.present_lab',

  init(env) {
    initState(env, { demoPage: 0, modelTarget: 1, catches: 0, stormBlur: false,
                     shaderPhase: 0, deckFlip: false, deckPhase: 0 });
  },

  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      var s = env.state;
      var drag = env.input.drag || {};
      var swipe = env.input.swipe || {};
      var pageGesture = env.cache('presentLabPageGesture') || null;
      var swipeRegion = env.cache('presentLabSwipeRegion') || { y: 0, h: env.h };
      var canSceneSwipe = env.layers && typeof env.layers.swipe === 'function' &&
                          typeof env.layers.swipeReveal === 'function' &&
                          typeof env.layers.swipeEnd === 'function' &&
                          typeof env.layers.swipeHeader === 'function' &&
                          typeof env.layers.swipeMove === 'function';
      function trackSceneSwipe(dx) {
        var prevX = drag.prevX == null ? drag.x : drag.prevX;
        var prevDx = (prevX || 0) - (drag.startX || 0);
        return env.layers.swipe(dx, swipeRegion.y, swipeRegion.h,
                                drag.timeMs, prevDx, drag.prevTimeMs);
      }

      if ((s.demoPage || 0) === 7 && ui && ui.dispatch) {
        var declarativeAction = ui.dispatch(env);
        if (declarativeAction) return declarativeAction === true ? claimed(true) : declarativeAction;
      }

      // Live horizontal paging is intentionally app-specific for now: it is a
      // visible stress test for the compositor's full-scene gesture primitive,
      // while the shared page helper remains a cheap one-refresh control for
      // e-ink and software-only hosts.
      if (drag.active) {
        var dragDx = (drag.x || 0) - (drag.startX || 0);
        var dragDy = (drag.y || 0) - (drag.startY || 0);
        if (pageGesture) {
          pageGesture.dx = dragDx;
          env.cache('presentLabPageGesture', pageGesture);
          if (canSceneSwipe && trackSceneSwipe(dragDx)) {
            return claimed(false);
          }
        } else if (Math.abs(dragDx) > 10 && Math.abs(dragDx) > Math.abs(dragDy) * 1.15) {
          var dragStep = dragDx < 0 ? 1 : -1;
          var dragTo = ((s.demoPage + dragStep) % DEMOS.length + DEMOS.length) % DEMOS.length;
          if (canSceneSwipe &&
              trackSceneSwipe(dragDx) &&
              env.layers.swipeReveal(dragStep)) {
            pageGesture = { from: s.demoPage, to: dragTo, direction: dragStep, dx: dragDx };
            env.cache('presentLabPageGesture', pageGesture);
            env.cache('presentLabHeaderTransition', {
              from: s.demoPage, to: dragTo, direction: dragStep, interactive: true
            });
            // Render the neighbor now, while the finger is still down. The
            // compositor retained the outgoing scene before this state change.
            self._discardPageBody(env, s.demoPage);
            s.demoPage = dragTo;
            return claimed(true);
          }
        }
      }

      if ((swipe.active || drag.ended) && pageGesture) {
        var threshold = Math.max(72, Math.round(env.w * 0.16));
        var sameDirection = pageGesture.direction > 0 ? pageGesture.dx < 0 : pageGesture.dx > 0;
        var flingMatches = swipe.active &&
          ((pageGesture.direction > 0 && swipe.dir === 'left') ||
           (pageGesture.direction < 0 && swipe.dir === 'right'));
        var commitPage = sameDirection &&
          (Math.abs(pageGesture.dx) >= threshold || flingMatches);
        env.layers.swipeEnd(commitPage ? pageGesture.direction : 0);
        if (!commitPage) {
          s.demoPage = pageGesture.from;
        }
        env.cache('presentLabPageGesture', null);
        // Cancellation keeps the existing outgoing/incoming pair alive until
        // C completes the return; the layer engine requests one cleanup JS
        // render afterwards. Repainting here would swap the neighbor mid-slide.
        return claimed(false);
      }

      if (swipe.active && (swipe.dir === 'left' || swipe.dir === 'right')) {
        var flingStep = swipe.dir === 'left' ? 1 : -1;
        var flingFrom = s.demoPage;
        if (canSceneSwipe &&
            env.layers.swipe(0, swipeRegion.y, swipeRegion.h) &&
            env.layers.swipeReveal(flingStep) && env.layers.swipeEnd(flingStep)) {
          var flingTo = ((flingFrom + flingStep) % DEMOS.length + DEMOS.length) % DEMOS.length;
          env.cache('presentLabHeaderTransition', {
            from: flingFrom, to: flingTo, direction: flingStep, interactive: true
          });
          self._discardPageBody(env, flingFrom);
          s.demoPage = flingTo;
          return claimed(true);
        }
      }

      if (pageGesture && env.input.touch && env.input.touch.type === 'cancel') {
        if (canSceneSwipe) env.layers.swipeEnd(0);
        s.demoPage = pageGesture.from;
        env.cache('presentLabPageGesture', null);
        return claimed(false);
      }

      var beforePage = s.demoPage;
      var nav = pageListInput(env, {
        stateKey: 'demoPage', totalPages: DEMOS.length, wrap: true
      });
      if (nav.handled) {
        if (nav.changed) {
          var forward = env.input.hit === '_page_next' ||
                        env.input.key === 'ArrowRight' || env.input.key === 'ArrowDown';
          env.cache('presentLabHeaderTransition', {
            from: beforePage, to: s.demoPage, direction: forward ? 1 : -1, cancel: false
          });
          self._discardPageBody(env, beforePage);
        }
        return { handled: true, repaint: nav.changed };
      }
      if (nav.repaint) return { handled: false, repaint: true };

      var numericPage = Number(env.input.text);
      if (Number.isInteger(numericPage) && numericPage >= 1 && numericPage <= DEMOS.length) {
        var next = numericPage - 1;
        var changed = next !== s.demoPage;
        if (changed) env.cache('presentLabHeaderTransition', {
          from: s.demoPage, to: next, direction: next > s.demoPage ? 1 : -1, cancel: false
        });
        if (changed) self._discardPageBody(env, s.demoPage);
        s.demoPage = next;
        return { handled: true, repaint: changed };
      }

      var hit = env.input.hit || '';
      if (hit === 'demo_action' || env.input.key === 'Enter' || env.input.key === ' ') {
        return self._activate(env);
      }

      if (hit.indexOf('const:') === 0) {
        var key = hit.slice(6);
        var which = 0;
        for (var i = 0; i < CONSTELLATION.length; i++)
          if (CONSTELLATION[i].key === key) which = i;
        var caughtAt = env.layers.present('const:' + key);
        env.state.catches++;
        env.log('present_lab: caught ' + key + ' at ' +
                Math.round(caughtAt.cx) + ',' + Math.round(caughtAt.cy));
        self._launchConstellation(env, which);
        return claimed(false);
      }

      if (hit.indexOf('magnet:') === 0) {
        var mi = parseInt(hit.slice(7), 10) || 0;
        var mf = self._frame(env);
        var mcx = mf.x + Math.floor(mf.w / 2);
        var mcy = mf.y + Math.floor(mf.h / 2);
        var mp = env.layers.present('magnet:' + mi);
        env.layers.to('magnet:' + mi, {
          cx: mcx + (mi % 3 - 1) * 22,
          cy: mcy + (mi % 2 ? 24 : -24),
          scale: 1.35,
          rotation: (mp ? mp.rotation : 0) + 240,
          duration: 1500, ease: 'spring'
        });
        return claimed(false);
      }

      if (hit.indexOf('cascade:') === 0) {
        var ci = parseInt(hit.slice(8), 10) || 0;
        var cf = self._frame(env);
        var cp = env.layers.present('cascade:' + ci);
        env.layers.to('cascade:' + ci, {
          cx: cf.x + Math.floor(cf.w / 2),
          cy: cf.y + Math.floor(cf.h / 2),
          scale: 1.4, opacity: 0.88,
          rotation: (cp ? cp.rotation : 0) + 360,
          duration: 1700, ease: 'spring'
        });
        return claimed(false);
      }

      if (hit.indexOf('depth:') === 0 && hit !== 'depth:focus') {
        var di = parseInt(hit.slice(6), 10) || 0;
        var df = self._frame(env);
        var dp = env.layers.present('depth:' + di);
        env.layers.to('depth:' + di, {
          cx: df.x + df.w / 2, cy: df.y + df.h / 2,
          scale: 1.55, opacity: 1,
          rotation: (dp ? dp.rotation : 0) + 210,
          duration: 1350, ease: 'spring'
        });
        return claimed(false);
      }

      if (hit.indexOf('storm:') === 0) {
        var si = parseInt(hit.slice(6), 10) || 0;
        var sf = self._frame(env);
        var sp = env.layers.present('storm:' + si);
        env.layers.to('storm:' + si, {
          cx: sf.x + sf.w / 2, cy: sf.y + sf.h / 2,
          scale: 6.2, opacity: 0.18,
          rotation: (sp ? sp.rotation : 0) + 360,
          duration: 1200, ease: 'spring'
        });
        return claimed(false);
      }

      if (hit === 'shader:portal') return self._activate(env);

      if (hit === 'model:present') return self._retargetModel(env);
      return false;
    });
  },

  _activate(env) {
    var page = env.state.demoPage || 0;
    if (page === 0) this._launchConstellation(env, -1);
    else if (page === 1) this._pulseMagnet(env);
    else if (page === 2) this._dealCascade(env);
    else if (page === 3) return this._retargetModel(env);
    else if (page === 4) this._warpDepth(env);
    else if (page === 5) {
      env.state.stormBlur = !env.state.stormBlur;
      this._gustStorm(env);
      env.log('present_lab: storm filter=' + (env.state.stormBlur ? 'blur25' : 'none'));
      return claimed(true);
    } else if (page === 6) {
      env.state.shaderPhase = (env.state.shaderPhase || 0) + 1;
      this._paintShader(env, true);
      return claimed(false);
    } else {
      env.state.deckFlip = !env.state.deckFlip;
      env.state.deckPhase = (env.state.deckPhase || 0) + 1;
      return claimed(true);
    }
    env.log('present_lab: native action page=' + page);
    return claimed(false);
  },

  _frame(env) {
    return (env.cache && env.cache('presentLabFrame')) || {
      x: PAD, y: uiHeaderTopInset(env) + 150,
      w: env.w - PAD * 2, h: env.h - uiHeaderTopInset(env) - 330
    };
  },

  _discardPageBody(env, page) {
    if (!env.layers || typeof env.layers.discard !== 'function') return 0;
    var prefixes = ['const:', 'magnet:', 'cascade:', 'model:', 'depth:', 'storm:', 'shader:', 'root/'];
    return env.layers.discard(prefixes[page] || '');
  },

  _constellationLayout(env) {
    var f = this._frame(env);
    var cardW = clamp(Math.round(f.w * 0.23), 150, 230);
    var cardH = Math.round(cardW * 0.56);
    var left = f.x + Math.max(cardW / 2, Math.round(f.w * 0.16));
    var right = f.x + f.w - Math.max(cardW / 2, Math.round(f.w * 0.16));
    var top = f.y + Math.max(cardH / 2 + 20, Math.round(f.h * 0.12));
    var bottom = f.y + f.h - Math.max(cardH / 2 + 20, Math.round(f.h * 0.12));
    return {
      cardW: cardW, cardH: cardH,
      leftTop: { x: left, y: top }, rightTop: { x: right, y: top + cardH },
      leftBottom: { x: left + cardW * 0.3, y: bottom },
      rightBottom: { x: right - cardW * 0.2, y: bottom - cardH }
    };
  },

  _launchConstellation(env, caught) {
    var phase = (env.cache('presentLabConstPhase') || 0) + 1;
    env.cache('presentLabConstPhase', phase);
    var p = this._constellationLayout(env);
    var destinations = phase % 2 ? [p.rightTop, p.leftBottom, p.rightBottom]
                                 : [p.leftBottom, p.rightBottom, p.leftTop];
    for (var i = 0; i < CONSTELLATION.length; i++) {
      var d = destinations[(i + phase) % destinations.length];
      var key = 'const:' + CONSTELLATION[i].key;
      var present = env.layers.present(key);
      env.layers.to(key, {
        cx: d.x, cy: d.y,
        rotation: (present ? present.rotation : 0) + (i % 2 ? -155 : 155),
        scale: i === caught ? 1.22 : (0.92 + i * 0.08),
        opacity: i === caught ? 0.76 : 1,
        duration: i === caught ? 2400 : 3600 + i * 400,
        ease: i === caught ? 'spring' : 'ease'
      });
    }
  },

  _pulseMagnet(env) {
    var f = this._frame(env);
    var phase = (env.cache('presentLabMagnetPhase') || 0) + 1;
    env.cache('presentLabMagnetPhase', phase);
    var cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    var inner = phase % 2 === 1;
    var rx = f.w * (inner ? 0.16 : 0.39);
    var ry = f.h * (inner ? 0.13 : 0.37);
    for (var i = 0; i < 8; i++) {
      var a = Math.PI * 2 * i / 8 + phase * 0.24;
      var present = env.layers.present('magnet:' + i);
      env.layers.to('magnet:' + i, {
        cx: cx + Math.cos(a) * rx,
        cy: cy + Math.sin(a) * ry,
        rotation: (present ? present.rotation : 0) + (inner ? 135 : -95),
        scale: inner ? 1.12 : 0.88,
        opacity: inner ? 1 : 0.82,
        duration: 2100 + i * 70, ease: 'spring'
      });
    }
  },

  _dealCascade(env) {
    var f = this._frame(env);
    var phase = (env.cache('presentLabCascadePhase') || 0) + 1;
    env.cache('presentLabCascadePhase', phase);
    var fan = phase % 2 === 1;
    var cardW = clamp(Math.round(f.w * 0.17), 92, 160);
    var cardH = Math.round(cardW * 0.58);
    for (var i = 0; i < 15; i++) {
      var col = i % 3, row = Math.floor(i / 3);
      var gx = f.x + (col + 0.5) * f.w / 3;
      var gy = f.y + (row + 0.5) * f.h / 5;
      var t = i / 14 - 0.5;
      var fx = f.x + f.w / 2 + t * f.w * 0.62;
      var fy = f.y + f.h * 0.54 + Math.abs(t) * f.h * 0.18;
      env.layers.to('cascade:' + i, {
        cx: fan ? fx : gx, cy: fan ? fy : gy,
        rotation: fan ? t * 70 : (row % 2 ? 5 : -5),
        scale: fan ? 1.05 : 0.86,
        opacity: fan ? 0.94 : 0.78 + row * 0.04,
        duration: 1500 + i * 45, ease: i % 3 === 0 ? 'spring' : 'ease'
      });
    }
  },

  _modelPositions(env) {
    var f = this._frame(env);
    var insetX = f.w * 0.18, insetY = f.h * 0.18;
    return [
      { x: f.x + insetX, y: f.y + insetY },
      { x: f.x + f.w - insetX, y: f.y + insetY },
      { x: f.x + f.w - insetX, y: f.y + f.h - insetY },
      { x: f.x + insetX, y: f.y + f.h - insetY }
    ];
  },

  _retargetModel(env) {
    var positions = this._modelPositions(env);
    env.state.modelTarget = ((env.state.modelTarget || 0) + 1) % positions.length;
    var d = positions[env.state.modelTarget];
    var p = env.layers.present('model:present');
    env.layers.to('model:present', {
      cx: d.x, cy: d.y,
      rotation: (p ? p.rotation : 0) + 145,
      scale: env.state.modelTarget % 2 ? 1.16 : 0.92,
      opacity: 1, duration: 3200, ease: 'ease'
    });
    // The MODEL marker is immediate-mode, so this action asks for exactly one
    // JS repaint. All motion after that frame belongs to C.
    return claimed(true);
  },

  _depthLayout(env, phase) {
    var f = this._frame(env);
    var center = { x: f.x + f.w / 2, y: f.y + f.h / 2 };
    var focuses = [
      { x: f.x + f.w * 0.30, y: f.y + f.h * 0.30 },
      { x: f.x + f.w * 0.72, y: f.y + f.h * 0.38 },
      { x: f.x + f.w * 0.58, y: f.y + f.h * 0.72 },
      center
    ];
    var focus = focuses[((phase || 0) % focuses.length + focuses.length) % focuses.length];
    var anchors = [
      [-0.36, -0.31], [-0.10, -0.38], [0.20, -0.32], [0.37, -0.12],
      [-0.38,  0.03], [-0.16,  0.15], [0.14,  0.08], [0.36,  0.21],
      [-0.29,  0.34], [-0.02,  0.38], [0.24,  0.34], [0.04, -0.06]
    ];
    return { frame: f, center: center, focus: focus, anchors: anchors };
  },

  _warpDepth(env) {
    var phase = (env.cache('presentLabDepthPhase') || 0) + 1;
    env.cache('presentLabDepthPhase', phase);
    var layout = this._depthLayout(env, phase);
    var f = layout.frame;
    var shiftX = layout.focus.x - layout.center.x;
    var shiftY = layout.focus.y - layout.center.y;
    for (var i = 0; i < 12; i++) {
      var depth = Math.floor(i / 4); // far, middle, near
      var strength = [0.20, 0.52, 0.92][depth];
      var a = layout.anchors[i];
      var baseX = layout.center.x + a[0] * f.w;
      var baseY = layout.center.y + a[1] * f.h;
      var shardW = clamp(Math.round(f.w * (0.10 + depth * 0.025)), 80, 150);
      var shardH = Math.round(shardW * (depth === 2 ? 0.72 : 0.48));
      var targetScale = [0.62, 0.88, 1.14][depth];
      var guardX = shardW * targetScale / 2 + 8;
      var guardY = shardH * targetScale / 2 + 8;
      var targetX = clamp(baseX - shiftX * strength,
                          f.x + guardX, f.x + f.w - guardX);
      var targetY = clamp(baseY - shiftY * strength,
                          f.y + guardY, f.y + f.h - guardY);
      var p = env.layers.present('depth:' + i);
      env.layers.to('depth:' + i, {
        cx: targetX, cy: targetY,
        rotation: (p ? p.rotation : 0) + (i % 2 ? -1 : 1) * (20 + depth * 22),
        scale: targetScale,
        opacity: [0.42, 0.72, 1][depth],
        duration: [2600, 2050, 1450][depth] + (i % 4) * 90,
        ease: depth === 2 ? 'spring' : 'ease'
      });
    }
    env.layers.to('depth:focus', {
      cx: layout.focus.x, cy: layout.focus.y,
      scale: phase % 2 ? 1.35 : 0.9,
      duration: 1100, ease: 'spring'
    });
  },

  _gustStorm(env) {
    var phase = (env.cache('presentLabStormPhase') || 0) + 1;
    env.cache('presentLabStormPhase', phase);
    var f = this._frame(env);
    var cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    var count = env.cache('presentLabStormCount') || 48;
    var movers = Math.min(count, 1024);
    var batch = layerBatch(env);
    for (var i = 0; i < movers; i++) {
      var a = phase * 0.83 + i * 1.91;
      var key = 'storm:' + i;
      if (batch) {
        var slot = batch.slot(key);
        var oldX = batch.get(slot, 'posX');
        var oldY = batch.get(slot, 'posY');
        var duration = 12000 + (i % 8) * 120;
        var ease = i % 5 === 0 ? 'spring' : 'ease';
        var angle = (phase * 190 + i * 23) * Math.PI / 180;
        var scale = 0.82 + ((i * 7 + phase) % 8) * 0.045;
        batch.set(slot, 'posX', clamp((oldX || cx) + Math.sin(a) * f.w * 0.055,
                                     f.x + 8, f.x + f.w - 8), duration, ease)
             .set(slot, 'posY', clamp((oldY || cy) + Math.cos(a * 1.17) * f.h * 0.075,
                                     f.y + 8, f.y + f.h - 8), duration, ease)
             .set(slot, 'mat0', Math.cos(angle) * scale, duration, ease)
             .set(slot, 'mat1', Math.sin(angle) * scale, duration, ease)
             .set(slot, 'mat4', -Math.sin(angle) * scale, duration, ease)
             .set(slot, 'mat5', Math.cos(angle) * scale, duration, ease)
             .set(slot, 'opacity', 0.28 + ((i * 5 + phase) % 7) * 0.035,
                  duration, ease);
      } else {
        var p = env.layers.present(key);
        env.layers.to(key, {
          cx: clamp((p ? p.cx : cx) + Math.sin(a) * f.w * 0.055,
                    f.x + 8, f.x + f.w - 8),
          cy: clamp((p ? p.cy : cy) + Math.cos(a * 1.17) * f.h * 0.075,
                    f.y + 8, f.y + f.h - 8),
          rotation: (p ? p.rotation : 0) + (i % 2 ? -1 : 1) * (190 + i % 7 * 23),
          scale: 0.82 + ((i * 7 + phase) % 8) * 0.045,
          opacity: 0.28 + ((i * 5 + phase) % 7) * 0.035,
          duration: 12000 + (i % 8) * 120,
          ease: i % 5 === 0 ? 'spring' : 'ease'
        });
      }
    }
    if (batch) batch.commit();
    env.log('present_lab: storm stress phase=' + phase +
            ' movers=' + movers + ' retained=' + count);
  },

  layout(env) {
    if ((env.state.demoPage || 0) !== 7 || !env.ui) return null;
    var f = this._frame(env), phase = env.state.deckPhase || 0;
    var order = env.state.deckFlip ? ['C','A','B'] : ['A','B','C'];
    var colors = { A:['#DCEBFF','#163A63'], B:['#FFE4CF','#7A3214'], C:['#DEF3DE','#245B2A'] };
    var kids = [env.ui.canvas({
      key:'deck:canvas',x:f.x,y:f.y,w:f.w,h:f.h,deps:[phase],z:5,
      draw:function(ctx){
        ctx.clear('#F4F1EA');ctx.setColor('#D1CCC1');
        for(var x=0;x<f.w;x+=Math.max(32,Math.round(f.w/12)))ctx.drawLine(x,0,f.w-x,f.h);
        ctx.setColor('#8A8479');ctx.setFont(FONT.tiny);ctx.fillText('CPU CANVAS  deps='+phase,GAP,GAP);
      }
    }).transition(env.ui.FADE)];
    for(var i=0;i<order.length;i++){
      var id=order[i],c=colors[id],targetX=f.x+f.w*(0.22+i*0.28);
      kids.push(env.ui.text('KEY '+id,{
        key:'deck:'+id,x:targetX-95,y:f.y+f.h*(0.28+i*0.18),w:190,h:108,
        fill:c[0],border:c[1],radius:22,fontSize:FONT.small,z:20+i,
        deps:[id],transition:env.ui.SPRING
      }).enter({x:i%2?-160:160,scale:.7,duration:520,ease:'spring'})
        .exit({y:100,scale:.6,duration:280,ease:'ease'})
        .on({tap:function(e){e.state.deckFlip=!e.state.deckFlip;
          e.state.deckPhase=(e.state.deckPhase||0)+1;e.invalidate();return claimed(true);}}));
    }
    return env.ui.zstack({key:'deck:root',x:f.x,y:f.y,w:f.w,h:f.h},kids);
  },

  render(ctx, env) {
    env.log('present_lab: JS render page=' + (env.state.demoPage || 0));
    ctx.clear('#FAFAF7');
    var page = clamp(env.state.demoPage || 0, 0, DEMOS.length - 1);
    env.state.demoPage = page;
    var demo = DEMOS[page];
    var pendingHeader = env.cache('presentLabHeaderTransition');
    if (pendingHeader && (pendingHeader.from < 0 || pendingHeader.from >= DEMOS.length ||
                          pendingHeader.to < 0 || pendingHeader.to >= DEMOS.length))
      env.cache('presentLabHeaderTransition', null);
    var retainedHeader = !!env.layers && !isEinkSlow(env);
    var navTitleSlot = {};
    var headerBottom = drawHeader(ctx, env, 'PRESENT Lab', {
      action: { label: demo.action, id: 'demo_action', filled: true, reserveOnly: true },
      titleReserveOnly: retainedHeader,
      titleSlot: navTitleSlot
    });

    var pagerH = uiCompactPagerHeight(env);
    var pagerY = env.h - uiFooterBottomPad(env) - pagerH;
    var copyH = FONT.small * 2 + GAP * 3;
    var titleY = headerBottom + GAP * 2;
    var bodyY = titleY + FONT.title + GAP * 2;
    // Header action, page heading and FPS are fixed chrome whose state is
    // scrubbed/faded. Only the body below them moves horizontally.
    env.cache('presentLabSwipeRegion', {
      y: bodyY, h: Math.max(1, pagerY - bodyY)
    });
    var bodyBottom = pagerY - copyH - GAP;
    var frame = { x: PAD, y: bodyY, w: env.w - PAD * 2, h: Math.max(160, bodyBottom - bodyY) };
    env.cache('presentLabFrame', frame);

    this._drawNavTitle(env, page, navTitleSlot, retainedHeader);
    this._drawHeaderAction(ctx, env, page);
    this._drawPageTitle(ctx, env, page, titleY);

    if (page === 0) this._drawConstellation(ctx, env);
    else if (page === 1) this._drawMagnet(ctx, env);
    else if (page === 2) this._drawCascade(ctx, env);
    else if (page === 3) this._drawModelPresent(ctx, env);
    else if (page === 4) this._drawDepthWarp(ctx, env);
    else if (page === 5) this._drawLayerStorm(ctx, env);
    else if (page === 6) this._drawShaderPortal(ctx, env);
    else this._drawReconcileDeck(ctx, env);

    ctx.setFont(FONT.small);
    ctx.setColor('#555555');
    var lines = wrapText(ctx, demo.copy, env.w - PAD * 2);
    var copyY = bodyBottom + GAP;
    for (var li = 0; li < lines.length && li < 2; li++) {
      var tm = ctx.measureText(lines[li]);
      ctx.fillText(lines[li], Math.floor((env.w - tm.width) / 2), copyY + li * (FONT.small + 4));
    }

    ctx.setColor('#111111');
    this._drawFps(ctx, env, titleY, page);
    var pagerTransition = env.cache('presentLabHeaderTransition');
    drawPageIndicator(ctx, env, page, DEMOS.length, PAD, pagerY,
                      env.w - PAD * 2, pagerH,
                      { transition: pagerTransition });
    if (pagerTransition) env.cache('presentLabHeaderTransition', null);
  },

  _headerActionRect(ctx, env, page) {
    ctx.setFont(FONT.back);
    var m = ctx.measureText(DEMOS[page].action);
    var h = FONT.back + 14;
    var w = Math.ceil(m.width) + 24;
    return {
      cx: env.w - PAD - w / 2,
      cy: uiHeaderTopInset(env) + PAD - 4 + h / 2,
      w: w, h: h
    };
  },

  _drawNavTitle(env, page, slot, enabled) {
    if (!enabled || !slot || slot.w == null) return;
    var key = 'chrome:navtitle';
    var rect = {
      cx: slot.x + slot.w / 2,
      cy: slot.y + slot.h / 2,
      w: Math.ceil(slot.w) + 10,
      h: Math.max(FONT.title + 8, Math.ceil(slot.h) + 8)
    };
    env.layers.card(key, {
      cx: rect.cx, cy: rect.cy, w: rect.w, h: rect.h, radius: 0,
      fill: '#FAFAF7', border: '#FAFAF7',
      label: slot.text || 'PRESENT Lab', labelColor: '#111111',
      fontSize: FONT.title, z: 32000
    });

    var previous = env.cache('presentLabNavTitleSlot');
    var tr = env.cache('presentLabHeaderTransition');
    if (previous && tr && tr.from !== tr.to) {
      var fromCx = previous.x + previous.w / 2;
      var fromCy = previous.y + previous.h / 2;
      if (tr.interactive && typeof env.layers.swipeMove === 'function') {
        // The title text is stable, but its center shifts when the right action
        // changes width. Move that one retained texture with the page timeline
        // instead of crossfading two copies or redrawing at the new x.
        env.layers.swipeMove(key, fromCx, fromCy, rect.cx, rect.cy);
      } else {
        env.layers.to(key, {
          cx: rect.cx, cy: rect.cy, duration: 210, ease: 'ease'
        });
      }
    } else {
      // First render and post-settle cleanup both land exactly on layout.
      env.layers.to(key, { cx: rect.cx, cy: rect.cy, duration: 0 });
    }
    env.cache('presentLabNavTitleSlot', slot);
  },

  _headerActionCard(env, page, rect, hit, initial) {
    env.layers.card('chrome:action:' + page, {
      cx: initial ? initial.cx : rect.cx,
      cy: initial ? initial.cy : rect.cy,
      w: rect.w, h: rect.h, radius: 0,
      fill: '#111111', border: '#111111',
      label: DEMOS[page].action, labelColor: '#FFFFFF', fontSize: FONT.back,
      opacity: initial && initial.opacity != null ? initial.opacity : 1,
      hit: hit ? 'demo_action' : '', z: 31000
    });
  },

  _drawHeaderAction(ctx, env, page) {
    if (!env.layers || isEinkSlow(env)) {
      // E-ink keeps one-refresh semantics; drawHeader reserved the geometry,
      // so paint the static action directly with the same dimensions.
      var sr = this._headerActionRect(ctx, env, page);
      ctx.setColor('#111111');
      ctx.fillRect(sr.cx - sr.w / 2, sr.cy - sr.h / 2, sr.w, sr.h);
      ctx.setColor('#FFFFFF'); ctx.setFont(FONT.back);
      var sm = ctx.measureText(DEMOS[page].action);
      ctx.fillText(DEMOS[page].action, sr.cx - sm.width / 2, sr.cy - sm.height / 2);
      ctx.setColor('#111111');
      return;
    }

    var tr = env.cache('presentLabHeaderTransition');
    if (!tr || tr.from === tr.to) {
      var r = this._headerActionRect(ctx, env, page);
      this._headerActionCard(env, page, r, true, null);
      return;
    }

    var fromRect = this._headerActionRect(ctx, env, tr.from);
    var toRect = this._headerActionRect(ctx, env, tr.to);
    var rects = env.cache('presentLabHeaderRects') || {};
    rects[tr.from] = fromRect;
    rects[tr.to] = toRect;
    env.cache('presentLabHeaderRects', rects);
    // The action is fixed navbar chrome. Its right edge and vertical position
    // must not wander with page direction; only the differently sized cards
    // crossfade as swipe progress changes.
    var lift = 0;
    this._headerActionCard(env, tr.from, fromRect, false, null);
    this._headerActionCard(env, tr.to, toRect, true, null);
    if (tr.interactive && typeof env.layers.swipeHeader === 'function') {
      // The native swipe position is already resampled at display time. Bind
      // both cards to that exact progress so a slow drag scrubs the crossfade,
      // release settles it with the page, and cancellation reverses it without
      // an independent timer or another JS frame. A zero lift pins their Y.
      env.layers.swipeHeader('chrome:action:' + tr.from,
                             'chrome:action:' + tr.to,
                             tr.direction, lift);
      return;
    }
    // Reset the incoming label just off its slot before animating it in.
    env.layers.to('chrome:action:' + tr.to, {
      cx: toRect.cx, cy: toRect.cy + lift * tr.direction,
      opacity: 0, duration: 0
    });
    env.layers.to('chrome:action:' + tr.from, {
      cx: fromRect.cx, cy: fromRect.cy - lift * tr.direction,
      opacity: 0, duration: 160, ease: 'ease'
    });
    env.layers.to('chrome:action:' + tr.to, {
      cx: toRect.cx, cy: toRect.cy, opacity: 1, duration: 210, ease: 'ease'
    });
  },

  _pageTitleLabel(page) {
    return (page + 1) + '. ' + DEMOS[page].title;
  },

  _pageTitleRect(ctx, page, titleY) {
    ctx.setFont(FONT.title);
    var m = ctx.measureText(this._pageTitleLabel(page));
    var h = Math.max(FONT.title + 8, Math.ceil(m.height) + 8);
    var w = Math.ceil(m.width) + 10;
    return { cx: PAD + w / 2, cy: titleY + h / 2, w: w, h: h };
  },

  _pageTitleCard(env, page, rect) {
    env.layers.card('chrome:title:' + page, {
      cx: rect.cx, cy: rect.cy, w: rect.w, h: rect.h, radius: 0,
      fill: '#FAFAF7', border: '#FAFAF7',
      label: this._pageTitleLabel(page), labelColor: '#111111',
      fontSize: FONT.title, z: 30000
    });
  },

  _drawPageTitle(ctx, env, page, titleY) {
    var tr = env.cache('presentLabHeaderTransition');
    if (!env.layers || isEinkSlow(env)) {
      ctx.setColor('#111111');
      ctx.setFont(FONT.title);
      ctx.fillText(this._pageTitleLabel(page), PAD, titleY);
      if (tr) env.cache('presentLabHeaderTransition', null);
      return;
    }
    if (!tr || tr.from === tr.to) {
      this._pageTitleCard(env, page, this._pageTitleRect(ctx, page, titleY));
      return;
    }

    var fromRect = this._pageTitleRect(ctx, tr.from, titleY);
    var toRect = this._pageTitleRect(ctx, tr.to, titleY);
    // Keep the two long labels spatially distinct while they crossfade. A
    // shallow action-label lift works for short words, but page titles need
    // most of a text line or they read as one garbled jumping label.
    var lift = Math.max(28, Math.round(fromRect.h * 0.72));
    this._pageTitleCard(env, tr.from, fromRect);
    this._pageTitleCard(env, tr.to, toRect);
    if (tr.interactive && typeof env.layers.swipeHeader === 'function') {
      env.layers.swipeHeader('chrome:title:' + tr.from,
                             'chrome:title:' + tr.to,
                             tr.direction, lift);
    } else {
      env.layers.to('chrome:title:' + tr.to, {
        cx: toRect.cx, cy: toRect.cy + lift * tr.direction,
        opacity: 0, duration: 0
      });
      env.layers.to('chrome:title:' + tr.from, {
        cx: fromRect.cx, cy: fromRect.cy - lift * tr.direction,
        opacity: 0, duration: 160, ease: 'ease'
      });
      env.layers.to('chrome:title:' + tr.to, {
        cx: toRect.cx, cy: toRect.cy,
        opacity: 1, duration: 210, ease: 'ease'
      });
    }
  },

  _drawFps(ctx, env, titleY, page) {
    var perf = page === 5;
    var h = clamp(Math.round(FONT.small * 1.55), 42, 64);
    // The native metric layer rewrites the label every frame, so measure the
    // widest string it can produce instead of guessing: an under-sized badge
    // draws its centered text straight off the right edge of the screen.
    ctx.setFont(FONT.tiny);
    var widest = perf ? '16384L  120 FPS  P95 120ms' : '120 FPS';
    var w = Math.min(Math.round(ctx.measureText(widest).width + h),
                     env.w - PAD * 2);
    var cx = env.w - PAD - w / 2;
    var cy = titleY + FONT.title / 2;
    if (isEinkSlow(env) || !env.layers) {
      ctx.setColor('#111111');
      ctx.setFont(FONT.small);
      var label = 'E-INK';
      var m = ctx.measureText(label);
      ctx.fillText(label, cx - m.width / 2, cy - m.height / 2);
      return;
    }
    env.layers.card('chrome:fps', {
      cx: cx, cy: cy, w: w, h: h, radius: Math.round(h / 2),
      fill: '#111111', border: '#111111',
      label: perf ? '-- FPS  P95 --ms' : '-- FPS',
      labelColor: '#FFFFFF', fontSize: FONT.tiny,
      metric: perf ? 'perf' : 'fps', z: 29000
    });
  },

  _drawConstellation(ctx, env) {
    var p = this._constellationLayout(env);
    ctx.setColor('#B7B7B1');
    ctx.setLineWidth(2);
    ctx.drawLine(p.leftTop.x, p.leftTop.y, p.rightBottom.x, p.rightBottom.y);
    ctx.drawLine(p.rightTop.x, p.rightTop.y, p.leftBottom.x, p.leftBottom.y);
    ctx.drawLine(p.leftTop.x, p.leftTop.y, p.rightTop.x, p.rightTop.y);
    ctx.setLineWidth(1);
    var docks = [p.leftTop, p.rightTop, p.leftBottom, p.rightBottom];
    for (var d = 0; d < docks.length; d++) {
      ctx.setColor('#E1E1DC'); ctx.fillCircle(docks[d].x, docks[d].y, 26);
      ctx.setColor('#8A8A84'); ctx.drawCircle(docks[d].x, docks[d].y, 26);
      ctx.fillCircle(docks[d].x, docks[d].y, 5);
    }
    var fresh = !env.layers.present('const:signal');
    var starts = [p.leftTop, p.rightTop, p.leftBottom];
    for (var i = 0; i < CONSTELLATION.length; i++) {
      var c = CONSTELLATION[i];
      env.layers.card('const:' + c.key, {
        cx: starts[i].x, cy: starts[i].y,
        w: p.cardW, h: p.cardH, radius: 22,
        fill: c.fill, border: c.border,
        label: c.label, labelColor: '#111111', fontSize: Math.round(p.cardH * 0.24),
        hit: 'const:' + c.key, z: 20 + i
      });
    }
    if (fresh) this._launchConstellation(env, -1);
  },

  _drawMagnet(ctx, env) {
    var f = this._frame(env);
    var cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    ctx.setColor('#D9D9D4'); ctx.fillCircle(cx, cy, Math.min(f.w, f.h) * 0.14);
    ctx.setColor('#777771'); ctx.drawCircle(cx, cy, Math.min(f.w, f.h) * 0.14);
    ctx.drawCircle(cx, cy, Math.min(f.w, f.h) * 0.31);
    ctx.setColor('#111111'); ctx.fillCircle(cx, cy, 12);
    var chipW = clamp(Math.round(f.w * 0.13), 76, 132);
    var chipH = Math.round(chipW * 0.58);
    var fresh = !env.layers.present('magnet:0');
    for (var i = 0; i < 8; i++) {
      var a = Math.PI * 2 * i / 8;
      var colors = CHIP_COLORS[i % CHIP_COLORS.length];
      env.layers.card('magnet:' + i, {
        cx: cx + Math.cos(a) * f.w * 0.38,
        cy: cy + Math.sin(a) * f.h * 0.36,
        w: chipW, h: chipH, radius: Math.round(chipH / 2),
        fill: colors[0], border: colors[1],
        label: String(i + 1), labelColor: '#111111', fontSize: Math.round(chipH * 0.35),
        hit: 'magnet:' + i, z: 30 + i
      });
    }
    if (fresh) this._pulseMagnet(env);
  },

  _drawCascade(ctx, env) {
    var f = this._frame(env);
    ctx.setColor('#D0D0CA');
    ctx.drawLine(f.x + f.w / 2, f.y, f.x + f.w / 2, f.y + f.h);
    ctx.drawLine(f.x, f.y + f.h / 2, f.x + f.w, f.y + f.h / 2);
    var cardW = clamp(Math.round(f.w * 0.17), 92, 160);
    var cardH = Math.round(cardW * 0.58);
    var fresh = !env.layers.present('cascade:0');
    for (var i = 0; i < 15; i++) {
      var colors = CHIP_COLORS[i % CHIP_COLORS.length];
      env.layers.card('cascade:' + i, {
        cx: f.x + f.w / 2, cy: f.y + f.h / 2,
        w: cardW, h: cardH, radius: 14,
        fill: colors[0], border: colors[1],
        label: (i < 9 ? '0' : '') + (i + 1), labelColor: '#111111',
        fontSize: Math.round(cardH * 0.31),
        scale: 0.55, opacity: 0.35,
        hit: 'cascade:' + i, z: 40 + i
      });
    }
    if (fresh) this._dealCascade(env);
  },

  _drawModelPresent(ctx, env) {
    var f = this._frame(env);
    var positions = this._modelPositions(env);
    var target = positions[env.state.modelTarget || 0];
    var cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    ctx.setColor('#C6C6C0');
    ctx.drawLine(cx, cy, target.x, target.y);
    ctx.setColor('#111111');
    ctx.drawCircle(target.x, target.y, 42);
    ctx.drawLine(target.x - 54, target.y, target.x + 54, target.y);
    ctx.drawLine(target.x, target.y - 54, target.x, target.y + 54);
    ctx.setFont(FONT.small);
    var modelText = 'MODEL';
    var mt = ctx.measureText(modelText);
    ctx.fillText(modelText, target.x - mt.width / 2, target.y + 58);
    var fresh = !env.layers.present('model:present');
    env.layers.card('model:present', {
      cx: cx, cy: cy,
      w: clamp(Math.round(f.w * 0.25), 160, 250),
      h: clamp(Math.round(f.w * 0.12), 82, 126),
      radius: 24, fill: '#FFE4CF', border: '#7A3214',
      label: 'PRESENT', labelColor: '#111111', fontSize: FONT.small,
      hit: 'model:present', z: 70
    });
    if (fresh) {
      env.layers.to('model:present', {
        cx: target.x, cy: target.y, rotation: 145,
        duration: 3200, ease: 'ease'
      });
    }
  },

  _drawDepthWarp(ctx, env) {
    var phase = env.cache('presentLabDepthPhase') || 0;
    var layout = this._depthLayout(env, phase);
    var f = layout.frame;
    var cx = layout.center.x, cy = layout.center.y;

    // Static tunnel geometry gives the independently moving retained shards a
    // readable depth reference without spending JS frames during the warp.
    ctx.setColor('#D2D2CC');
    ctx.setLineWidth(2);
    for (var ring = 1; ring <= 3; ring++) {
      var rw = f.w * (0.18 + ring * 0.18);
      var rh = f.h * (0.14 + ring * 0.17);
      ctx.strokeRect(cx - rw / 2, cy - rh / 2, rw, rh);
    }
    ctx.setLineWidth(1);
    ctx.drawLine(f.x, f.y, cx, cy);
    ctx.drawLine(f.x + f.w, f.y, cx, cy);
    ctx.drawLine(f.x, f.y + f.h, cx, cy);
    ctx.drawLine(f.x + f.w, f.y + f.h, cx, cy);

    var fresh = !env.layers.present('depth:0');
    var names = ['FAR', 'MID', 'NEAR'];
    for (var i = 0; i < 12; i++) {
      var depth = Math.floor(i / 4);
      var colors = CHIP_COLORS[(depth + i) % CHIP_COLORS.length];
      var shardW = clamp(Math.round(f.w * (0.10 + depth * 0.025)), 80, 150);
      var shardH = Math.round(shardW * (depth === 2 ? 0.72 : 0.48));
      var a = layout.anchors[i];
      env.layers.card('depth:' + i, {
        cx: cx + a[0] * f.w, cy: cy + a[1] * f.h,
        w: shardW, h: shardH, radius: 10 + depth * 5,
        fill: colors[0], border: colors[1],
        label: names[depth] + ' ' + (i % 4 + 1),
        labelColor: '#111111', fontSize: Math.max(FONT.tiny, Math.round(shardH * 0.25)),
        scale: [0.62, 0.88, 1.14][depth],
        opacity: [0.42, 0.72, 1][depth],
        hit: 'depth:' + i, z: 20 + depth * 20 + i
      });
    }
    env.layers.card('depth:focus', {
      cx: cx, cy: cy, w: 28, h: 28, radius: 14,
      fill: '#111111', border: '#111111', z: 95
    });
    if (fresh) this._warpDepth(env);
  },

  _drawLayerStorm(ctx, env) {
    var f = this._frame(env);
    var statsBefore = env.layers.stats();
    var count = statsBefore.gpu ? Math.max(48, statsBefore.capacity - 16) : 48;
    var columns = count > 48 ? 128 : 8;
    var rows = Math.ceil(count / columns);
    var cellW = f.w / columns, cellH = f.h / rows;
    ctx.setColor('#D4D4CE');
    if (count === 48) {
      for (var col = 1; col < columns; col++)
        ctx.drawLine(f.x + col * cellW, f.y, f.x + col * cellW, f.y + f.h);
      for (var row = 1; row < rows; row++)
        ctx.drawLine(f.x, f.y + row * cellH, f.x + f.w, f.y + row * cellH);
    }

    var densityScale = env.state.stormBlur ? 5 : 1.5;
    var tileW = count > 48 ? Math.max(8, Math.ceil(cellW * densityScale))
                           : clamp(Math.round(f.w * 0.23), 160, 240);
    var tileH = count > 48 ? Math.max(8, Math.ceil(cellH * densityScale))
                           : clamp(Math.round(f.h * 0.095), 110, 180);
    var fresh = !env.layers.present('storm:0');
    var declared = 0;
    env.cache('presentLabStormCount', count);
    if (count > 48 && env.layers.grid) {
      declared = env.layers.grid('storm:', count, {
        x: f.x, y: f.y, columns: columns, cellW: cellW, cellH: cellH,
        w: tileW, h: tileH, radius: 3,
        fill: '#DCEBFF', border: '#163A63', label: '', labelColor: '#111111',
        scale: 1, opacity: 0.42,
        filter: env.state.stormBlur ? 'blur' : 'none',
        hitPrefix: 'storm:', z: 100
      });
    } else {
      for (var i = 0; i < count; i++) {
        var c = i % columns, r = Math.floor(i / columns);
        if (env.layers.card('storm:' + i, {
          cx: f.x + (c + 0.5) * cellW,
          cy: f.y + (r + 0.5) * cellH,
          w: tileW, h: tileH, radius: 18,
          fill: '#DCEBFF', border: '#163A63',
          label: '', labelColor: '#111111', scale: 0.42, opacity: 0.12,
          filter: 'blur', hit: 'storm:' + i, z: 100 + i
        })) declared++;
      }
    }
    ctx.setColor('#555555');
    ctx.setFont(FONT.tiny);
    ctx.fillText(count + (count > 48 ? ' INSTANCES  /  1 BATCH  /  ' +
                                      (env.state.stormBlur ? '25-TAP' : 'SMOOTH')
                                      : ' QUADS  /  25-TAP FILTER  /  ~16x FILL'),
                 f.x + GAP, f.y + GAP);
    // discard() normally makes room before a page transition render. Keep a
    // one-frame refill as a compatibility fallback for older/host layer APIs
    // and direct renders that begin with unrelated retained nodes at capacity.
    var refill = env.cache('presentLabStormRefill');
    if (declared < count) {
      if (!refill) env.timeout(16);
      env.cache('presentLabStormRefill', true);
    } else {
      if (refill) env.cache('presentLabStormRefill', null);
      if (fresh || refill) this._gustStorm(env);
      var stats = env.layers.stats();
      env.log('present_lab: storm ready movers=' + declared +
              ' layers=' + stats.count + '/' + stats.capacity +
              ' draws=' + stats.drawCalls + ' batches=' + stats.instanceBatches +
              ' instances=' + stats.instances);
    }
  },

  _shaderResources(env) {
    var gl = env.layers && env.layers.gl;
    if (!gl || !gl.createProgram || !gl.createSurface) return null;
    var r = env.cache('presentLabShaderResources');
    if (r && r.program && r.vertices && r.surface && r.texture) return r;
    var vs =
      'attribute vec2 a_position;\n' +
      'varying vec2 v_uv;\n' +
      'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';
    var fs =
      'precision highp float;\n' +
      'uniform vec2 u_resolution; uniform float u_phase; varying vec2 v_uv;\n' +
      'void main(){\n' +
      ' vec2 p=(v_uv-.5)*vec2(u_resolution.x/u_resolution.y,1.);\n' +
      ' float a=atan(p.y,p.x), r=length(p);\n' +
      ' float rings=.5+.5*cos(42.*r-5.*u_phase+7.*sin(a*3.+u_phase));\n' +
      ' float spokes=.5+.5*cos(a*12.-u_phase*2.+r*13.);\n' +
      ' vec3 cold=vec3(.03,.12,.28), hot=vec3(1.,.31,.08);\n' +
      ' vec3 c=mix(cold,hot,pow(rings*spokes,.7));\n' +
      ' c+=vec3(.1,.5,1.)*exp(-10.*abs(r-.28-.04*sin(u_phase)));\n' +
      ' gl_FragColor=vec4(c,1.);\n' +
      '}\n';
    var surface = gl.createSurface(512, 768);
    if (!surface) return null;
    r = {
      program: gl.createProgram(vs, fs),
      vertices: gl.createBuffer(new Float32Array([-1,-1, -1,1, 1,-1, 1,1])),
      surface: surface.surface, texture: surface.texture,
      resolution: 0, phase: 0
    };
    r.resolution = gl.uniform(r.program, 'u_resolution');
    r.phase = gl.uniform(r.program, 'u_phase');
    env.cache('presentLabShaderResources', r);
    return r;
  },

  _paintShader(env, pulse) {
    var r = this._shaderResources(env), batch = layerGL(env);
    if (!r || !batch) return false;
    batch.target(r.surface)
      .clear(0.015, 0.02, 0.04, 1)
      .use(r.program)
      .bind(r.vertices, 2, 0)
      .uniform(r.resolution, [512, 768])
      .uniform(r.phase, [env.state.shaderPhase || 0])
      .draw(batch.modes.TRIANGLE_STRIP, 0, 4)
      .commit();
    if (pulse && env.layers.present('shader:probe')) {
      var f = this._frame(env), p = env.layers.present('shader:probe');
      var phase = env.state.shaderPhase || 0;
      env.layers.to('shader:probe', {
        cx: f.x + f.w * (phase % 2 ? 0.77 : 0.23),
        cy: f.y + f.h * (phase % 3 ? 0.30 : 0.70),
        rotation: (p ? p.rotation : 0) + 360,
        duration: 1700, ease: 'spring'
      });
    }
    env.log('present_lab: app GL command stream phase=' + (env.state.shaderPhase || 0));
    return true;
  },

  _drawShaderPortal(ctx, env) {
    var f = this._frame(env), stats = env.layers.stats();
    if (!stats.gpu || !env.layers.gl) {
      ctx.setColor('#111111'); ctx.fillRect(f.x, f.y, f.w, f.h);
      ctx.setColor('#FFFFFF'); ctx.setFont(FONT.section);
      centerText(ctx, 'APP GLES REQUIRES GPU', f.y + f.h / 2 - FONT.section, env.w);
      return;
    }
    var r = this._shaderResources(env);
    if (!r) return;
    env.layers.card('shader:portal', {
      cx: f.x + f.w / 2, cy: f.y + f.h / 2,
      w: f.w, h: f.h, radius: 24,
      fill: '#111111', border: '#111111', label: '',
      hit: 'shader:portal', z: 100
    });
    // env.cache outlives the layer engine (a stdlib reload tears down JSC, a
    // .so swap rebuilds the engine), so these handles can name GL resources
    // the current engine never created. Binding the surface texture is the
    // cheapest liveness probe; a dead one means the whole set is dead.
    if (!env.layers.useTexture('shader:portal', r.texture)) {
      env.cache('presentLabShaderResources', null);
      r = this._shaderResources(env);
      if (!r || !env.layers.useTexture('shader:portal', r.texture)) return;
    }
    env.layers.configure('shader:portal', {
      anchorX: 0.5, anchorY: 0.5,
      clip: { x: 0, y: 0, w: f.w, h: f.h }
    });
    env.layers.card('shader:probe', {
      cx: f.x + f.w * 0.23, cy: f.y + f.h * 0.70,
      w: 108, h: 58, radius: 29,
      fill: '#FFFFFF', border: '#111111', label: 'GL',
      labelColor: '#111111', fontSize: FONT.small, z: 101
    });
    this._paintShader(env, false);
  },

  _drawReconcileDeck(ctx, env) {
    var f=this._frame(env);
    ctx.setColor('#77716A');ctx.setFont(FONT.tiny);
    var label='TAP A CARD OR MUTATE';var m=ctx.measureText(label);
    ctx.fillText(label,f.x+(f.w-m.width)/2,f.y+f.h-GAP-FONT.tiny);
  },

  destroy(env) {
    env.layers.clear();
  }
};
