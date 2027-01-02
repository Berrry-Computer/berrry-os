// Berrry OS Standard Library — auto-loaded before widgets
// (touch: reload _inline_widgets.js — url _rows=full modal chip)

// Canonical engine root on the device filesystem: the active root of
// hosts/android/jni/paths.h. Dev mode (and every host that does not say otherwise) is
// /sdcard/berry-os/vibe; Android Normal mode is the app-private copy, which the
// host publishes as __berrryVibeRoot (docs/security-modes.md). Use for absolute
// paths (env.fs uses VIBE_ROOT/data/ implicitly; this constant is for code
// that needs to reach other subdirs). VIBE_HOME is $HOME / the git checkout.
var VIBE_ROOT = typeof __berrryVibeRoot === 'string' ? __berrryVibeRoot : '/sdcard/berry-os/vibe';
var VIBE_HOME = typeof __berrryHome === 'string' ? __berrryHome : '/sdcard/berry-os';
// The code tree this stdlib was loaded from (apps/, lib/, providers/ ...).
var VIBE_CODE = typeof __berrryCodeRoot === 'string' ? __berrryCodeRoot : VIBE_HOME + '/os';
var VIBE_DATA = VIBE_ROOT + '/data';

// ── Event bus ──
// Global pub/sub shared by services and widgets. Survives within a JS
// context but is wiped on hot reload (entire context is reinit). Services
// re-subscribe in their init(env). C-side calls __bus.dispatch directly.
var __bus = {
  handlers: {},
  on: function(evt, fn) {
    if (!this.handlers[evt]) this.handlers[evt] = [];
    this.handlers[evt].push(fn);
  },
  off: function(evt, fn) {
    if (fn === undefined) { delete this.handlers[evt]; return; }
    var arr = this.handlers[evt];
    if (!arr) return;
    var i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  },
  emit: function(evt, data) { this.dispatch(evt, data); },
  dispatch: function(evt, data) {
    var arr = this.handlers[evt];
    if (!arr) return 0;
    for (var i = 0; i < arr.length; i++) {
      try { arr[i](data); } catch (e) {
        if (typeof console !== 'undefined' && console.log) console.log('bus ' + evt + ': ' + e);
      }
    }
    return arr.length;
  }
};

var PAD = 20;
var GAP = 8;
var RULE = 3;
// The round-4 type scale (docs/design-system.md). Inter is the UI face;
// ctx.setFont(size, 'bold') is its bold weight, 'mono' the terminal face.
//   title 22 bold . body 18 . caption/small 16 . label 16 bold caps (sectionLabel)
//   key 28 (keypad digits) . result/hero 42 . jumbo 64 (hero numbers)
// `section` (20) and `tiny` (13) are legacy: new code should not reach for them.
var FONT = { title: 22, section: 20, body: 18, small: 16, caption: 16, label: 16, tiny: 13, back: 18,
             heading: 28, key: 28, hero: 42, result: 42, jumbo: 64 };

// The UI colors, named like FONT so a theme is one place: bg is the screen
// (ctx.clear) and the text on a filled control, ink is text, rules, icons and
// fills. Pure black on white, as the e-ink rules want; on an LCD the engine's
// paper palette draws them as warm paper and ink. Colors that mean something
// on their own (a game board, a photo, a Windows desktop) stay literal.
var THEME = { bg: '#FFFFFF', ink: '#000000', gen: 0 };

// Switch the UI colors for every screen: THEME changes in place, so code
// that read THEME.bg/ink draws the new colors on its next render; gen joins
// every env.layer version, so cached pages redraw too; the kernel tells the
// host the new status-bar icon color. Return true from onInput to repaint.
// Only the plumbing: no second theme ships, and a JS reload resets THEME.
// true when a color changed.
function setTheme(env, colors) {
  var changed = false;
  for (var k in colors) {
    if (k === 'gen' || !Object.prototype.hasOwnProperty.call(colors, k)) continue;
    if (THEME[k] !== colors[k]) { THEME[k] = colors[k]; changed = true; }
  }
  if (changed) THEME.gen++;
  return changed;
}

// Binary retained-layer writer. PATCH is one C-owned ArrayBuffer viewed as
// u32 for ids/easing and f32 for targets/durations. A batch costs one native
// commit regardless of how many fields it changes.
function layerBatch(env) {
  if (!env || !env.layers || !env.layers.buffer) return null;
  var shared = env.layers.buffer();
  var words = shared.patches;
  var floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  var head = shared.control[0] >>> 0;
  var easeIds = { linear: 0, ease: 1, easeInOut: 1, spring: 2 };
  return {
    fields: shared.fields,
    present: shared.present,
    // A hot loop over thousands of layers should not pay a function call and a
    // string lookup per field. capacity + a numeric field id let it read
    // PRESENT directly: present[field * capacity + slot].
    capacity: shared.capacity,
    ease: easeIds,
    slot: function(key) { return env.layers.slot(key); },
    set: function(slot, field, to, duration, ease) {
      if (typeof slot === 'string') slot = env.layers.slot(slot);
      if (typeof field === 'string') field = shared.fields[field];
      if (slot < 0 || field == null) return this;
      var entry = head & (shared.patchCapacity - 1);
      var base = entry * 4;
      words[base] = ((field & 255) << 16) | (slot & 65535);
      floats[base + 1] = +to;
      floats[base + 2] = duration == null ? 0 : +duration;
      words[base + 3] = typeof ease === 'number' ? ease : (easeIds[ease] || 0);
      head = (head + 1) >>> 0;
      return this;
    },
    get: function(slot, field) {
      if (typeof slot === 'string') slot = env.layers.slot(slot);
      if (typeof field === 'string') field = shared.fields[field];
      return slot < 0 || field == null ? undefined
        : shared.present[field * shared.capacity + slot];
    },
    commit: function() {
      shared.control[0] = head;
      return env.layers.commit(head);
    }
  };
}

// App-authored GLES encoder. Resources are retained native handles; commands
// and uniform values land in C-owned rings and are replayed only on the render
// worker. One commit is the sole JS->C crossing for an arbitrary draw batch.
function layerGL(env) {
  var gl=env&&env.layers&&env.layers.gl;
  if(!gl||!gl.buffer)return null;
  var shared=gl.buffer(), words=shared.commands, values=shared.uniforms;
  var head=shared.control[0]>>>0, uhead=shared.control[3]>>>0;
  var surface=0, program=0;
  function command(op,a,b) {
    var base=(head&(shared.commandCapacity-1))*4;
    words[base]=op; words[base+1]=surface; words[base+2]=a>>>0; words[base+3]=b>>>0;
    head=(head+1)>>>0;
  }
  function put(list) {
    var n=list.length, cap=shared.uniformCapacity;
    if((uhead%cap)+n>cap)uhead+=cap-(uhead%cap);
    var off=uhead%cap;
    for(var i=0;i<n;i++)values[off+i]=+list[i];
    uhead=(uhead+n)>>>0; return off;
  }
  return {
    target:function(id){surface=id|0;return this;},
    clear:function(r,g,b,a){command(shared.ops.CLEAR,put([r,g,b,a==null?1:a]),0);return this;},
    use:function(id){program=id|0;command(shared.ops.USE_PROGRAM,program,0);return this;},
    bind:function(id,size,stride){command(shared.ops.BIND_BUFFER,id,((stride||0)<<16)|(size||2));return this;},
    uniform:function(id,list){list=(Array.isArray(list)||ArrayBuffer.isView(list))?list:[list];var o=shared.ops,n=list.length;
      if(n>=16&&o.UNIFORM_MAT4){command(o.UNIFORM_MAT4,id,put(Array.prototype.slice.call(list,0,16)));return this;}
      var op=n>=4?o.UNIFORM4:n===3&&o.UNIFORM3?o.UNIFORM3:n>=2?o.UNIFORM2:o.UNIFORM1;
      command(op,id,put(Array.prototype.slice.call(list,0,op===o.UNIFORM4?4:op===o.UNIFORM3?3:op===o.UNIFORM2?2:1)));return this;},
    draw:function(mode,first,count){command(shared.ops.DRAW,((mode||0)<<24)|((first||0)&0xffffff),count||0);return this;},
    // 3D (engines with shared.ops.ENABLE; docs/gpu-layer-engine.md "App GL: 3D").
    // A column-major 4x4 (Float32Array or array of 16).
    mat4:function(id,m){command(shared.ops.UNIFORM_MAT4,id,put(Array.prototype.slice.call(m,0,16)));return this;},
    // A named attribute (gl.attrib(program, name)) from a vertex buffer:
    // size floats per vertex, stride and offset in floats (0 stride = packed).
    attrib:function(aid,buf,size,stride,offset){command(shared.ops.ATTRIB,(buf&0xffff)|((aid&0xffff)<<16),((size||2)&255)|(((stride||0)&255)<<8)|(((offset||0)&0xffff)<<16));return this;},
    index:function(id){command(shared.ops.BIND_INDEX,id,0);return this;},
    drawElements:function(mode,first,count){command(shared.ops.DRAW_ELEMENTS,((mode||0)<<24)|((first||0)&0xffffff),count||0);return this;},
    enable:function(cap,arg){command(shared.ops.ENABLE,cap,arg||0);return this;},
    disable:function(cap){command(shared.ops.DISABLE,cap,0);return this;},
    // depth(true) test+write, depth(true, true) test only, depth(false) off.
    depth:function(on,readOnly){return on===false?this.disable(shared.caps.DEPTH_TEST):this.enable(shared.caps.DEPTH_TEST,readOnly?1:0);},
    cull:function(on,front){return on===false?this.disable(shared.caps.CULL_FACE):this.enable(shared.caps.CULL_FACE,front?1:0);},
    // blend('alpha'|'additive'|'premultiplied') or blend(false).
    blend:function(mode){if(mode===false)return this.disable(shared.caps.BLEND);var b=shared.blends;return this.enable(shared.caps.BLEND,mode==='additive'?b.ADDITIVE:mode==='premultiplied'?b.PREMULTIPLIED:b.ALPHA);},
    // Sample texture id (env.layers.paint/texture) on `unit` through sampler
    // uniform `uid`. opts {nearest, repeat}. v=0 is the painted image's top row.
    texture:function(unit,tex,uid,opts){var f=(opts&&opts.nearest?1:0)|(opts&&opts.repeat?2:0);command(shared.ops.TEXTURE,tex,(uid&0xffff)|((unit&255)<<16)|(f<<24));return this;},
    has3d:!!(shared.ops&&shared.ops.ENABLE),
    // Point a uniform at the engine's time slot instead of a value of your
    // own: the worker refills it every frame, so the same committed batch
    // draws a different picture each vsync with no JS involved.
    uniformTime:function(id){command(shared.ops.UNIFORM1,id,shared.timeSlot>>>0);return this;},
    // Keep re-running this batch every frame (engine time advances), or stop.
    repeat:function(on){return env.layers.gl.repeat!==undefined?env.layers.gl.repeat(on!==false):false;},
    modes:shared.modes,
    commit:function(){shared.control[0]=head;shared.control[3]=uhead;return gl.commit(head);}
  };
}

// Retained declarative primitives. Components are ordinary functions returning
// these nodes; layout() may return the root and the runtime reconciles it.
function _uiNode(type, opts, children) {
  opts = opts || {};
  var node = { type: type, opts: opts, children: children || [] };
  node.key = function(v) { this.opts.key = String(v); return this; };
  node.pad = function(v) { this.opts.pad = v; return this; };
  node.gap = function(v) { this.opts.gap = v; return this; };
  node.on = function(v) { this.opts.on = v || {}; return this; };
  node.deps = function(v) { this.opts.deps = v; return this; };
  node.transition = function(v) { this.opts.transition = v; return this; };
  node.enter = function(v) { this.opts.enter = v || {}; return this; };
  node.exit = function(v) { this.opts.exit = v || {}; return this; };
  return node;
}

// Function-backed actions cannot live in env.cache (it is deliberately JSON
// only), so keep them in the JS context. Scope by widget instance: component
// paths are local, and two live widgets are allowed to use the same keys.
var _uiActions = {};
// ui.widget nodes of this frame's tree, per owner; _uiRenderWidgets takes them
// once, so a frame whose layout() returned nothing renders no stale children.
var _uiWidgetFrame = {};
var _uiBackLayer = {};   // owner -> its last layout() tree has a Back hit (back fallback)
var _uiBackFrame = {};   // owner -> its last render registered a Back zone (false = none)

function _uiOwner(env) {
  return String(env && env.spec || '') + '#' + String(env && env.instanceId || '');
}

var ui = {
  vstack: function(opts, kids) { return _uiNode('vstack', opts, kids); },
  hstack: function(opts, kids) { return _uiNode('hstack', opts, kids); },
  zstack: function(opts, kids) { return _uiNode('zstack', opts, kids); },
  box: function(opts, kids) { return _uiNode('zstack', opts, kids); },
  spacer: function(n) { return _uiNode('spacer', { size: n }); },
  list: function(arr, fn) { var out=[]; for(var i=0;i<(arr||[]).length;i++) out.push(fn(arr[i],i)); return out; },
  text: function(value, style) { style=style||{}; style.text=String(value); return _uiNode('text', style); },
  checkbox: function(on, style) { style=style||{}; style.checked=!!on; return _uiNode('checkbox', style); },
  rule: function(style) { return _uiNode('rule', style||{}); },
  icon: function(name, style) { style=style||{}; style.name=name; return _uiNode('icon', style); },
  image: function(handle, style) { style=style||{}; style.image=handle; return _uiNode('image', style); },
  canvas: function(style) { return _uiNode('canvas', style||{}); },
  // An invisible layer: a pivot / clip / parent for other nodes (anchorX/Y,
  // clip, matrix), drawn as nothing. Its children are laid out inside it.
  group: function(opts, kids) { return _uiNode('group', opts, kids); },
  // A child widget in the tree: env.render(spec, {rect, params, embedded}) at
  // its laid-out rect, after the parent's render, so it keeps its own
  // instance, state, hit zones and focus. Drawn on the base, under the cards.
  widget: function(spec, opts) { opts=opts||{}; opts.spec=String(spec); return _uiNode('widget', opts); },
  // Move a node's layer yourself (a drag) by its own key: the tree key is a
  // path ('root/sol/card:SJ'), this finds it from the last reconcile.
  layerKey: function(env, key) {
    var map=_uiShortKeys[_uiOwner(env)];
    if(map&&map[key]) return map[key];
    var prev=env.cache('_ui.prev')||{};
    return prev[key]?key:null;
  },
  // Hand a node back to the tree after the widget moved it itself (a drag on
  // fields that are not driven): the next reconcile re-sends its target.
  release: function(env, key) {
    var full=ui.layerKey(env,key), prev=env.cache('_ui.prev');
    if(!full||!prev||!prev[full]) return false;
    prev[full].target=null; env.cache('_ui.prev',prev); return true;
  },
  to: function(env, key, target) {
    var full=ui.layerKey(env,key);
    return full&&env.layers&&env.layers.to?env.layers.to(full,target):false;
  },
  dispatch: function(env) {
    var input=env&&env.input||{}, hit=input.hit||input.held||'';
    var actions=_uiActions[_uiOwner(env)]||{}, action=actions[hit];
    // A long press runs the node's hold action (a context menu) if it has one,
    // and never its tap.
    if(action&&input.held) return typeof action.hold==='function'?action.hold(env,input):false;
    if(action&&typeof action.tap==='function'&&input.touch&&input.touch.type==='tap')
      return action.tap(env,input);
    if(action&&typeof action.swipe==='function'&&input.swipe&&input.swipe.active)
      return action.swipe(env,input.swipe);
    return false;
  },
  SLIDE_IN: { duration: 260, ease: 'ease', enterScale: 0.96 },
  FADE: { duration: 180, ease: 'ease', enterScale: 1 },
  SPRING: { duration: 420, ease: 'spring', enterScale: 0.94 },
  POP: { duration: 260, ease: 'spring', enterScale: 0.82 }
};

function _uiChildren(node) {
  var src = node && node.children || [], out=[];
  for (var i=0;i<src.length;i++) {
    if (Array.isArray(src[i])) for(var j=0;j<src[i].length;j++) out.push(src[i][j]);
    else if (src[i] != null) out.push(src[i]);
  }
  return out;
}

function _layoutUiNode(node, rect, path, flat) {
  if (!node) return;
  var o=node.opts||{}, key=o.key != null ? String(o.key) : String(flat._ordinal++);
  var full=path+'/'+key, x=o.x!=null?o.x:rect.x, y=o.y!=null?o.y:rect.y;
  var w=o.w!=null?o.w:rect.w, h=o.h!=null?o.h:rect.h;
  var kids=_uiChildren(node), pad=o.pad||0, gap=o.gap||0;
  // Record this node before its children: object order is the reconcile
  // order, and a child naming its ancestor as `parent` needs that layer to
  // exist when it is configured (else it stays top-level for a frame).
  var container=node.type==='vstack'||node.type==='hstack'||node.type==='zstack'||node.type==='spacer';
  if (node.type==='widget') {
    (flat._widgets=flat._widgets||[]).push({ key:full, x:x, y:y, w:Math.max(1,w), h:Math.max(1,h), opts:o });
    return;
  }
  if (node.type==='pager') {
    // The current page is laid out in the pager's rect; the pager itself is
    // no layer. Its other children (the indicator) sit at their own rects.
    var band={x:x,y:y,w:Math.max(1,w),h:Math.max(1,h)};
    (flat._pagers=flat._pagers||[]).push({ key:full, rect:band, opts:o });
    _uiLayoutPage(o, o.page, band, full, flat);
    for(var pk=0;pk<kids.length;pk++) _layoutUiNode(kids[pk],band,full,flat);
    return;
  }
  if (!container || o.fill || o.border || o.hit)
    flat[full]={ key:full, type:node.type, x:x, y:y, w:Math.max(1,w), h:Math.max(1,h), opts:o };
  if (node.type==='vstack' || node.type==='hstack') {
    var vertical=node.type==='vstack', room=(vertical?h:w)-pad*2-gap*Math.max(0,kids.length-1);
    var fixed=0, flexible=0;
    for(var i=0;i<kids.length;i++) {
      var ko=kids[i].opts||{}, size=vertical?ko.h:ko.w;
      if(size!=null) fixed+=size; else flexible++;
    }
    var share=flexible?Math.max(0,(room-fixed)/flexible):0, cursor=(vertical?y:x)+pad;
    for(var k=0;k<kids.length;k++) {
      var child=kids[k], co=child.opts||{}, amount=vertical?co.h:co.w;
      if(amount==null) amount=child.type==='spacer'?(co.size||share):share;
      var cr=vertical ? {x:x+pad,y:cursor,w:w-pad*2,h:amount}
                      : {x:cursor,y:y+pad,w:amount,h:h-pad*2};
      _layoutUiNode(child,cr,full,flat); cursor+=amount+gap;
    }
  } else {
    for(var z=0;z<kids.length;z++) _layoutUiNode(kids[z],{x:x+pad,y:y+pad,w:w-pad*2,h:h-pad*2},full,flat);
  }
}

// The transform a node declares: where it settles. Defaults are the old
// fixed targets (centre of its rect, opaque, unscaled).
function _uiTarget(item) {
  var o=item.opts||{}, t={cx:item.x+item.w/2, cy:item.y+item.h/2,
    opacity:o.opacity==null?1:o.opacity, scale:o.scale==null?1:o.scale};
  if(o.rotation!=null) t.rotation=o.rotation;
  return t;
}

// opts.driven: fields the widget moves itself with env.layers.to (a drag, a
// fade, a pan). The reconciler seeds them once, on create, and then declares
// the same seed every pass, so a re-declare never re-seeds them and to() is
// never asked to move them back. 'all' = every transform field.
var _UI_FIELDS=['cx','cy','opacity','scale','rotation'];
function _uiDriven(o) {
  var d=o&&o.driven; if(!d) return null;
  if(d==='all'||d===true) return _UI_FIELDS;
  return Array.isArray(d)?d:[String(d)];
}

function _uiCardSpec(item, opacity, scale, dx, dy) {
  var o=item.opts||{}, type=item.type, label='';
  if(type==='text') label=o.text;
  else if(type==='checkbox') label=o.checked?'✓':'';
  else if(type==='image') label=o.label||'';
  var icon=type==='icon' ? o.name : null;
  return {
    cx:item.x+item.w/2+(dx||0), cy:item.y+item.h/2+(dy||0), w:item.w, h:item.h,
    radius:o.radius||0,
    // a group (and a canvas, which brings its own texture) has no fill of its
    // own; a zone (a hit a canvas registered while painting) draws nothing
    fill:o.fill||(type==='rule'?'#111111':type==='group'||type==='zone'?'#00000000':THEME.bg),
    border:o.border||o.fill||(type==='rule'?'#111111':type==='group'||type==='zone'?'#00000000':THEME.bg),
    label:label, labelColor:o.color||'#111111', fontSize:o.fontSize||FONT.body,
    icon:icon, opacity:opacity, scale:scale, z:o.z||0,
    hit:o.hit||(o.on&&typeof o.on.tap==='string'&&o.on.tap)||''
  };
}

// A card spec carrying a declared transform (cx/cy/opacity/scale/rotation)
// plus the props the engine takes that a node may set itself.
function _uiCardDecl(item, decl) {
  var spec=_uiCardSpec(item, decl.opacity, decl.scale), o=item.opts||{};
  spec.cx=decl.cx; spec.cy=decl.cy;
  if(decl.rotation!=null) spec.rotation=decl.rotation;
  if(o.metric) spec.metric=o.metric;
  if(o.filter) spec.filter=o.filter;
  return spec;
}

function _uiSame(a, b) {
  if(!a||!b) return false;
  for(var i=0;i<_UI_FIELDS.length;i++) if(a[_UI_FIELDS[i]]!==b[_UI_FIELDS[i]]) return false;
  return true;
}

// The reconciler's diff state ('_ui.prev', '_ui.exits', '_ui.textures') lives
// in env.cache, which is per spec: two instances of one widget on the nav stack
// (gallery grid + viewer) would read each other's keys as "gone" and queue
// exits for them. Swap the instance's own copy in before it reconciles; the
// keys keep their names, so a widget reading them from its own layout() sees
// its own. uiDropScope(env) forgets an instance (call it from destroy).
var _UI_SCOPED = ['_ui.prev', '_ui.exits', '_ui.textures'];
// short key -> tree path per owner, rebuilt each reconcile (ui.to on a drag)
var _uiShortKeys = {};
// env.cache outlives this JS context (a reload makes a new layer engine), so
// texture ids remembered by an older context name nothing: drop them.
var _uiEpoch = String(Date.now()) + ':' + String(Math.random());
function _uiTexturesNow(env) {
  var t=env.cache('_ui.textures')||{};
  if(t['#epoch']!==_uiEpoch) t={'#epoch':_uiEpoch};
  return t;
}
// Textures the current tree does not use stay cached (a page comes back, a
// prewarmed neighbour arrives) up to this many bytes; past it the least
// recently used are freed (also past this many textures). Engines without
// freeTexture keep everything.
var UI_TEXTURE_SPARE_BYTES = 32 * 1024 * 1024, UI_TEXTURE_SPARE_COUNT = 1024;
function _uiTextureBytes(item) { return Math.max(1, Math.round(item.w)) * Math.max(1, Math.round(item.h)) * 4; }
function _uiFreeTextures(env, textures, keep) {
  if (!env.layers || typeof env.layers.freeTexture !== 'function') return;
  var spare = [], k;
  for (k in textures) { var t = textures[k]; if (k !== '#epoch' && t && t.id && !keep(t)) spare.push(k); }
  spare.sort(function(a, b) { return (textures[b].frame || 0) - (textures[a].frame || 0); });
  var bytes = 0;
  for (var i = 0; i < spare.length; i++) {
    var e = textures[spare[i]];
    bytes += e.bytes || 0;
    if (bytes <= UI_TEXTURE_SPARE_BYTES && i < UI_TEXTURE_SPARE_COUNT) continue;
    env.layers.freeTexture(e.id);
    delete textures[spare[i]];
  }
}
function uiScope(env) {
  if (!env || !env.cache) return;
  var who = _uiOwner(env), cur = env.cache('_ui.owner');
  if (cur === who) return;
  var bank = env.cache('_ui.bank') || {}, i;
  if (cur) {
    var saved = {};
    for (i = 0; i < _UI_SCOPED.length; i++) saved[_UI_SCOPED[i]] = env.cache(_UI_SCOPED[i]) || null;
    bank[cur] = saved;
  }
  var mine = bank[who] || {};
  for (i = 0; i < _UI_SCOPED.length; i++) env.cache(_UI_SCOPED[i], mine[_UI_SCOPED[i]] || null);
  delete bank[who];
  env.cache('_ui.bank', bank);
  env.cache('_ui.owner', who);
}
function uiDropScope(env) {
  if (!env || !env.cache) return;
  var who = _uiOwner(env), bank = env.cache('_ui.bank') || {}, mine = null;
  if (bank[who]) { mine = bank[who]['_ui.textures']; delete bank[who]; env.cache('_ui.bank', bank); }
  if (env.cache('_ui.owner') === who) mine = env.cache('_ui.textures');
  // the instance is gone: so are its textures (cards still showing one keep
  // it until they are rebound)
  if (mine && mine['#epoch'] === _uiEpoch && env.layers && typeof env.layers.freeTexture === 'function')
    for (var k in mine) if (k !== '#epoch' && mine[k] && mine[k].id) env.layers.freeTexture(mine[k].id);
  if (env.cache('_ui.owner') === who) {
    for (var i = 0; i < _UI_SCOPED.length; i++) env.cache(_UI_SCOPED[i], null);
    env.cache('_ui.owner', null);
  }
}

function _uiHasBackHit(flat) {
  for(var k in flat){
    var o=flat[k]&&flat[k].opts, h=o&&(o.hit||(o.on&&typeof o.on.tap==='string'&&o.on.tap));
    if(h==='back_btn'||h==='_nav_back') return true;
  }
  return false;
}

function _reconcileLayerTree(root, env) {
  if (!root || !env || !env.layers) return root;
  uiScope(env);
  var actionOwner=_uiOwner(env), actionBucket={};
  var flat={_ordinal:0};
  // env.layerParent: the host hung this tree under one of its layers
  // (env.render {retained, parent}). The engine already converts this
  // widget's coordinates into that layer's space; root cards only need it
  // as their parent to ride its matrix and clip.
  var lp=_uiLayerParent(env);
  _layoutUiNode(root,{x:0,y:0,w:env.w,h:env.h},'root',flat);
  delete flat._ordinal;
  _uiWidgetFrame[actionOwner]=flat._widgets||[];
  _uiWidgetFrame[actionOwner].flat=flat;
  delete flat._widgets;
  var pagers=flat._pagers||null;
  delete flat._pagers;
  _uiPublishPagers(env, pagers);
  var prev=env.cache('_ui.prev')||{}, exits=env.cache('_ui.exits')||{};
  // Textures outlive the tree that painted them: a page's canvases come back
  // when the page does, and uiPrewarm fills this ahead of time.
  var textures=_uiTexturesNow(env), nextTextures=Object.assign({},textures), shortKeys={};
  var now=Date.now(), nextExits={};
  // A page swipe is its own entrance: C slides the whole body in from the edge.
  // If every card ALSO plays its enter animation on top of that, the arriving
  // page reads as a shrunken, faded draft that pops to full size once the slide
  // lands. While C owns a transition, new layers are seeded at their settled
  // state and the departing page's cards are retired at once instead of fading
  // across the incoming one.
  var arriving=!!(env.layers.settling&&env.layers.settling());
  for(var dying in exits) if(exits[dying].until>now&&!flat[dying]) {
    var ex=exits[dying]; env.layers.card(dying,_uiCardSpec(ex.item,1,1));
    env.layers.to(dying,{opacity:0,scale:ex.scale,
                         duration:arriving?0:Math.max(0,ex.until-now),ease:ex.ease});
    if(!arriving) nextExits[dying]=ex;
  }
  // Zone cards a canvas captured while painting are appended to keys (and to
  // flat) as they are found, so this one loop declares them too.
  var keys=Object.keys(flat);
  // Once every card and zone is known: no Back hit anywhere in the tree (and
  // a nav-top app screen) appends the fallback Back key, which the loop then
  // declares like any other canvas (_backFallbackNode).
  var backDone=false;
  for(var ki=0;ki<keys.length||!backDone;ki++) {
    if(ki>=keys.length) {
      backDone=true;
      // A render that registers Back itself (a tree header drawn without
      // zones) is only known after the frame: wait for one that had none.
      if(_uiHasBackHit(flat)||_uiBackFrame[actionOwner]!==false||!_backFallbackWanted(env)) break;
      _layoutUiNode(_backFallbackNode(env),{x:0,y:0,w:env.w,h:env.h},'backfb',flat);
      keys.push('backfb/key');
    }
    var key=keys[ki];
    var item=flat[key], old=prev[key], tr=item.opts.transition||ui.SPRING;
    var enter=item.opts.enter||{}, contentItem=item;
    var depsNow=item.opts.deps==null?null:JSON.stringify(item.opts.deps);
    var depsOld=old&&old.opts&&old.opts.deps!=null?JSON.stringify(old.opts.deps):null;
    // Unchanged deps keep the old CONTENT (text, label, draw); placement and
    // behaviour (z, hit, fill, parent...) always come from the new node.
    if(old&&depsNow!=null&&depsNow===depsOld&&(old.opts&&old.opts.texture)===item.opts.texture) {
      var kept=Object.assign({},item.opts), co=old.opts||{};
      ['text','checked','label','name','image','draw','color','fontSize'].forEach(function(f){ if(f in co) kept[f]=co[f]; });
      contentItem={type:old.type,x:item.x,y:item.y,w:item.w,h:item.h,opts:kept};
    }
    var action=item.opts.on;
    if(action&&(typeof action.tap==='function'||typeof action.swipe==='function')){
      var actionHit='_ui:'+key;actionBucket[actionHit]=action;
      contentItem={type:contentItem.type,x:contentItem.x,y:contentItem.y,w:contentItem.w,h:contentItem.h,
                   opts:Object.assign({},contentItem.opts,{hit:actionHit})};
    }
    // target: where the node settles. decl: the transform card() was given
    // when the layer was made. card() re-seeds a live layer whenever that
    // changes, so a live node keeps its first decl and every later change of
    // target goes through to(). Fields in opts.driven are never sent to to():
    // the widget moves them itself.
    var target=_uiTarget(item), driven=_uiDriven(item.opts);
    // A layer the engine dropped (a page discard, a reload) is made again
    // where it settles, without an enter.
    var live=old&&old.decl&&(!env.layers.present||env.layers.present(key));
    if(old&&!live) old=null;
    var decl=old?old.decl:target;
    item.target=target; item.decl=decl; item.driven=driven||null;
    var tail=key.slice(key.lastIndexOf('/')+1);
    shortKeys[key]=key; if(!shortKeys[tail]) shortKeys[tail]=key;
    if(old) {
      env.layers.card(key,_uiCardDecl(contentItem,decl));
      // Only a changed target is animated: re-sending an unchanged one every
      // pass restarted transitions and pulled back motion the widget started.
      // A field that stops being driven is handed back: its target is re-sent.
      var released=(old.driven||[]).filter(function(f){return !driven||driven.indexOf(f)<0;});
      if(!_uiSame(old.target,target)||released.length) {
        var move={duration:tr.duration==null?0:tr.duration,ease:tr.ease||'ease'}, any=false;
        for(var m=0;m<_UI_FIELDS.length;m++) {
          var fld=_UI_FIELDS[m];
          if(target[fld]==null||(driven&&driven.indexOf(fld)>=0)) continue;
          if(old.target&&old.target[fld]===target[fld]&&released.indexOf(fld)<0&&_uiSame(old.target,target)) continue;
          move[fld]=target[fld]; any=true;
        }
        if(any) env.layers.to(key,move);
      }
    } else if(arriving||driven===_UI_FIELDS||(prev[key]&&!live)) {
      // A card retired by an earlier pass (the page a cancelled swipe comes
      // back to) is still alive at opacity 0, and card() never re-seeds what
      // to() has moved: put it where it settles.
      var retired=arriving&&!prev[key]&&env.layers.present&&env.layers.present(key);
      env.layers.card(key,_uiCardDecl(contentItem,decl));
      if(retired) {
        var back={duration:0};
        for(var bf=0;bf<_UI_FIELDS.length;bf++) {
          var fb=_UI_FIELDS[bf];
          if(target[fb]!=null&&!(driven&&driven.indexOf(fb)>=0)) back[fb]=target[fb];
        }
        env.layers.to(key,back);
      }
    } else {
      var seed={cx:decl.cx+(enter.x||0),cy:decl.cy+(enter.y||0),
        opacity:enter.opacity==null?0:enter.opacity,
        scale:enter.scale==null?(tr.enterScale==null?0.96:tr.enterScale):enter.scale,
        rotation:enter.rotation==null?decl.rotation:enter.rotation};
      // a driven field starts where it is declared; the enter only animates the rest
      if(driven) for(var dv=0;dv<driven.length;dv++) seed[driven[dv]]=decl[driven[dv]];
      item.decl=seed;
      env.layers.card(key,_uiCardDecl(contentItem,seed));
      var to={duration:enter.duration!=null?enter.duration:tr.duration!=null?tr.duration:180,ease:enter.ease||tr.ease||'ease'};
      for(var q=0;q<_UI_FIELDS.length;q++) {
        var fq=_UI_FIELDS[q];
        if(target[fq]==null||(driven&&driven.indexOf(fq)>=0)) continue;
        to[fq]=target[fq];
      }
      env.layers.to(key,to);
    }
    if(env.layers.configure && (item.opts.matrix || item.opts.clip ||
       item.opts.anchorX!=null || item.opts.anchorY!=null || item.opts.parent || lp)) {
      var own=!item.opts.parent&&lp;
      env.layers.configure(key,{parent:own?lp.key:item.opts.parent||'',
        parentOwner:own?lp.owner:undefined,matrix:item.opts.matrix,
        clip:item.opts.clip,anchorX:item.opts.anchorX==null?0.5:item.opts.anchorX,
        anchorY:item.opts.anchorY==null?0.5:item.opts.anchorY});
    }
    if(item.type==='image' && item.opts.image && env.layers.useTexture &&
       !env.layers.useTexture(key,item.opts.image))
      env.log('[ui] image node '+key+': texture '+item.opts.image+' is gone');
    // A zone is drawn like a group: the engine's colour parser drops alpha, so
    // a '#00000000' fill would be opaque black; a blank texture is clear.
    var blank=item.type==='group'||item.type==='zone';
    var draw=blank?function(){}:item.opts.draw;
    if((item.type==='canvas'||blank)&&typeof draw==='function'&&env.layers.paint){
      // opts.texture names a texture several nodes share (tiles of one
      // pattern); a group is a transparent texture shared per size.
      var texKey=blank?'#group:'+Math.round(item.w)+'x'+Math.round(item.h)
                :item.opts.texture?'#'+item.opts.texture+'|'+(depsNow==null?'':depsNow):key;
      var shared=texKey!==key&&nextTextures[texKey]&&nextTextures[texKey].frame===now;
      var prior=nextTextures[texKey], signature=_uiTexSig(env,item,depsNow,prior), textureId=prior&&prior.id;
      var zones=prior&&prior.zones||null;
      // env.cache outlives the layer engine (JS context reload on a stdlib edit,
      // .so swap), so a remembered handle can name a texture the engine no
      // longer has. Binding is what reports that, and a stale id cannot be
      // updated in place: drop it so paint() allocates a fresh texture,
      // otherwise the card keeps an empty one and the deps gate never reopens.
      if(textureId&&!env.layers.useTexture(key,textureId)) textureId=0;
      if(!shared&&(!prior||prior.deps!==signature||!textureId)) {
        var painted=_uiPaintCanvas(env,item,draw,textureId||0);
        textureId=painted.id; zones=painted.zones;
      }
      if(textureId){
        env.layers.useTexture(key,textureId);
        nextTextures[texKey]={id:textureId,deps:signature,frame:now,bytes:_uiTextureBytes(item)};
        if(zones) nextTextures[texKey].zones=zones;
      }
      // opts.zones: the hit zones the draw registered become layer hits of
      // their own, above the canvas, in registration order (last wins, as
      // it would among plain zones).
      if(item.opts.zones&&zones) for(var zi=0;zi<zones.length;zi++) {
        var zk=key+'/~'+zi, zr=zones[zi];
        flat[zk]={key:zk,type:'zone',x:item.x+zr[0],y:item.y+zr[1],w:Math.max(1,zr[2]),h:Math.max(1,zr[3]),
          opts:{hit:zr[4],z:(item.opts.z||0)+1+zi,parent:item.opts.parent,transition:_UI_CUT,
                enter:{opacity:1,scale:1},exit:{duration:0}}};
        keys.push(zk);
      }
    }
  }
  // __berrryBackFallback reads this: a retained header's Back is a layer hit,
  // not a zone of the frame.
  _uiBackLayer[actionOwner]=_uiHasBackHit(flat);
  // A pager paints the pages either side of the current one while nothing
  // moves, so the page a swipe lands on binds textures instead of painting.
  if(pagers&&layersAnimate(env)&&env.layers.paint) {
    if(arriving) { if(env.layers.whenIdle) env.layers.whenIdle(); }
    else for(var pi=0;pi<pagers.length;pi++) _uiPrewarmPager(env,pagers[pi],nextTextures);
  }
  var soonest=0;
  for(var oldKey in prev) if(!flat[oldKey]) {
    // already gone (a discarded page): don't bring it back to fade it out
    if(env.layers.present&&!env.layers.present(oldKey)) continue;
    var oldItem=prev[oldKey], otr=oldItem.opts&&oldItem.opts.transition||ui.FADE;
    var ox=oldItem.opts&&oldItem.opts.exit||{},dur=ox.duration!=null?ox.duration:otr.duration!=null?otr.duration:180, until=now+dur;
    // an instant exit: leave it undeclared, the engine drops it this frame
    if(dur<=0&&!arriving) continue;
    if(ox.z!=null) oldItem={type:oldItem.type,x:oldItem.x,y:oldItem.y,w:oldItem.w,h:oldItem.h,
                            opts:Object.assign({},oldItem.opts,{z:ox.z})};
    env.layers.card(oldKey,_uiCardSpec(oldItem,1,1));
    env.layers.to(oldKey,{cx:oldItem.x+oldItem.w/2+(ox.x||0),cy:oldItem.y+oldItem.h/2+(ox.y||0),
                          opacity:ox.opacity==null?0:ox.opacity,
                          scale:ox.scale==null?(otr.exitScale==null?0.96:otr.exitScale):ox.scale,
                          duration:arriving?0:dur,ease:ox.ease||otr.ease||'ease'});
    if(arriving) continue;
    nextExits[oldKey]={item:oldItem,until:until,scale:otr.exitScale==null?0.96:otr.exitScale,ease:otr.ease||'ease'};
    if(!soonest||until<soonest) soonest=until;
  }
  _uiActions[actionOwner]=actionBucket; _uiShortKeys[actionOwner]=shortKeys;
  _uiFreeTextures(env,nextTextures,function(t){return t.frame===now;});
  env.cache('_ui.prev',flat); env.cache('_ui.exits',nextExits);env.cache('_ui.textures',nextTextures);
  if(soonest) env.timeout(Math.max(1,soonest-now+8));
  return root;
}

// Called by the engine after a layout() widget's render (modules.c).
function _uiLayerParent(env) {
  var lp=env.retained&&env.layerParent;
  return lp&&lp.key?lp:null;
}

// opts.parent on a retained ui.widget: a node of this tree (short or full
// key, normally a ui.group) the child's cards hang under, so moving its matrix
// moves the child with no repaint (the terminal's scrolling body).
function _uiRenderWidgets(env) {
  var owner=_uiOwner(env), list=_uiWidgetFrame[owner];
  if(!list) return;
  delete _uiWidgetFrame[owner];
  for(var i=0;i<list.length;i++) {
    var n=list[i], o=n.opts, r={x:n.x,y:n.y,w:n.w,h:n.h};
    if(o.params) r.params=o.params;
    if(o.embedded!==false) r.embedded=true;
    if(o.focus) r.focus=true;
    if(o.retained) r.retained=true;
    if(o.retained&&o.parent&&list.flat) {
      // a node's x/y are in its own parent's space: sum up to the widget's
      var full=(_uiShortKeys[owner]||{})[o.parent]||o.parent, g=list.flat[full];
      if(g) {
        r.parent=full; r.parentX=0; r.parentY=0;
        for(var d=0;g&&d<64;d++) {
          r.parentX+=g.x; r.parentY+=g.y;
          var up=g.opts&&g.opts.parent;
          g=up?list.flat[(_uiShortKeys[owner]||{})[up]||up]:null;
        }
      }
    }
    env.render(o.spec,r);
  }
}

// uiPrewarm(env, tree) -- paint a ui tree's canvas textures without declaring
// any of its layers, and hand each one to the GPU. A page built with ui pays
// for every canvas the first time it is shown, and that is the frame a page
// swipe lands on. A widget that knows which page it will be asked for next can
// call this while nothing is moving: the textures land in the same cache the
// real reconcile reads, under the same deps signature, so arriving becomes a
// bind instead of a rasterise plus an upload.
function uiPrewarm(env, root) {
  if(!root||!env.layers||!env.layers.paint) return 0;
  uiScope(env);
  var flat={_ordinal:0};
  _layoutUiNode(root,{x:0,y:0,w:env.w,h:env.h},'root',flat);
  delete flat._ordinal; delete flat._widgets; delete flat._pagers;
  var textures=_uiTexturesNow(env);
  var painted=_uiPrewarmFlat(env,flat,textures);
  env.cache('_ui.textures',textures);
  return painted;
}

// Paint every canvas of a laid-out flat tree into textures (no layers), under
// the key and signature the reconcile will look for.
function _uiPrewarmFlat(env, flat, textures) {
  var painted=0;
  for(var key in flat) {
    var item=flat[key];
    if(!item||item.type!=='canvas'||typeof item.opts.draw!=='function') continue;
    var depsNow=item.opts.deps==null?null:JSON.stringify(item.opts.deps);
    // same texture key as the reconcile, so arriving finds it
    var texKey=item.opts.texture?'#'+item.opts.texture+'|'+(depsNow==null?'':depsNow):key;
    var prior=textures[texKey];
    var signature=_uiTexSig(env,item,depsNow,prior,true);
    if(prior&&prior.deps===signature&&prior.id) continue;
    // repaint into the id this key already has (a freed one gets a new id)
    var p=_uiPaintCanvas(env,item,item.opts.draw,prior&&prior.id||0);
    if(!p.id) continue;
    textures[texKey]={id:p.id,deps:signature,frame:Date.now(),bytes:_uiTextureBytes(item)};
    if(p.zones) textures[texKey].zones=p.zones;
    painted++;
    if(env.layers.upload) env.layers.upload(p.id);
  }
  return painted;
}

// A page cut: no FLIP move, no enter fade, an outgoing node is gone at once
// (a swipe already slid it away; on e-ink a fade is an extra refresh).
var _UI_CUT={ duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };

// Does the ui hold a texture for the canvas at tree path `key` ('root/...')
// painted with these deps? Such a canvas (still in the tree, or back from
// the spare pool) is bound again without its draw being called, so a widget
// that learns "painted" from inside draw() asks here as well.
function uiCanvasPainted(env, key, deps) {
  if (!env || !env.cache) return false;
  var t = _uiTexturesNow(env)[key];
  if (!t || !t.id || typeof t.deps !== 'string') return false;
  var d = deps == null ? '__once' : JSON.stringify(deps);
  return t.deps === d || t.deps.indexOf(d + '|p:') === 0;
}

// The texture signature a canvas is repainted on: its deps; for a canvas that
// captures its zones (opts.zones), also the zone under a finger that is down
// (not dragging), so press feedback drawn with pressing() repaints exactly
// when the press lands on or leaves one of its controls. noPress: a prewarm.
function _uiTexSig(env, item, depsNow, prior, noPress) {
  var sig=item.type==='group'||item.type==='zone'?'__group':depsNow==null?'__once':depsNow;
  if(item.opts&&item.opts.zones) sig+='|p:'+(noPress?'':_uiPressedZone(env,item,prior&&prior.zones));
  return sig;
}

function _uiPressedZone(env, item, zones) {
  var input=env&&env.input||{}, t=input.touch;
  if(!zones||(input.drag&&input.drag.active)) return '';
  // The host's press pulse is gone by the frame (see pressedId): fall back
  // to the kernel's held finger, by the zone id it landed on.
  if(!t||!t.down) {
    var f=typeof __runtime!=='undefined'&&__runtime.finger?__runtime.finger():null;
    if(!f||!f.hit) return '';
    for(var k=0;k<zones.length;k++) if(zones[k][4]===f.hit) return f.hit;
    return '';
  }
  var x=t.downX-item.x, y=t.downY-item.y;
  for(var i=zones.length-1;i>=0;i--) {
    var z=zones[i];
    if(x>=z[0]&&x<z[0]+z[2]&&y>=z[1]&&y<z[1]+z[3]) return z[4];
  }
  return '';
}

// Paint one canvas node into a texture. opts.origin 'widget': draw in widget
// coordinates (the ctx is translated by the node's position), so code written
// for render() -- pressing(), env.hitZone with screen-local rects -- draws a
// page unchanged. opts.zones: env.hitZone calls made while painting are kept
// (texture-local [x, y, w, h, id]) instead of registered; the reconcile turns
// them into layer hits. -> {id, zones}
function _uiPaintCanvas(env, item, draw, priorId) {
  var o=item.opts||{}, W=Math.round(item.w), H=Math.round(item.h);
  var widget=o.origin==='widget'&&(item.x||item.y);
  if(!o.zones&&!widget)
    return {id:env.layers.paint(W,H,function(ctx){draw(ctx,env,item);},priorId||0), zones:null};
  var zones=o.zones?[]:null, cur=null, orig=env.hitZone, id=0;
  if(zones) env.hitZone=function(x, y, w, h, hid) {
    if(hid==null||hid==='') return;
    var t=cur&&cur.getTransform?cur.getTransform():{a:1,d:1,e:0,f:0};
    var zx=t.a*x+t.e, zy=t.d*y+t.f, zw=t.a*w, zh=t.d*h;
    if(zw<0){zx+=zw;zw=-zw;} if(zh<0){zy+=zh;zh=-zh;}
    var x0=Math.max(0,Math.round(zx)), y0=Math.max(0,Math.round(zy));
    var x1=Math.min(W,Math.round(zx+zw)), y1=Math.min(H,Math.round(zy+zh));
    if(x1>x0&&y1>y0) zones.push([x0,y0,x1-x0,y1-y0,String(hid)]);
  };
  try {
    id=env.layers.paint(W,H,function(ctx){
      cur=ctx;
      if(widget) ctx.translate(-item.x,-item.y);
      draw(ctx,env,item);
    },priorId||0);
  } finally {
    if(zones) env.hitZone=orig;
  }
  return {id:id, zones:zones};
}

// ---- ui.pager -------------------------------------------------------------
// ui.pager(env, opts, pageFn) -> node. A paged band: pageFn(i, rect) returns
// page i's subtree, laid out in the pager's rect under the path key 'p'+i, so
// every page keeps its own layers and textures. opts:
//   key        pager key (default 'pager'); uiPagerInput(env, key) drives it
//   stateKey   env.state field holding the page (default 'page')
//   count      pages; wrap: true pages around the ends
//   x y w h    the band (default: the rect the parent gives it)
//   indicator  true (docked under the band, like pageList) or {x,y,w,h}:
//              the stdlib page indicator as tree nodes (ui.pagerIndicator)
//   cut        false keeps the page nodes' own transitions; by default a
//              page change is a cut (_UI_CUT) unless a node set its own
//   prewarm    false: do not paint the neighbours ahead (VSYNC)
// Motion is the engine's page swipe (pageSwipeInput): on VSYNC the band
// follows the finger and settles in C, the neighbour renders once when the
// drag is recognised (its canvases prewarmed, so that is a bind) and its
// cards are seeded at rest; on INK nothing moves until release and the turn
// is one frame. Hit zones a page canvas registers (opts.zones) are layer hits.
function _uiPagerKey(env, key) {
  return '_ui.pager:' + String(env && env.instanceId || '') + ':' + key;
}

// The page the indicator shows. A live drag sets the page to the neighbour
// the moment it starts (that page renders under the finger), so the indicator
// would read the next page during a peek and flip back when a short drag slides
// home. It keeps the page the drag came from until the finger lets go.
function _shownPage(env, key, page) {
  var g = env && env.cache ? env.cache('_pageSwipe:' + key) : null;
  return g && g.from != null ? g.from : page;
}

function _uiPagerWrap(page, count, wrap) {
  page = page | 0;
  if (wrap) return ((page % count) + count) % count;
  return Math.max(0, Math.min(count - 1, page));
}

ui.pager = function(env, opts, pages) {
  opts = Object.assign({}, opts || {});
  var key = String(opts.key || 'pager'), sk = opts.stateKey || 'page';
  var count = Math.max(1, opts.count | 0), wrap = !!opts.wrap, s = env.state || {};
  var page = _uiPagerWrap(opts.page != null ? opts.page : (s[sk] || 0), count, wrap);
  if (opts.page == null && s[sk] !== page) s[sk] = page;
  opts.key = key; opts.stateKey = sk; opts.count = count; opts.wrap = wrap;
  opts.page = page; opts.pages = pages;
  var kids = [];
  if (opts.indicator && count > 1) {
    var ir = opts.indicator === true ? null : opts.indicator;
    if (!ir && opts.y != null && opts.h != null) {
      var ih = uiPagerHeight(env);
      ir = { x: PAD, y: opts.y + opts.h, w: env.w - PAD * 2, h: ih };
    }
    if (ir) {
      var ind = ui.pagerIndicator(env, { key: 'ind', page: _shownPage(env, sk, page), count: count, wrap: wrap,
        x: ir.x, y: ir.y, w: ir.w, h: ir.h, z: opts.indicatorZ, prevId: opts.prevId, nextId: opts.nextId });
      opts._ind = ind._geom;
      kids.push(ind);
    }
  }
  return _uiNode('pager', opts, kids);
};

// Page i's subtree, wrapped under its page key, with the pager's cut as the
// default transition. Laid out with its own ordinal counter, so unkeyed nodes
// get the same path keys live and in a prewarm.
function _uiLayoutPage(o, i, rect, path, flat) {
  var node = typeof o.pages === 'function' ? o.pages(i, rect) : null;
  if (!node) return;
  if (o.cut !== false) _uiDefaultCut(node);
  var sub = { _ordinal: 0 };
  _layoutUiNode(_uiNode('zstack', { key: 'p' + i }, [node]), rect, path, sub);
  for (var k in sub) {
    if (k === '_ordinal') continue;
    if (k === '_widgets' || k === '_pagers') {
      flat[k] = (flat[k] || []).concat(sub[k]);
      continue;
    }
    flat[k] = sub[k];
  }
}

function _uiDefaultCut(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (var a = 0; a < node.length; a++) _uiDefaultCut(node[a]); return; }
  var o = node.opts || (node.opts = {});
  if (!o.transition) o.transition = _UI_CUT;
  if (!o.enter) o.enter = { opacity: 1, scale: 1 };
  if (node.type === 'pager') return;
  var kids = node.children || [];
  for (var i = 0; i < kids.length; i++) _uiDefaultCut(kids[i]);
}

// What uiPagerInput needs from the last layout: the band, the page bounds and
// the indicator's touch targets. Written by every layout pass (reconcile,
// uiPaintTree, uiPrewarm).
function _uiPublishPagers(env, pagers) {
  if (!pagers || !env || !env.cache) return;
  for (var i = 0; i < pagers.length; i++) {
    var p = pagers[i], o = p.opts, g = o._ind || null;
    env.cache(_uiPagerKey(env, o.key), {
      x: p.rect.x, y: p.rect.y, w: p.rect.w, h: p.rect.h, count: o.count, wrap: o.wrap,
      stateKey: o.stateKey, live: o.live !== false, keys: o.keys == null ? true : o.keys,
      prevId: g ? g.prevId : '_page_prev', nextId: g ? g.nextId : '_page_next',
      prev: g ? g.prevHit : null, next: g ? g.nextHit : null
    });
  }
}

function _uiPrewarmPager(env, p, textures) {
  var o = p.opts;
  if (o.prewarm === false || o.count < 2) return 0;
  var seen = {}, painted = 0;
  seen[o.page] = true;
  for (var d = -1; d <= 1; d += 2) {
    var nb = o.page + d;
    if (o.wrap) nb = _uiPagerWrap(nb, o.count, true);
    else if (nb < 0 || nb >= o.count) continue;
    if (seen[nb]) continue;
    seen[nb] = true;
    var sub = { _ordinal: 0 };
    _uiLayoutPage(o, nb, p.rect, p.key, sub);
    delete sub._ordinal; delete sub._widgets; delete sub._pagers;
    painted += _uiPrewarmFlat(env, sub, textures);
  }
  return painted;
}

// uiPagerInput(env, key, opts) -> null (no such pager laid out yet) or
//   { page, totalPages, changed, repaint, handled }   -- onInput-ready
// pageListInput for a ui.pager: the live drag (pageSwipeInput) on VSYNC, a
// fling or a slow drag across the band that turns the page on release,
// ArrowLeft/Right (opts.keys / the pager's keys: 'all' adds Up/Down, false
// none), and the indicator's arrows. Writes env.state[stateKey].
function uiPagerInput(env, key, opts) {
  opts = opts || {};
  var m = env && env.cache ? env.cache(_uiPagerKey(env, key || 'pager')) : null;
  if (!m) return null;
  var s = env.state, sk = m.stateKey, total = Math.max(1, m.count), wrap = !!m.wrap;
  var input = env.input || {};
  var before = s[sk] || 0, page = before;
  // Arrow press feedback is a two-frame state (DOWN draws it, UP clears it).
  var pressed = m.prev && pressing(env, m.prev.x, m.prev.y, m.prev.w, m.prev.h) ? m.prevId
              : m.next && pressing(env, m.next.x, m.next.y, m.next.w, m.next.h) ? m.nextId : null;
  var pressKey = '_ui.pagerPress:' + key;
  var pressChanged = (env.cache(pressKey) || null) !== pressed;
  if (pressChanged) env.cache(pressKey, pressed);

  // The engine slides full framebuffer rows: only a full-width band is live.
  var fullWidth = !m.x && m.w >= env.w;
  if (m.live && fullWidth && opts.live !== false) {
    var live = pageSwipeInput(env, { stateKey: sk, total: total, wrap: wrap, y: m.y, h: m.h });
    if (live) return { page: live.page, totalPages: total, changed: live.changed,
                       repaint: live.repaint || pressChanged, handled: live.handled };
  }
  var handled = false, sw = input.swipe, dr = input.drag;
  // The band runs down through the indicator row (a swipe over the dots pages too).
  var bandBottom = m.y + m.h;
  if (m.prev) bandBottom = Math.max(bandBottom, m.prev.y + m.prev.h);
  if (m.next) bandBottom = Math.max(bandBottom, m.next.y + m.next.h);
  var inBand = function(y) { return y == null || (y >= m.y && y < bandBottom); };
  // Where the finger started: the swipe's own start. input.drag is always
  // present and keeps a stale start (startY -123 once no drag is live), so it
  // only counts while that drag is the live one -- testing it rejected every
  // swipe on the phone.
  var swY = sw && sw.startY != null ? sw.startY : (dr && (dr.active || dr.ended) ? dr.startY : null);
  if (sw && sw.active && gestureSpent(env)) {
    handled = true;  // this finger already turned the page
  } else if (sw && sw.active && (sw.dir === 'left' || sw.dir === 'right') && inBand(swY)) {
    page += sw.dir === 'left' ? 1 : -1;
    handled = true;
    spendGesture(env);
  } else if (dr && dr.ended && !gestureSpent(env) && inBand(dr.startY)) {
    // A slow drag across the band (no fling) turns on release: the e-ink
    // path, nothing moved while the finger was down.
    var ddx = (dr.x || 0) - (dr.startX || 0), ddy = (dr.y || 0) - (dr.startY || 0);
    if (Math.abs(ddx) >= Math.max(72, Math.round((env.w || 600) * 0.16)) &&
        Math.abs(ddx) > Math.abs(ddy) * 1.15) {
      page += ddx < 0 ? 1 : -1;
      handled = true;
      spendGesture(env);
    }
  }
  var keys = opts.keys != null ? opts.keys : m.keys, k = input.key;
  if (keys) {
    if (k === 'ArrowRight' || (keys === 'all' && k === 'ArrowDown')) { page += 1; handled = true; }
    if (k === 'ArrowLeft' || (keys === 'all' && k === 'ArrowUp')) { page -= 1; handled = true; }
  }
  if (input.hit && input.hit === m.nextId) { page += 1; handled = true; }
  if (input.hit && input.hit === m.prevId) { page -= 1; handled = true; }
  page = _uiPagerWrap(page, total, wrap);
  s[sk] = page;
  var changed = page !== before;
  return { page: page, totalPages: total, changed: changed,
           repaint: changed || pressChanged, handled: handled || pressChanged };
}

// ui.pagerIndicator(env, {key, page, count, wrap, x, y, w, h, z, prevId,
// nextId}) -> node: drawPageIndicator as tree nodes. The chevrons are canvases
// over the whole touch half (hit prevId/nextId, default _page_prev/_page_next),
// faded out at a clamped end; the rings are one canvas, the selected dot a
// card that travels (spring) to its slot; more than 6 pages show "N / M".
// Same geometry as drawPageIndicator (_pagerIndicatorGeom).
ui.pagerIndicator = function(env, opts) {
  opts = opts || {};
  var total = Math.max(1, opts.count | 0), page = opts.page | 0;
  var g = _pagerIndicatorGeom(env, page, total, opts.x, opts.y, opts.w, opts.h, { wrap: opts.wrap });
  var z = opts.z != null ? opts.z : 30, prevId = opts.prevId || '_page_prev', nextId = opts.nextId || '_page_next';
  var geom = { prevId: prevId, nextId: nextId,
               prevHit: g.hasPrev ? g.prevHit : null, nextHit: g.hasNext ? g.nextHit : null };
  // Painted, not reconciled (embedded, no layer engine): drawPageIndicator
  // itself, so the result is the immediate indicator pixel for pixel (its
  // own retained arrows and marker on VSYNC included). It registers
  // _page_prev/_page_next; custom ids go on top of those.
  if (!uiTreeMode(env)) {
    var flat = ui.canvas({
      key: opts.key || 'ind', origin: 'widget', x: 0, y: 0, w: env.w, h: env.h, z: z,
      transition: _UI_CUT,
      draw: function(c) {
        drawPageIndicator(c, env, page, total, opts.x, opts.y, opts.w, opts.h, { wrap: opts.wrap });
        if (geom.prevHit && prevId !== '_page_prev')
          env.hitZone(geom.prevHit.x, geom.prevHit.y, geom.prevHit.w, geom.prevHit.h, prevId);
        if (geom.nextHit && nextId !== '_page_next')
          env.hitZone(geom.nextHit.x, geom.nextHit.y, geom.nextHit.w, geom.nextHit.h, nextId);
      }
    }).enter({ opacity: 1, scale: 1 });
    flat._geom = geom;
    return flat;
  }
  var kids = [], slide = layersAnimate(env);
  var fade = { duration: slide ? 180 : 0, ease: 'ease', enterScale: 1, exitScale: 1 };
  // VSYNC: the legacy retained arrows (engine icon cards, a rounded black
  // press plate, a white icon over it) and a marker card that glides; INK:
  // drawIcon/fillCircle in canvases, as drawPageIndicator draws them there.
  function arrow(side, visible, hr, id) {
    var down = visible && pressing(env, hr.x, hr.y, hr.w, hr.h);
    var ax = side === 'left' ? g.x : g.x + g.w - g.arrowW;
    var icon = side === 'left' ? 'chevron_left' : 'chevron_right';
    var cut = { opacity: visible ? 1 : 0, scale: 1 };
    if (slide) return ui.zstack({ key: side }, [
      // the touch half: an invisible layer, live only while the arrow shows
      ui.group({ key: 'hit', x: hr.x, y: hr.y, w: hr.w, h: hr.h, z: z, hit: id,
                 opacity: visible ? 1 : 0, transition: fade }).enter(cut),
      ui.box({ key: 'plate', x: hr.x, y: g.activeY, w: hr.w, h: g.activeH, radius: g.activeRadius,
               fill: THEME.ink, border: THEME.ink, z: z + 1, transition: press,
               opacity: down ? 1 : 0 }).enter({ opacity: down ? 1 : 0, scale: 1 }),
      ui.icon(icon, { key: 'icon', x: ax, y: g.arrowY, w: g.arrowW, h: g.arrowH, color: THEME.ink,
                      z: z + 2, transition: fade, opacity: visible && !down ? 1 : 0 })
        .enter({ opacity: visible && !down ? 1 : 0, scale: 1 }),
      ui.icon(icon, { key: 'on', x: ax, y: g.arrowY, w: g.arrowW, h: g.arrowH, color: THEME.bg,
                      fill: THEME.ink, border: THEME.ink, z: z + 3, transition: press,
                      opacity: down ? 1 : 0 }).enter({ opacity: down ? 1 : 0, scale: 1 })
    ]);
    return ui.canvas({
      key: side, x: hr.x, y: hr.y, w: hr.w, h: hr.h, z: z, hit: id,
      opacity: visible ? 1 : 0, transition: _UI_CUT,
      deps: [side, down, hr.x, hr.y, hr.w, hr.h, ax, g.arrowY, g.arrowW, g.arrowH, g.activeY, g.activeH],
      draw: function(c) {
        c.setColor(THEME.ink);
        if (down) {
          c.fillRoundRect(0, g.activeY - hr.y, hr.w, g.activeH, g.activeRadius);
          c.setColor(THEME.bg);
        }
        drawIcon(c, icon, ax - hr.x, g.arrowY - hr.y, g.arrowW, g.arrowH);
      }
    }).enter(cut);
  }
  var press = { duration: slide ? 70 : 0, ease: 'ease', enterScale: 1, exitScale: 1 };
  kids.push(arrow('left', g.hasPrev, g.prevHit, prevId));
  kids.push(arrow('right', g.hasNext, g.nextHit, nextId));
  if (total <= 6) {
    var pad = 2, rx = g.dotsX - pad, ry = g.midY - g.dotR - pad;
    kids.push(ui.canvas({
      key: 'dots', x: rx, y: ry, w: g.dotsW + pad * 2 + 1, h: g.dotR * 2 + pad * 2 + 1, z: z,
      deps: [total, g.dotR, g.dotGap, g.dotsW, slide ? -1 : page], transition: _UI_CUT,
      draw: function(c) {
        c.setColor(THEME.ink);
        for (var p = 0; p < total; p++) {
          var dcx = g.dotsX + p * (g.dotR * 2 + g.dotGap) + g.dotR - rx;
          if (p === page && !slide) c.fillCircle(dcx, g.midY - ry, g.dotR);
          else c.drawCircle(dcx, g.midY - ry, g.dotR);
        }
      }
    }).enter({ opacity: 1, scale: 1 }));
    if (slide) kids.push(ui.box({
      key: 'mark', x: g.activeCx - g.dotR, y: g.midY - g.dotR, w: g.dotR * 2, h: g.dotR * 2,
      radius: g.dotR, fill: THEME.ink, border: THEME.ink, z: z + 1,
      transition: { duration: 260, ease: 'spring', enterScale: 1, exitScale: 1 }
    }).enter({ opacity: 1, scale: 1 }));
  } else {
    var label = (page + 1) + ' / ' + total;
    var lm = uiMeasureText(env, label, FONT.small);
    var lw = Math.ceil(lm.width) + 4, lh = Math.ceil(lm.height) + 2;
    var lx = g.centerCx - Math.floor(lm.width / 2), ly = g.midY - Math.floor(lm.height / 2);
    kids.push(ui.canvas({
      key: 'count', x: lx - 2, y: ly - 1, w: lw, h: lh, z: z, deps: [label, lw, lh], transition: _UI_CUT,
      draw: function(c) {
        c.clear(THEME.bg);
        c.setColor(THEME.ink);
        c.setFont(FONT.small);
        c.fillText(label, 2, 1);
      }
    }).enter({ opacity: 1, scale: 1 }));
  }
  var node = ui.zstack({ key: opts.key || 'ind' }, kids);
  node._geom = geom;
  return node;
};

// ---- ui.header --------------------------------------------------------------
// ui.header(env, title, opts) -> node: drawHeader as one retained card, same
// pixels and the same hit ids ('back_btn', each action's id) as layer hits.
// opts: drawHeader's (actions/action, subtitle, tabs) plus key (default
// 'hdr'), z (default 20) and bg (default THEME.bg; null = transparent). The
// texture repaints when the title/actions change or a press lands on Back or
// an action. Embedded: nothing (drawHeader draws nothing there either).
// uiHeaderSlots(env, title, opts) gives the same rects for layout code.
ui.header = function(env, title, opts) {
  opts = opts || {};
  var key = opts.key || 'hdr';
  if (isEmbedded(env)) return ui.zstack({ key: key }, []);
  setAppTask(env, title);
  var dopts = {}, k;
  for (k in opts) if (k !== 'key' && k !== 'z' && k !== 'bg') dopts[k] = opts[k];
  var sl = uiHeaderSlots(env, title, dopts), W = env.w;
  var h = Math.max(sl.top, sl.back.y + sl.back.h);
  var acts = ((dopts.actions) || (dopts.action ? [dopts.action] : [])).map(function(a) {
    return a ? [a.id || '', a.label || '', a.icon || '', !!a.filled, !!a.reserveOnly] : null;
  });
  var tabs = dopts.tabs ? [dopts.tabs.items, dopts.tabs.selected, dopts.tabs.size || 0] : null;
  var bg = opts.bg === undefined ? THEME.bg : opts.bg;
  return ui.zstack({ key: key }, [ui.canvas({
    key: 'bar', x: 0, y: 0, w: W, h: h, z: opts.z == null ? 20 : opts.z, origin: 'widget', zones: true,
    deps: [W, h, String(title == null ? '' : title), dopts.subtitle || '', acts, tabs, !!dopts.titleReserveOnly, bg],
    transition: _UI_CUT,
    draw: function(c) {
      if (bg) { c.setColor(bg); c.fillRect(0, 0, W, h); }
      c.setColor(THEME.ink);
      drawHeader(c, env, title, dopts);
    }
  }).enter({ opacity: 1, scale: 1 })]);
};

// ---- ui.pageList ------------------------------------------------------------
// ui.pageList(env, opts) -> node: pageList as a ui.pager, one kept canvas per
// page. opts as pageList's (items, y, h, rowH, cols, margin, stateKey, wrap,
// indicator: false | true | {x,y,w,h}) plus
//   renderItem(i, x, y, w, ctx)  draws item i, in widget coordinates, with
//                                the page canvas's ctx (shadow the closure's)
//   version   what the rows show besides their indexes (value, or
//             function(page) -> value); the page repaints when it changes,
//             or when a press lands on a zone it registered
//   key       pager key (default: stateKey), so pageListInput(env,
//             {stateKey}) and uiPagerInput(env, key) both drive it
//   bg        page fill (default THEME.bg; null = none)
// Arrow keys Left/Right and Up/Down turn the page, as with pageList.
ui.pageList = function(env, opts) {
  opts = opts || {};
  var items = opts.items, count = typeof items === 'number' ? items : (items || []).length;
  var margin = opts.margin != null ? opts.margin : PAD, cols = Math.max(1, opts.cols || 1);
  var rowH = Math.max(1, opts.rowH | 0), y = opts.y | 0, h = Math.max(1, opts.h | 0);
  var cellW = Math.floor((env.w - margin * 2) / cols);
  var perPage = Math.max(1, Math.floor(h / rowH)) * cols;
  var total = Math.max(1, Math.ceil(count / perPage));
  var sk = opts.stateKey || 'page', key = String(opts.key || sk);
  var bg = opts.bg === undefined ? THEME.bg : opts.bg, W = env.w;
  var pressed = (env.input && env.input.pressed) || null;
  if (pressed === '_page_prev' || pressed === '_page_next') pressed = null;
  // The ids each page registered at its last paint, so a press repaints only
  // the page it landed on.
  var zk = '_ui.pageListZones:' + key, zoneIds = (env.cache && env.cache(zk)) || {};
  var ind = opts.indicator === false ? false : (opts.indicator && opts.indicator !== true ? opts.indicator : true);
  return ui.pager(env, { key: key, stateKey: sk, count: total, wrap: !!opts.wrap, keys: 'all',
                         x: 0, y: y, w: W, h: h, indicator: ind }, function(p) {
    var v = typeof opts.version === 'function' ? opts.version(p) : opts.version;
    var ids = zoneIds[p] || [], pr = pressed && ids.indexOf(pressed) >= 0 ? pressed : null;
    return ui.canvas({
      key: 'page', x: 0, y: y, w: W, h: h, origin: 'widget', zones: true,
      deps: [v === undefined ? null : v, p, count, perPage, cols, rowH, margin, W, y, h, bg, pr],
      draw: function(c) {
        if (bg) { c.setColor(bg); c.fillRect(0, y, W, h); }
        var seen = [], hz = env.hitZone;
        env.hitZone = function(zx, zy, zw, zh, id) { if (id != null) seen.push(String(id)); return hz.apply(env, arguments); };
        try {
          for (var i = p * perPage, end = Math.min(count, (p + 1) * perPage); i < end; i++) {
            var pi = i - p * perPage;
            c.setColor(THEME.ink);
            opts.renderItem(i, margin + (pi % cols) * cellW, y + Math.floor(pi / cols) * rowH, cellW, c);
          }
        } finally { env.hitZone = hz; }
        if (env.cache) {
          var all = env.cache(zk) || {};
          all[p] = seen;
          env.cache(zk, all);
        }
      }
    });
  });
};

// uiTreeMode(env) -> true where layout() trees are reconciled into layers
// (every host with a layer engine); elsewhere render() paints the same tree
// with uiPaintTree. An embedded child paints unless its parent rendered it
// with retained: true (env.retained): then its cards sit over the parent's
// frame at the child's rect, owned and hit-routed by the child. The retained-app skeleton:
//   layout(env) { return uiTreeMode(env) ? tree(env) : null; },
//   render(ctx, env) { ctx.clear(THEME.bg); if (!uiTreeMode(env)) uiPaintTree(ctx, env, tree(env)); }
function uiTreeMode(env) {
  return !!(env && env.layers && env.layers.paint && env.layers.useTexture && (!isEmbedded(env) || env.retained));
}

// ---- uiPaintTree --------------------------------------------------------------
// uiPaintTree(ctx, env, root): draw a ui tree straight into the frame, for a
// host or a path with no layer engine (or an embedded widget): nodes in z
// order (ties in tree order), canvases through save/translate/clip (origin
// 'widget' ones untranslated), fills, rules, text, icons; every hit id a
// plain zone (a canvas's own hit before its draw, so the zones it registers
// win, as their layers would). ui.widget children are rendered last, and
// function actions still reach ui.dispatch. -> the laid-out items.
function uiPaintTree(ctx, env, root) {
  if (!root) return [];
  var flat = { _ordinal: 0 };
  _layoutUiNode(root, { x: 0, y: 0, w: env.w, h: env.h }, 'root', flat);
  var widgets = flat._widgets || [];
  _uiPublishPagers(env, flat._pagers);
  delete flat._ordinal; delete flat._widgets; delete flat._pagers;
  var items = [], n = 0, key;
  for (key in flat) items.push({ it: flat[key], i: n++ });
  items.sort(function(a, b) { return ((a.it.opts.z || 0) - (b.it.opts.z || 0)) || (a.i - b.i); });
  var owner = _uiOwner(env), bucket = {};
  function solid(c) { return c && !(c.length === 9 && c.slice(7) === '00'); }
  for (var i = 0; i < items.length; i++) {
    var it = items[i].it, o = it.opts, t = it.type;
    if (o.opacity != null && o.opacity <= 0.02) continue;
    var hit = o.hit || (o.on && typeof o.on.tap === 'string' ? o.on.tap : '');
    if (!hit && o.on && (typeof o.on.tap === 'function' || typeof o.on.swipe === 'function')) {
      hit = '_ui:' + it.key; bucket[hit] = o.on;
    }
    if (hit) env.hitZone(it.x, it.y, it.w, it.h, hit);
    if (t === 'canvas') {
      if (typeof o.draw !== 'function') continue;
      ctx.save();
      if (o.origin === 'widget') ctx.clip(it.x, it.y, it.w, it.h);
      else { ctx.translate(it.x, it.y); ctx.clip(0, 0, it.w, it.h); }
      o.draw(ctx, env, it);
      ctx.unclip();
      ctx.restore();
      continue;
    }
    if (t === 'group' || t === 'zone') continue;
    var fill = o.fill || (t === 'rule' ? '#111111' : null);
    if (solid(fill)) {
      ctx.setColor(fill);
      if (o.radius) ctx.fillRoundRect(it.x, it.y, it.w, it.h, o.radius);
      else ctx.fillRect(it.x, it.y, it.w, it.h);
    }
    if (solid(o.border) && o.border !== fill) { ctx.setColor(o.border); ctx.strokeRect(it.x, it.y, it.w, it.h); }
    var label = t === 'text' ? o.text : t === 'checkbox' ? (o.checked ? '✓' : '') : '';
    if (label) {
      ctx.setColor(o.color || '#111111');
      ctx.setFont(o.fontSize || FONT.body);
      var m = ctx.measureText(label);
      ctx.fillText(label, it.x + Math.floor((it.w - m.width) / 2), it.y + Math.floor((it.h - m.height) / 2));
    }
    if (t === 'icon' && o.name) { ctx.setColor(o.color || '#111111'); drawIcon(ctx, o.name, it.x, it.y, it.w, it.h); }
  }
  ctx.setColor(THEME.ink);
  _uiActions[owner] = bucket;
  for (var wi = 0; wi < widgets.length; wi++) {
    var wn = widgets[wi], wo = wn.opts, r = { x: wn.x, y: wn.y, w: wn.w, h: wn.h };
    if (wo.params) r.params = wo.params;
    if (wo.embedded !== false) r.embedded = true;
    if (wo.focus) r.focus = true;
    env.render(wo.spec, r);
  }
  return items.map(function(e) { return e.it; });
}

// Responsive size tokens:
// - base DPI scaling is applied natively to PAD/GAP/FONT.
// - these helpers add a small width-based bump for icons/touch targets and a
//   small height-based bump for vertical controls on taller screens.
var UI_REF_W = 1084;
var UI_REF_H = 2286;
function clamp(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function uiScale(env) {
  return env && env.scale != null ? env.scale : 1;
}

function uiRoomScale(env) {
  var w = env && env.w ? env.w : UI_REF_W;
  return clamp(w / UI_REF_W, 0.9, 1.2);
}

function uiTallScale(env) {
  var h = env && env.h ? env.h : UI_REF_H;
  return clamp(h / UI_REF_H, 0.9, 1.2);
}

function uiPxPerMm(env) {
  if (env && env.metrics && env.metrics.pxPerMm > 0) return env.metrics.pxPerMm;
  if (env && env.screen) {
    if (env.screen.physicalWidthMm > 0 && env.screen.w > 0) return env.screen.w / env.screen.physicalWidthMm;
    if (env.screen.dpi > 0) return env.screen.dpi / 25.4;
  }
  return 160 / 25.4;
}

function uiMm(env, mm) {
  return Math.max(1, Math.round(uiPxPerMm(env) * mm));
}

function uiMinTouchPx(env) {
  if (env && env.metrics && env.metrics.minTouchPx > 0) return env.metrics.minTouchPx;
  return uiMm(env, 7);
}

function uiComfortTouchPx(env) {
  if (env && env.metrics && env.metrics.comfortableTouchPx > 0) return env.metrics.comfortableTouchPx;
  return uiMm(env, 9);
}

// uiSize(base, env, {min, max, gain, px}): base dp (px at 160 dpi) at this
// screen's density, with a small width-based bump. min/max are dp too: a cap
// written for a 160-dpi panel must grow with density, or a 420-dpi phone is
// pinned to the same pixel count (a 3 mm button). max is scaled by
// env.scale; min is not (the value only falls below it on a narrow low-dpi
// panel, where min is already right). px: true = min/max are device px
// already (they came from FONT/RULE/PAD, which the engine scales).
function uiSize(base, env, opts) {
  opts = opts || {};
  var room = uiRoomScale(env);
  var gain = opts.gain != null ? opts.gain : 0.75;
  var s = uiScale(env);
  var scale = s * (1 + (room - 1) * gain);
  var min = opts.min != null ? opts.min : 0;
  var max = opts.max != null ? opts.max : 1000000;
  if (opts.max != null && !opts.px) max = Math.round(max * Math.max(1, s));
  return clamp(Math.round(base * scale), min, max);
}

function uiIconSize(env, base, opts) {
  opts = opts || {};
  return uiSize(base, env, {
    gain: opts.gain != null ? opts.gain : 0.9,
    min: opts.min != null ? opts.min : base,
    max: opts.max != null ? opts.max : Math.round(base * 1.4),
    px: opts.px
  });
}

// uiTouchSize: a touch target of base dp, never below the physical minimum
// (7 mm, uiMinTouchPx). The default cap (1.5 x base) is dp, like uiSize's.
function uiTouchSize(env, base, opts) {
  opts = opts || {};
  var physicalMin = opts.physical === false ? base : Math.max(base, uiMinTouchPx(env));
  var max = opts.max != null ? opts.max : Math.round(base * 1.5);
  if (!opts.px) max = Math.round(max * Math.max(1, uiScale(env)));
  return uiSize(base, env, {
    gain: opts.gain != null ? opts.gain : 1.0,
    min: opts.min != null ? opts.min : physicalMin,
    max: opts.max != null ? max : Math.max(physicalMin, max),
    px: true
  });
}

function uiControlStroke(env) {
  return uiSize(Math.max(1, Math.round(RULE / 2)), env, { min: 1, max: RULE, px: true });
}

// Pager band height: base/min/max are dp, so the band keeps its physical
// height on a dense phone (it used to stop at 80 px: 5 mm at 420 dpi).
function uiPagerHeight(env, opts) {
  opts = opts || {};
  var tall = uiTallScale(env);
  var base = opts.base != null ? opts.base : 64;
  var gain = opts.gain != null ? opts.gain : 1.0;
  var min = opts.min != null ? opts.min : 56;
  var max = opts.max != null ? opts.max : 80;
  var s = uiScale(env);
  var scale = s * (1 + (tall - 1) * gain);
  return clamp(Math.round(base * scale), min, Math.round(max * Math.max(1, s)));
}

function uiCompactPagerHeight(env) {
  return uiPagerHeight(env, { base: 48, min: 48, max: 64 });
}

function uiRoundedCornerSafeInset(env) {
  var screen = env && env.screen ? env.screen : null;
  var system = env && env.system ? env.system : null;
  var radius = 0;
  if (screen) {
    radius = Math.max(screen.cornerRadius || 0,
      screen.cornerRadiusTopLeft || 0, screen.cornerRadiusTopRight || 0,
      screen.cornerRadiusBottomRight || 0, screen.cornerRadiusBottomLeft || 0);
  }
  if (system) radius = Math.max(radius, system.cornerRadius || 0);
  if (radius > 0) return Math.max(PAD, Math.round(radius));

  var hasRoundedCorners =
    !!(screen && screen.roundedCorners) || !!(system && system.roundedCorners);
  if (!hasRoundedCorners) return PAD;

  var w = env && env.w ? env.w : 0;
  var h = env && env.h ? env.h : 0;
  var basis = Math.min(w || 0, h || 0);
  // Nothing Phone reports 132px rounded corners on a 1084px-wide display.
  // Keep footer chrome out of that unusable corner arc.
  return Math.max(PAD * 2, Math.round(basis * 0.12));
}

// Vibe ships on multiple Android phones; the Minimal Phone is the one e-ink
// device among them, identified by its unmistakable 600x800 panel (no fast
// color phone we target is anywhere near that low a resolution). Two of its
// quirks are special-cased off this identity: a phantom DisplayCutout with no
// physical camera (see uiScreenCutout), and slow e-ink refresh that must skip
// the compositor animations the fast phones use (see isEinkSlow). The native
// layer should really report screen.eink, but this runtime proxy hot-reloads.
function uiIsMinimalPhone(env) {
  var s = env && env.screen ? env.screen : null;
  return !!(s && s.w === 600 && s.h === 800);
}
function uiIsPhantomCutoutDevice(env) { return uiIsMinimalPhone(env); }

function uiScreenSafeInset(env, edge) {
  if (uiIsPhantomCutoutDevice(env)) return 0;  // phantom cutout is this device's only inset source
  var screen = env && env.screen ? env.screen : null;
  if (!screen) return 0;
  var suffix = edge.charAt(0).toUpperCase() + edge.slice(1);
  return Math.max(0, Math.round(screen['safeInset' + suffix] || 0));
}

function uiScreenCutout(env) {
  if (uiIsPhantomCutoutDevice(env)) return null;
  var screen = env && env.screen ? env.screen : null;
  if (!screen || isEmbedded(env)) return null;
  var left = Math.max(0, Math.round(screen.cutoutLeft || 0));
  var top = Math.max(0, Math.round(screen.cutoutTop || 0));
  var right = Math.max(0, Math.round(screen.cutoutRight || 0));
  var bottom = Math.max(0, Math.round(screen.cutoutBottom || 0));
  return right > left && bottom > top
    ? { left: left, top: top, right: right, bottom: bottom }
    : null;
}

// Horizontal clearance required by a rounded top corner at a particular y.
// Unlike uiHeaderTopInset(), this preserves usable lanes beside a center
// cutout for sparse chrome such as the launcher's status strip.
function uiTopCornerSideInset(env, edge, y) {
  if (isEmbedded(env)) return 0;
  var screen = env && env.screen ? env.screen : null;
  var suffix = edge === 'right' ? 'TopRight' : 'TopLeft';
  var radius = screen ? Math.max(0, Math.round(screen['cornerRadius' + suffix] || 0)) : 0;
  var inset = uiScreenSafeInset(env, edge);
  y = Math.max(0, Math.round(y || 0));
  if (radius > 0 && y < radius) {
    var dy = radius - y;
    var arc = radius - Math.sqrt(Math.max(0, radius * radius - dy * dy));
    inset = Math.max(inset, Math.ceil(arc));
  }
  return inset;
}

function uiBottomCornerRadius(env) {
  var screen = env && env.screen ? env.screen : null;
  var system = env && env.system ? env.system : null;
  var radius = screen ? Math.max(screen.cornerRadiusBottomLeft || 0,
                                 screen.cornerRadiusBottomRight || 0) : 0;
  if (radius > 0) return Math.round(radius);
  return (screen && screen.roundedCorners) || (system && system.roundedCorners)
    ? uiRoundedCornerSafeInset(env) : 0;
}

function uiTopCornerRadius(env) {
  var screen = env && env.screen ? env.screen : null;
  var system = env && env.system ? env.system : null;
  var radius = screen ? Math.max(screen.cornerRadiusTopLeft || 0,
                                 screen.cornerRadiusTopRight || 0) : 0;
  if (radius > 0) return Math.round(radius);
  return (screen && screen.roundedCorners) || (system && system.roundedCorners)
    ? uiRoundedCornerSafeInset(env) : 0;
}

// Full-width top chrome must start below both a center cutout and the point
// where rounded top corners finish. Embedded widgets use their parent's slot
// and therefore must not apply physical-screen geometry a second time.
function uiHeaderTopInset(env) {
  if (isEmbedded(env)) return 0;
  var base = uiTopCornerRadius(env);
  var cut = uiScreenCutout(env);
  if (cut) {
    // A top-of-screen header only has to clear the notch where its content
    // actually sits: the Back cluster (far left), the actions cluster (far
    // right) and the centered title. An off-center notch that misses all three
    // (e.g. the Minimal Phone's at x=97..154) needs no vertical drop at all, so
    // don't push the whole header down by the full cutout height.
    var w = (env.screen && env.screen.w) || env.w || 600;
    var hitsHeader = (cut.left < 96) ||               // Back cluster lane
                     (cut.right > w - 96) ||          // actions cluster lane
                     (cut.right > w * 0.30 && cut.left < w * 0.70);  // centered title lane
    if (hitsHeader) base = Math.max(base, cut.bottom);
    return base;
  }
  return Math.max(uiScreenSafeInset(env, 'top'), base);
}

function uiFooterBottomPad(env) {
  var edgePad = GAP;
  // Square screens should keep the pager's own top/bottom padding balanced.
  // Rounded-corner screens get extra clearance for fixed footer chrome.
  var cornerPad = Math.floor(uiBottomCornerRadius(env) * 0.33);
  return Math.max(edgePad, cornerPad, uiScreenSafeInset(env, 'bottom'));
}

function uiFooterHorizontalInset(env) {
  return Math.max(PAD, uiBottomCornerRadius(env),
                  uiScreenSafeInset(env, 'left'), uiScreenSafeInset(env, 'right'));
}

// ── Stipple / hatch fills ──
// fillStipple: fine 50% pixel grid — looks like a uniform gray on e-ink, distinct from solid black or white
function fillStipple(ctx, x, y, w, h) {
  for (var py = 0; py < h; py += 2) {
    var off = (py % 4 === 0) ? 0 : 1;
    for (var px = off; px < w; px += 2) {
      ctx.fillRect(x + px, y + py, 1, 1);
    }
  }
}

// fillHatch: diagonal lines, 4px spacing — distinct fill texture for ships, selected cells, etc.
function fillHatch(ctx, x, y, w, h) {
  for (var d = -h; d < w; d += 4) {
    var x1 = x + Math.max(0, d);
    var y1 = y + Math.max(0, -d);
    var len = Math.min(w - Math.max(0, d), h - Math.max(0, -d));
    ctx.drawLine(x1, y1, x1 + len, y1 + len);
  }
}

function _polyPointArray(poly) {
  if (!poly || poly.length < 6) return [];
  if (typeof poly[0] === 'number') {
    var out = [];
    for (var i = 0; i < poly.length - 1; i += 2) out.push({ x: poly[i], y: poly[i + 1] });
    return out;
  }
  return poly;
}

function _polyBounds(pts) {
  var b = { minX: pts[0].x, maxX: pts[0].x, minY: pts[0].y, maxY: pts[0].y };
  for (var i = 1; i < pts.length; i++) {
    if (pts[i].x < b.minX) b.minX = pts[i].x;
    if (pts[i].x > b.maxX) b.maxX = pts[i].x;
    if (pts[i].y < b.minY) b.minY = pts[i].y;
    if (pts[i].y > b.maxY) b.maxY = pts[i].y;
  }
  return b;
}

function _polyContainsPoint(x, y, pts) {
  var inside = false;
  for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    var xi = pts[i].x, yi = pts[i].y;
    var xj = pts[j].x, yj = pts[j].y;
    var hit = ((yi > y) !== (yj > y)) &&
      (x < (xj - xi) * (y - yi) / ((yj - yi) || 1) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

// fillPolygonStipple/fillPolygonHatch: polygon-clipped variants of the e-ink
// stipple/hatch fills above. `poly` may be flat [x1,y1,...] or {x,y} points.
// Optional opts.clip = {x,y,w,h} limits work to the visible viewport.
function fillPolygonStipple(ctx, poly, opts) {
  var pts = _polyPointArray(poly);
  if (pts.length < 3) return;
  opts = opts || {};
  var b = _polyBounds(pts);
  var clip = opts.clip;
  var minX = Math.floor(clip ? Math.max(b.minX, clip.x) : b.minX);
  var maxX = Math.ceil(clip ? Math.min(b.maxX, clip.x + clip.w) : b.maxX);
  var minY = Math.floor(clip ? Math.max(b.minY, clip.y) : b.minY);
  var maxY = Math.ceil(clip ? Math.min(b.maxY, clip.y + clip.h) : b.maxY);
  for (var y = minY; y <= maxY; y += 2) {
    var off = (Math.floor(y) % 4 === 0) ? 0 : 1;
    for (var x = minX + off; x <= maxX; x += 2) {
      if (_polyContainsPoint(x, y, pts)) ctx.fillRect(x, y, 1, 1);
    }
  }
}

function fillPolygonHatch(ctx, poly, opts) {
  var pts = _polyPointArray(poly);
  if (pts.length < 3) return;
  opts = opts || {};
  var b = _polyBounds(pts);
  var clip = opts.clip;
  var minX = Math.floor(clip ? Math.max(b.minX, clip.x) : b.minX);
  var maxX = Math.ceil(clip ? Math.min(b.maxX, clip.x + clip.w) : b.maxX);
  var minY = Math.floor(clip ? Math.max(b.minY, clip.y) : b.minY);
  var maxY = Math.ceil(clip ? Math.min(b.maxY, clip.y + clip.h) : b.maxY);
  var w = maxX - minX;
  var h = maxY - minY;
  var spacing = opts.spacing != null ? opts.spacing : 4;
  var sample = opts.sample != null ? opts.sample : 3;
  var lineWidth = opts.lineWidth != null ? opts.lineWidth : 1;
  ctx.setLineWidth(lineWidth);
  for (var d = -h; d < w; d += spacing) {
    var sx = minX + Math.max(0, d);
    var sy = minY + Math.max(0, -d);
    var len = Math.min(w - Math.max(0, d), h - Math.max(0, -d));
    if (len <= 0) continue;
    var runStart = null;
    var lastInside = null;
    for (var t = 0; t <= len; t += sample) {
      var x = sx + t;
      var y = sy + t;
      if (_polyContainsPoint(x, y, pts)) {
        if (!runStart) runStart = { x: x, y: y };
        lastInside = { x: x, y: y };
      } else if (runStart && lastInside) {
        ctx.drawLine(runStart.x, runStart.y, lastInside.x, lastInside.y);
        runStart = null;
        lastInside = null;
      }
    }
    if (runStart && lastInside) ctx.drawLine(runStart.x, runStart.y, lastInside.x, lastInside.y);
  }
  ctx.setLineWidth(1);
}

// ── Vector icon library ──
// drawIcon(ctx, name, x, y, w, h) — draws a geometric icon centered in the given rect
// Icons: back, close, plus, minus, prev, next, up, down, play, stop, pause, delete, search, skip_prev, skip_next
function drawIcon(ctx, name, x, y, w, h) {
  var cx = x + Math.floor(w / 2);
  var cy = y + Math.floor(h / 2);
  var s = Math.min(w, h);
  var r = Math.floor(s / 2);
  var t = Math.max(2, Math.floor(s / 8));
  // E-ink: 1px strokes disappear, and a 3px cap left big buttons' stroked
  // glyphs (back, chevrons, X, search) looking thin next to the filled ones.
  // Scale the stroke with size instead so weight stays consistent: ~2px at
  // header size (18px), ~5px on a 64px transport button.
  var lw = Math.max(2, Math.round(s / 12));
  ctx.setLineWidth(lw);
  // Chevrons/arrows are drawn as one arm mirrored onto the other so both
  // halves are pixel-identical. (The C thick-line routine truncates the two
  // oppositely-signed arm offsets asymmetrically, which left e.g. a back
  // chevron with a 19px top arm and a 17px bottom arm.)
  var ihw = lw / 2;
  function _seg(x1, y1, x2, y2) {
    var dx = x2 - x1, dy = y2 - y1, L = Math.sqrt(dx * dx + dy * dy) || 1;
    var nx = -dy / L * ihw, ny = dx / L * ihw;
    return [Math.round(x1 + nx), Math.round(y1 + ny), Math.round(x2 + nx), Math.round(y2 + ny),
            Math.round(x2 - nx), Math.round(y2 - ny), Math.round(x1 - nx), Math.round(y1 - ny)];
  }
  function _mirY(p, ay) { return [p[0], 2 * ay - p[1], p[2], 2 * ay - p[3], p[4], 2 * ay - p[5], p[6], 2 * ay - p[7]]; }
  function _mirX(p, ax) { return [2 * ax - p[0], p[1], 2 * ax - p[2], p[3], 2 * ax - p[4], p[5], 2 * ax - p[6], p[7]]; }

  if (name === 'back' || name === 'chevron_left' || name === 'chevron_right') {
    // Chevron: ONE mitered outline, not two arm quads + a round cap. The
    // quads overlapped at the apex and the cap stuck out past them, leaving
    // a lopsided blob on the point. The apex sits on a pixel-row centre
    // (cy + 0.5) so the centre-sampled fill is exactly symmetric top/bottom.
    var vy = Math.floor(r * 0.8), hx = Math.floor(r * 0.45);
    var ay = cy + 0.5, L = Math.sqrt(4 * hx * hx + vy * vy) || 1;
    var nx = vy / L * ihw, ny = 2 * hx / L * ihw;   // arm normal * half width
    var m = ihw * L / vy;                            // miter: apex x offset
    var d = name === 'chevron_right' ? -1 : 1;       // +1 points left
    var tx = cx + d * hx, px = cx - d * hx;
    ctx.fillPolygon([tx - d * nx, ay - vy - ny, px - d * m, ay, tx - d * nx, ay + vy + ny,
                     tx + d * nx, ay + vy - ny, px + d * m, ay, tx + d * nx, ay - vy + ny]);
  } else if (name === 'close' || name === 'delete') {
    // X cross
    var d = Math.floor(r * 0.5);
    ctx.drawLine(cx - d, cy - d, cx + d, cy + d);
    ctx.drawLine(cx + d, cy - d, cx - d, cy + d);
  } else if (name === 'plus') {
    // Bars at stroke weight so the cross matches the chevron/X glyphs.
    var d = Math.floor(r * 0.6), hw = Math.floor(lw / 2);
    ctx.fillRect(cx - d, cy - hw, d * 2, lw);
    ctx.fillRect(cx - hw, cy - d, lw, d * 2);
  } else if (name === 'minus') {
    var d = Math.floor(r * 0.6), hw = Math.floor(lw / 2);
    ctx.fillRect(cx - d, cy - hw, d * 2, lw);
  } else if (name === 'up' || name === 'down') {
    // Arrow: canonical UP left arm, mirrored across cx for the right half and
    // across cy for the down variant — so up and down are pixel-identical.
    var d = Math.floor(r * 0.5);
    var q = _seg(cx, cy - d, cx - d, cy + d);
    if (name === 'down') {
      ctx.fillPolygon(_mirY(q, cy)); ctx.fillPolygon(_mirY(_mirX(q, cx), cy));
      ctx.fillCircle(cx, cy + d, ihw);
    } else {
      ctx.fillPolygon(q); ctx.fillPolygon(_mirX(q, cx));
      ctx.fillCircle(cx, cy - d, ihw);
    }
  } else if (name === 'play') {
    // Right-pointing filled triangle
    var d = Math.floor(r * 0.55);
    var hw = Math.floor(d * 0.8);
    ctx.fillPolygon([cx - hw, cy - d, cx - hw, cy + d, cx + hw, cy]);
  } else if (name === 'stop') {
    var d = Math.floor(r * 0.45);
    ctx.fillRect(cx - d, cy - d, d * 2, d * 2);
  } else if (name === 'pause') {
    var d = Math.floor(r * 0.5);
    var bw = Math.max(2, Math.floor(r * 0.25));
    var gap = Math.floor(r * 0.2);
    ctx.fillRect(cx - gap - bw, cy - d, bw, d * 2);
    ctx.fillRect(cx + gap, cy - d, bw, d * 2);
  } else if (name === 'prev' || name === 'skip_prev') {
    // |<< — bar + two filled triangles (cassette-deck style)
    var d = Math.floor(r * 0.42);
    var tw = Math.floor(d * 1.1);
    var bw = Math.max(3, Math.floor(d * 0.3));
    var lx = cx - Math.floor((bw + 2 + tw * 2) / 2);
    ctx.fillRect(lx, cy - d, bw, d * 2);
    var t1 = lx + bw + 2;
    ctx.fillPolygon([t1 + tw, cy - d, t1 + tw, cy + d, t1, cy]);
    ctx.fillPolygon([t1 + tw * 2, cy - d, t1 + tw * 2, cy + d, t1 + tw, cy]);
  } else if (name === 'next' || name === 'skip_next') {
    // >>| — two filled triangles + bar (cassette-deck style)
    var d = Math.floor(r * 0.42);
    var tw = Math.floor(d * 1.1);
    var bw = Math.max(3, Math.floor(d * 0.3));
    var rx = cx + Math.floor((bw + 2 + tw * 2) / 2);
    ctx.fillRect(rx - bw, cy - d, bw, d * 2);
    var t1 = rx - bw - 2;
    ctx.fillPolygon([t1 - tw, cy - d, t1 - tw, cy + d, t1, cy]);
    ctx.fillPolygon([t1 - tw * 2, cy - d, t1 - tw * 2, cy + d, t1 - tw, cy]);
  } else if (name === 'search') {
    var lr = Math.floor(r * 0.4);
    ctx.drawCircle(cx - Math.floor(r * 0.1), cy - Math.floor(r * 0.1), lr);
    var hx = cx - Math.floor(r * 0.1) + Math.floor(lr * 0.7);
    var hy = cy - Math.floor(r * 0.1) + Math.floor(lr * 0.7);
    ctx.drawLine(hx, hy, hx + Math.floor(r * 0.4), hy + Math.floor(r * 0.4));
  } else if (name === 'menu') {
    // hamburger — three stacked bars
    var bw = Math.floor(r * 0.7);
    var bh = Math.max(2, Math.floor(s / 10));
    var bgap = Math.floor(r * 0.42);
    for (var mb = -1; mb <= 1; mb++) {
      ctx.fillRect(cx - bw, cy + mb * bgap - Math.floor(bh / 2), bw * 2, bh);
    }
  }
  ctx.setLineWidth(1);
}

// ── Touch helpers (widget-local coordinates) ──

// The rect a tap on (x, y, w, h) is taken from, grown to the minimum touch
// size the way drawButton does: for a ui node's hit area.
function uiTouchRect(env, x, y, w, h, opts) { return _touchRect(env, x, y, w, h, opts); }

function _touchRect(env, x, y, w, h, opts) {
  opts = opts || {};
  if (opts.exact) return { x: x, y: y, w: w, h: h };
  var min = opts.minTouch != null ? opts.minTouch : uiMinTouchPx(env);
  if (w < min) {
    var dx = Math.floor((min - w) / 2);
    x -= dx;
    w = min;
  }
  if (h < min) {
    var dy = Math.floor((min - h) / 2);
    y -= dy;
    h = min;
  }
  if (env && env.w > 0) {
    if (x < 0) x = 0;
    if (x + w > env.w) x = Math.max(0, env.w - w);
  }
  if (env && env.h > 0) {
    if (y < 0) y = 0;
    if (y + h > env.h) y = Math.max(0, env.h - h);
  }
  return { x: x, y: y, w: w, h: h };
}

// Coordinates are widget-local, exactly like every drawing call. env.hitZone
// applies the widget's draw offset itself, on every host
// (engine/input.c js_env_hit_zone), so there
// is nothing to add here.
//
// This used to add an env.params._hitOffsetX/Y that embedders (modal_host,
// the terminal's inline widgets, pager) passed alongside the SAME x/y they
// gave env.render -- so every zone was offset twice and landed one slot below
// the button it belonged to. Taps still mostly worked, which is why it
// survived: drawButton also hit-tests geometrically via tapped(), and that
// path is single-offset and correct. The zone list was wrong all along,
// visible only as phantom targets over whatever sat below the widget, and as
// three separate local workarounds (pager arrows, map controls, and the
// terminal's inline row). Addressed delivery made it matter for real: a zone
// in the wrong place addresses the wrong widget.
function registerHitZone(env, x, y, w, h, id, opts) {
  if (!env || !id) return;
  var r = _touchRect(env, x, y, w, h, opts);
  env.hitZone(r.x, r.y, r.w, r.h, id);
}

// tapped(env, x, y, w, h) — true if a tap landed inside this rect this frame
function tapped(env, x, y, w, h) {
  var t = env.input.touch;
  if (!t.active || t.type !== 'tap') return false;   // a long press is not a tap
  return t.x >= x && t.x < x + w && t.y >= y && t.y < y + h;
}

// pressing(env, x, y, w, h) — true if finger is currently held inside this rect
// and has not turned into a drag or swipe (a swipe across a list must not
// paint the row it started on pressed).
function pressing(env, x, y, w, h) {
  var t = env.input.touch;
  if (!t.down || _fingerDragging()) return false;
  return t.downX >= x && t.downX < x + w && t.downY >= y && t.downY < y + h;
}

function _fingerDragging() {
  if (typeof __runtime === 'undefined' || !__runtime.finger) return false;
  var f = __runtime.finger();
  return !!(f && f.drag);
}

// pressedId(env, id): the finger still down landed on zone `id`. The press
// pulse pressing() reads is cleared by the Android host before the frame it
// should show up in (js_render resets env.input), so a held button never
// inverted there; the input kernel's finger is the reliable "still held"
// signal, and its zone id needs no widget-to-screen offset.
function pressedId(env, id) {
  if (!id || typeof __runtime === 'undefined' || !__runtime.finger) return false;
  var f = __runtime.finger(), inp = env && env.input;
  if (!f || f.hit !== id || f.drag) return false;
  return !(inp && inp.drag && inp.drag.active);
}

// drawIconButton: like drawButton but with a vector icon instead of text
function drawIconButton(ctx, env, icon, x, y, w, h, id, opts) {
  var isPressed = pressing(env, x, y, w, h) || pressedId(env, id);
  var filled = opts && opts.filled;
  var show = filled ? !isPressed : isPressed;

  if (show) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.bg);
  } else if (!(opts && opts.ghost)) {
    ctx.setLineWidth(uiControlStroke(env));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }
  drawIcon(ctx, icon, x, y, w, h);
  if (show) ctx.setColor(THEME.ink);
  registerHitZone(env, x, y, w, h, id);
  return (id && env.input.hit === id) || tapped(env, x, y, w, h);
}

function centerText(ctx, text, y, w) {
  var m = ctx.measureText(text);
  ctx.fillText(text, Math.floor((w - m.width) / 2), y);
  return m;
}

function rightText(ctx, text, y, w) {
  var m = ctx.measureText(text);
  ctx.fillText(text, w - m.width - PAD, y);
  return m;
}

// Centered block of text, spaced by MEASURED line height.
//
// The native layer scales PAD/GAP/FONT by dpi/160 (apply_stdlib_scale in engine/modules.c), so on
// the 420dpi phone FONT.body is 47px while a hand-written `y + 32` next line is
// still 32px -- every two-line empty state written that way collides there and
// looks fine on the 210dpi e-ink. Pass a string to wrap it to `w` first.
// Returns the y just below the block.
function centerLines(ctx, lines, y, w, opts) {
  opts = opts || {};
  var gap = opts.gap != null ? opts.gap : Math.max(2, Math.round(GAP / 2));
  if (typeof lines === 'string') lines = wrapText(ctx, lines, opts.maxW || (w - PAD * 2));
  for (var i = 0; i < lines.length; i++) {
    var m = centerText(ctx, lines[i], y, w);
    y += m.height + gap;
  }
  return y;
}

// ── Normal vs Dev mode (docs/security-modes.md) ───────────────────────────
// devMode(env): the code tree is the editable /sdcard one and dev tools are on.
// Hosts without modes (Kindle, iOS, older builds) leave env.system.devMode
// unset: that counts as Dev, the behaviour they always had.
function devMode(env) {
  var s = env && env.system;
  return !s || s.devMode !== false;
}

// ── Host feature gates ─────────────────────────────────────────────────────
// env.capabilities is ABSENT on the Android reference runtime (assume every
// feature is there) and present on ports like the Kindle runner. Feature-detect
// against it; never branch on env.system.platform.
function hostSupports(env, key) {
  var caps = env && env.capabilities;
  if (!caps) return true;
  return caps[key] !== false;
}

// Whether to log user content: typed keys, clipboard text, a typed answer.
// Off by default -- logcat is readable by anything with adb or a bug report.
// On when the host sets env.system.verboseLogs (berrry_verbose_logs: the
// BERRRY_VERBOSE_LOGS / debug.vibe.term_log switch, in either mode), or the
// shared settings file has "verboseLogs": true. Call it only on the
// path that is about to log: the settings check reads a file.
function verboseLogs(env) {
  var sys = env && env.system;
  if (sys && sys.verboseLogs === true) return true;
  var set = typeof readSharedSettings === 'function' ? readSharedSettings(env) : null;
  return !!(set && set.verboseLogs === true);
}

// The finger that is down right now, or null: {hit, x, y, x0, y0, t0, id}
// (hit = the zone it landed on, id = its gesture id). For controls that act
// while held -- a game pad repeats an arrow until the finger lifts. onInput
// only hears about a finger when it moves or lifts, so read this from render
// (a timer keeps render running while a key is held). On a host without the
// input kernel, render-time press feedback stands in.
function fingerDown(env) {
  if (typeof __runtime !== 'undefined' && __runtime.finger) return __runtime.finger();
  var inp = env && env.input, t = inp && inp.touch;
  if (!inp || !inp.pressed || !t || !(t.down || t.active)) return null;
  return { hit: inp.pressed, x: t.x | 0, y: t.y | 0, x0: t.downX | 0, y0: t.downY | 0,
           t0: 0, id: t.gestureId | 0 };
}

// Opt-in tap gestures (the input kernel recognises them; nothing is delayed
// for them). Feed it every onInput event, pinches included; it returns
//   {kind: 'doubletap', x, y}  on the second of two quick taps on one spot
//                              (both also arrive as ordinary taps: the
//                              first one is NOT held back), or
//   {kind: 'twotap', x, y}     on the end event of a pinch that was two
//                              fingers tapping together (no spread, no move),
// else null. x, y are where the event says (touch, or the pinch midpoint).
function tapGesture(env, ev) {
  var rt = typeof __runtime !== 'undefined' ? __runtime : null;
  if (!ev || !rt) return null;
  if (ev.kind === 'pinch' && ev.pinch && rt.pinchTap) {
    var p = ev.pinch, ph = p.began ? 0 : p.cancelled ? 3 : p.ended ? 2 : 1;
    return rt.pinchTap(ph, +p.scale || 1, p.x | 0, p.y | 0, Date.now()) ? { kind: 'twotap', x: p.x | 0, y: p.y | 0 } : null;
  }
  var t = ev.touch;
  if (ev.kind === 'tap' && t && rt.doubleTap && t.gestureId && rt.doubleTap() === t.gestureId)
    return { kind: 'doubletap', x: t.x | 0, y: t.y | 0 };
  return null;
}

// True only where the Android JNI bridge really exists. Guard every env.jni.*
// call site with this -- on the Kindle env.jni is undefined and touching it
// throws inside init/render/timers, which reads as "the app crashed".
function hasJni(env, key) {
  return !!(env && env.jni) && hostSupports(env, 'androidJni') &&
         (!key || hostSupports(env, key));
}

// Full-screen "this host cannot run this app" state. Back keeps working.
// Call it INSTEAD of the app's normal render, from an early return.
function drawUnavailable(ctx, env, title, reason, heading) {
  ctx.clear(THEME.bg);
  ctx.setColor(THEME.ink);
  var y = drawHeader(ctx, env, title);
  var w = env.w;
  y += Math.max(PAD * 2, Math.floor((env.h - y) * 0.25));
  ctx.setFont(FONT.heading);
  y = centerLines(ctx, heading || 'Needs Android', y, w);
  y += GAP * 2;
  ctx.setFont(FONT.body);
  centerLines(ctx, reason || 'Not available on this device.', y, w,
              { maxW: w - PAD * 4, gap: GAP });
}

// First-run empty state: a heading, one sentence saying what the app does and
// how the first item gets in, and (optionally) the primary action as a big
// button. Use it INSTEAD of a lone "No X" line -- a fresh install opens a dozen
// apps that all say "No data", and the user cannot tell a broken screen from an
// empty one. Draws from `y` (just under the header) to the bottom of the
// widget; the block sits in the upper third so an overlay keyboard, if the host
// shows one, does not cover it. Sizes come from FONT/PAD/GAP (dpi-scaled) and
// env.w, so the same call lays out at 600x800, 1084x2412 and 1236x1648.
//
//   drawEmptyState(ctx, env, y, {
//     title: 'No recipes yet',
//     body: 'Recipes are JSON cards in vibe/data/recipes/.',
//     action: { label: 'Open Terminal', id: 'empty_action' },   // optional
//     hint: '/mnt/us/pictures'                                    // optional, small
//   })
//
// The action is a plain drawButton hitZone: handle `id` in onInput. Returns the
// y just below the block.
function drawEmptyState(ctx, env, y, opts) {
  opts = opts || {};
  var W = env.w, H = env.h;
  var maxW = Math.min(W - PAD * 4, uiSize(520, env, { min: 200, max: 900 }));
  var wrapW = Math.max(120, Math.min(maxW, W - PAD * 4));
  ctx.setColor(THEME.ink);

  // Measure first so the whole block can be placed as one unit.
  ctx.setFont(FONT.heading);
  var titleLines = wrapText(ctx, opts.title || 'Nothing here yet', wrapW);
  var titleH = ctx.measureText('Mg').height;
  ctx.setFont(FONT.body);
  var bodyLines = opts.body ? wrapText(ctx, opts.body, wrapW) : [];
  var bodyH = ctx.measureText('Mg').height;
  var btnH = opts.action ? uiTouchSize(env, 56, { min: 56, max: 104 }) : 0;
  ctx.setFont(FONT.small);
  var hintLines = opts.hint ? wrapText(ctx, opts.hint, wrapW) : [];
  var hintH = ctx.measureText('Mg').height;

  var lineGap = Math.max(2, Math.round(GAP / 2));
  var blockH = titleLines.length * (titleH + lineGap)
    + (bodyLines.length ? GAP + bodyLines.length * (bodyH + lineGap) : 0)
    + (btnH ? PAD + btnH : 0)
    + (hintLines.length ? PAD + hintLines.length * (hintH + lineGap) : 0);

  var room = H - y;
  var top = y + Math.max(PAD * 2, Math.min(Math.floor(room * 0.2), Math.floor((room - blockH) / 2)));
  var cy = top;

  ctx.setFont(FONT.heading);
  cy = centerLines(ctx, titleLines, cy, W, { gap: lineGap });
  if (bodyLines.length) {
    cy += GAP;
    ctx.setFont(FONT.body);
    cy = centerLines(ctx, bodyLines, cy, W, { gap: lineGap });
  }
  if (opts.action) {
    cy += PAD;
    ctx.setFont(FONT.body);
    var label = opts.action.label || 'Start';
    var btnW = Math.max(buttonWidth(ctx, label) + PAD * 2, uiTouchSize(env, 220, { min: 220, max: 480 }));
    btnW = Math.min(btnW, W - PAD * 2);
    var bx = Math.floor((W - btnW) / 2);
    drawButton(ctx, env, label, bx, cy, btnW, btnH, opts.action.id || 'empty_action', { filled: true });
    cy += btnH;
  }
  if (hintLines.length) {
    cy += PAD;
    ctx.setFont(FONT.small);
    cy = centerLines(ctx, hintLines, cy, W, { gap: lineGap });
  }
  ctx.setColor(THEME.ink);
  return cy;
}

var _backZone = { x: 0, y: 0, w: 120, h: 48 };

function _updateBackZone(env) {
  // Zone covers the visible back icon+label with generous slop for big touch targets.
  // Sized from scaled stdlib constants so it grows on high-dpi displays.
  var iconSz = uiIconSize(env, FONT.back, { min: FONT.back, max: Math.round(FONT.back * 1.8), px: true });
  _backZone.x = 0;
  _backZone.y = uiHeaderTopInset(env);
  _backZone.w = Math.max(120, PAD * 2 + iconSz * 4);
  _backZone.h = Math.max(48, PAD + iconSz + GAP, uiMinTouchPx(env));
}

// True when the widget is rendered into a slot smaller than full-screen
// (e.g. embedded inside another widget). Use to skip back-button chrome
// and switch to a compact layout. Prefer the explicit env.embedded flag
// set by parents via env.render({embedded:true}); fall back to a size
// heuristic for parents that haven't opted in yet.
function isEmbedded(env) {
  return !!env.embedded;
}

// ── Navigate-for-result: startActivityForResult-style flow over the nav stack ──
// Lets a screen push another screen as a separate widget and get a value back,
// instead of hand-rolling an in-widget s.mode state machine. Built on the nav
// stack + cacheShared (navigate's own params are size-limited, so the value
// rides in cacheShared, keyed by a caller-chosen token).
//
//   caller:  navigateForResult(env, 'app.foo@full', {seed:1}, 'pick')
//   child:   returnResult(env, env.params._resultToken, {lat, lon})   // pops
//   caller:  var r = takeResult(env, 'pick')  // each render; null until picked
//
// The child reads its token from env.params._resultToken and need not know the
// caller. Back without returnResult() just pops with no result (takeResult null).
function navigateForResult(env, spec, params, token) {
  var p = {};
  if (params) for (var k in params) p[k] = params[k];
  p._resultToken = token;
  env.cacheShared('_result:' + token, null);  // clear any stale value
  env.navigate(spec.indexOf('(') >= 0 ? spec : spec + '()', p);
}

function returnResult(env, token, value) {
  if (token) env.cacheShared('_result:' + token, { v: value });
  env.back();
}

// Read + consume the result for `token` (null if none yet). Idempotent: once
// taken it's cleared, so calling it every render is safe.
function takeResult(env, token) {
  var box = env.cacheShared && env.cacheShared('_result:' + token);
  if (!box) return null;
  env.cacheShared('_result:' + token, null);
  return box.v;
}

// ── Embedded widget result: child emits intent, embedder chooses delivery ──
// This is the inline-widget equivalent of navigate-for-result. The child does
// not need to know whether it is embedded in a terminal, app, pager, or modal.
//
//   embedder: params._embedId = 'terminal:3:12'
//   child:    emitEmbedResult(env, {type:'submit', value:'Tokyo'})
//   embedder: var r = takeEmbedResult(env, embedId)
//
// Transport is cacheShared because env.render() has no synchronous return path.
function emitEmbedResult(env, result) {
  var id = env.params && env.params._embedId;
  if (!id || !env.cacheShared) return false;
  if (!result || typeof result !== 'object') result = { type: 'submit', value: result };
  else if (!result.type) result.type = 'submit';
  env.cacheShared('_embedResult:' + id, { v: result });
  return true;
}

function takeEmbedResult(env, id) {
  if (!id || !env.cacheShared) return null;
  var box = env.cacheShared('_embedResult:' + id);
  if (!box) return null;
  env.cacheShared('_embedResult:' + id, null);
  return box.v;
}

// An embed result as one line of PTY input: control characters (C0 incl. \r
// and \n, DEL, C1) are stripped so an answer -- which can come from params
// printed by whatever is running in the terminal -- can never smuggle a second
// command line or an escape sequence. The one trailing \r submits it.
function termReplyLine(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

// The single path every terminal embedder (inline widgets, modal_host) uses
// to hand a child's result to its PTY. result: what takeEmbedResult returned.
function writeEmbedReply(env, result, tab) {
  if (!result || tab == null || !env.termWrite) return false;
  var value = result.value != null ? result.value : result;
  env.termWrite(termReplyLine(value) + '\r', tab);
  return true;
}

// Keyboard focus is RUNTIME-OWNED (step 6). Nothing in JS publishes it, routes
// it or has to remember to clear it: a tap moves focus to whoever owns the zone
// under it, keys go to the focused widget instead of the nav top, and focus
// evaporates on its own the first frame its owner stops rendering. A host that
// appears with its child already open (modal_host) seeds it with
// env.render(spec, {focus: true}).
//
// Widgets ask this only to DRAW -- a caret, a highlight. Delivery is not their
// problem: an onInput that receives a key may assume the key was meant for it.
// This replaces publishEmbedFocus/hasEmbedFocus, which passed an _embedId
// through cacheShared, and before that a _focused param -- params are the
// child's identity, so a focus flag in them renamed the widget the instant
// focus moved and the very tap that moved it was delivered to an owner that no
// longer existed.
function hasFocus(env) {
  return env && env.hasFocus ? !!env.hasFocus() : true;
}

// editShortcutInput(input) -> input, with a Ctrl chord renamed to the editing
// key text fields handle: Ctrl+V/C/X/A/Z/Y -> Paste/Copy/Cut/SelectAll/Undo/
// Redo. Ctrl is right-shift on the Minimal Phone, the overlay keyboard's Ctrl
// (hit 'kbd:ctrl-v'), or Cmd. Ctrl+. types '/', which the Minimal Phone
// keyboard lacks (same chord as in Terminal). The soft-keyboard bar's Ctrl
// latch (Android) commits the control byte instead (Ctrl+V = '\x16'), which
// maps back to its letter for the shortcuts above. Any other chord comes back
// with key null and no text, so a field never types the bare letter of a chord.
var _EDIT_SHORTCUTS = { v: 'Paste', c: 'Copy', x: 'Cut', a: 'SelectAll', z: 'Undo', y: 'Redo' };
var _CHORD_CHARS = { '.': '/' };
function editShortcutInput(input) {
  if (!input) return input;
  var chord = input.hit && input.hit.indexOf('kbd:ctrl-') === 0 ? input.hit.slice(9) : null;
  if (!chord && (input.ctrl || input.command) && input.key && input.key.length === 1) chord = input.key;
  if (!chord && input.text && input.text.length === 1) {
    var letter = String.fromCharCode(input.text.charCodeAt(0) + 96);
    if (input.text.charCodeAt(0) < 27 && _EDIT_SHORTCUTS[letter]) chord = letter;
  }
  if (!chord) return input;
  var ch = _CHORD_CHARS[chord];
  if (ch) return Object.assign({}, input, { key: ch, text: ch, rawText: ch, ctrl: false, command: false });
  return Object.assign({}, input, { key: _EDIT_SHORTCUTS[chord.toLowerCase()] || null, text: '', rawText: '' });
}

// drawHeader(ctx, env, title, opts) — the canonical navbar: Back + centered
// title + rule. Returns the content-top y. opts.subtitle draws a small centered
// line under the title, inside the header band (above the rule) so it adds no
// extra row below. opts.actions = [{label, id, filled,
// ghost}, ...] renders compact right-side buttons inside the header band; pass
// {icon, id} instead of {label} for a square vector-icon button (e.g. a 'menu'
// hamburger for overflow). Buttons are laid
// out right-to-left in array order; read taps via env.input.hit === act.id
// (drawHeader registers each hitZone). opts.action (singular) is accepted as a
// shorthand for a one-element actions array. The title centers in the free
// band between Back and the actions (truncating to fit) so it never collides.
// opts.titleReserveOnly suppresses its pixels while preserving layout;
// opts.titleSlot receives the resolved {x,y,w,h,text} for retained chrome.
// This is the one place Back chrome lives — don't hand-roll back buttons.
// The y drawHeader returns, without drawing: for layout(), which runs before
// render and has no ctx. Keep in step with drawHeader below.
function uiHeaderHeight(env, opts) {
  if (isEmbedded(env)) return PAD;
  var y = uiHeaderTopInset(env) + PAD - 4 + FONT.back + 14;
  if (opts && opts.subtitle) y += FONT.small + 2;
  return y + GAP + uiPx(env, 2) + RULE + GAP * 2;
}

// A text measurer for code that has no ctx in hand: layout(), which runs
// before render. M.font(size, face) then M.measure(text); M.ctx is a
// ctx-shaped object for helpers that take one (truncateText). Measures with
// the widget's own ctx (env._ctx, save/restore around every call, so render
// starts from the state it expects); without one it estimates, wide enough
// that a reserved slot is never short.
function _uiMeasurer(env, ctx) {
  var c = ctx || (env && env._ctx) || null, size = FONT.body, face;
  var M = {
    font: function(s, f) { size = s; face = f; if (ctx) ctx.setFont(s, f); },
    measure: function(text) {
      text = String(text == null ? '' : text);
      if (ctx) return ctx.measureText(text);
      if (c && c.measureText) {
        c.save(); c.setFont(size, face);
        var m = c.measureText(text);
        c.restore();
        return m;
      }
      return { width: Math.ceil(text.length * size * 0.62), height: Math.round(size * 1.25),
               ascent: size, descent: Math.round(size * 0.25) };
    }
  };
  M.ctx = { measureText: M.measure };
  return M;
}

// uiMeasureText(env, text, size, font) -> {width, height, ascent, descent}:
// ctx.measureText for layout(). See _uiMeasurer.
function uiMeasureText(env, text, size, font) {
  var M = _uiMeasurer(env);
  M.font(size == null ? FONT.body : size, font);
  return M.measure(text);
}

// drawHeader's geometry, shared by drawHeader (which draws it), uiHeaderSlots
// and ui.header (which lay it out without a ctx). M from _uiMeasurer. Every
// number here is the one drawHeader has always drawn at.
function _uiHeaderGeom(env, title, opts, M) {
  var W = env.w;
  var g = { W: W, rowY: uiHeaderTopInset(env) + PAD - 4, rowH: FONT.back + 14 };
  _updateBackZone(env);
  g.back = { x: _backZone.x, y: _backZone.y, w: _backZone.w, h: _backZone.h };
  M.font(FONT.back);
  var backTm = M.measure('Back');
  g.iconSz = uiIconSize(env, FONT.back, { min: FONT.back, max: Math.round(FONT.back * 1.8), px: true });
  g.backTextX = PAD + g.iconSz + Math.floor(GAP / 2);
  g.backTextY = g.rowY + Math.floor((g.rowH - backTm.height) / 2);
  g.backIconY = g.rowY + Math.floor((g.rowH - g.iconSz) / 2);
  g.backRight = g.backTextX + backTm.width;

  // Right-side actions, right to left, inside the header band.
  var actions = (opts && opts.actions) || (opts && opts.action ? [opts.action] : null);
  var actionsLeft = W - PAD;
  g.hasActions = !!actions;
  g.actions = [];
  if (actions) {
    var ah = g.rowH, ay = g.rowY, apadx = 12, ar = W - PAD;
    for (var ai = 0; ai < actions.length; ai++) {
      var act = actions[ai];
      if (!act) continue;
      M.font(FONT.back);
      var am = null, aw;
      if (act.icon) aw = ah;
      else { am = M.measure(act.label); aw = Math.ceil(am.width) + apadx * 2; }
      var ax = ar - aw;
      g.actions.push({ act: act, id: act.id || null, x: ax, y: ay, w: aw, h: ah,
                       textX: ax + apadx, textY: am ? ay + Math.floor((ah - am.height) / 2) : ay });
      ar = ax - GAP;
      actionsLeft = ax;
    }
  }
  g.actionsLeft = actionsLeft;

  if (opts && opts.tabs) {
    var tyo = uiPx(env, 4), tx0 = g.backRight + GAP * 3;
    g.tabs = { x: tx0, y: g.rowY - tyo, w: actionsLeft - (actions ? GAP : 0) - tx0, h: g.rowH + tyo * 2 };
    title = null;
  }

  // Title: centered across the full width, or within the free band between
  // Back and the actions (truncated) when they would collide.
  M.font(FONT.title, 'bold');
  if (title == null) title = '';
  title = String(title);
  var ttm = M.measure(title);
  var titleY = g.rowY + Math.floor((g.rowH - ttm.height) / 2);
  var fullTx = Math.floor((W - ttm.width) / 2);
  var bandL = g.backRight + GAP, bandR = actionsLeft - GAP, bandW = bandR - bandL;
  var titleText = title, titleX = fullTx;
  if (actions || fullTx < bandL || fullTx + ttm.width > bandR) {
    var fitted = truncateText(M.ctx, title, bandW);
    var ftm = M.measure(fitted);
    var tx = bandL + Math.floor((bandW - ftm.width) / 2);
    if (tx < bandL) tx = bandL;
    titleText = fitted;
    titleX = tx;
  }
  var titleMetric = M.measure(titleText);
  g.title = { x: titleX, y: titleY, w: titleMetric.width, h: titleMetric.height, text: titleText };
  var y = g.rowY + g.rowH;
  if (opts && opts.subtitle) {
    M.font(FONT.small);
    var subt = truncateText(M.ctx, opts.subtitle, W - PAD * 2);
    var subm = M.measure(subt);
    g.subtitle = { x: Math.floor((W - subm.width) / 2), y: y, w: subm.width, h: subm.height, text: subt };
    y += FONT.small + 2;
  }
  y += GAP + uiPx(env, 2);
  g.ruleY = y;
  g.top = y + RULE + GAP * 2;
  return g;
}

// uiHeaderSlots(env, title, opts) -> where drawHeader puts everything, for
// layout code: {back, title, actions:[{id,x,y,w,h}], subtitle, rule, top}.
// back is the 'back_btn' zone; top is what drawHeader returns. Embedded: no
// header, top = PAD.
function uiHeaderSlots(env, title, opts) {
  if (isEmbedded(env)) return { back: null, title: null, actions: [], subtitle: null, rule: null, top: PAD };
  var g = _uiHeaderGeom(env, title, opts, _uiMeasurer(env));
  return {
    back: g.back, title: g.title, subtitle: g.subtitle || null, tabs: g.tabs || null,
    actions: g.actions.map(function(a) { return { id: a.id, x: a.x, y: a.y, w: a.w, h: a.h }; }),
    rule: { x: PAD, y: g.ruleY, w: g.W - PAD * 2, h: RULE }, row: { y: g.rowY, h: g.rowH }, top: g.top
  };
}

// Every full screen needs a visible way out: an iPad or a Kindle has no Back
// key, and a game that draws no header left no way to quit. A nav-top app
// screen that registered no Back of its own (back_btn or _nav_back: a frame
// zone, or a hit in its layout() tree) gets a floating Back key in the
// header's Back corner. Two paths: a layout() tree gets it as one more card
// (_reconcileLayerTree), so it sits above the tree's layers; a plain render
// gets it drawn after the frame (the engine calls __berrryBackFallback).
// `backFallback: false` in module.exports opts a root-like screen out.
// tools/audit-back.sh lists the apps that still lean on it.
// A standalone app (docs/standalone-apps.md) is its own root: nothing sits
// under it on the nav stack, so its Back keys are not drawn.
function atStandaloneRoot(env) {
  var sys = env.system || {};
  if (!sys.standalone || !sys.appRoot) return false;
  var strip = function (x) { return String(x || '').replace(/\(\)$/, ''); };
  return strip(env.spec) === strip(sys.appRoot);
}

var _backFallbackLogged = {};
function _backFallbackWanted(env, mod) {
  if (isEmbedded(env)) return false;
  var spec = String(env.spec || '');
  if (spec.indexOf('app.') !== 0 || spec.indexOf('app.home.launcher@') === 0) return false;
  if (mod && mod.backFallback === false) return false;
  // A standalone app's own root: Back there goes nowhere, so no key.
  if (atStandaloneRoot(env)) return false;
  // Once per spec and context: the line tools/audit-back.sh looks for.
  if (!_backFallbackLogged[spec]) { _backFallbackLogged[spec] = true; env.log('back fallback: ' + spec); }
  return true;
}

// The key's square and its 72px target, widget coordinates.
function _backFallbackGeom(env, ctx) {
  var g = _uiHeaderGeom(env, '', null, _uiMeasurer(env, ctx));
  var sz = Math.max(g.rowH, g.iconSz + GAP * 2), x = PAD - GAP, y = g.rowY - Math.floor((sz - g.rowH) / 2);
  var t = Math.max(sz, 72, uiMinTouchPx(env));
  return { x: x, y: y, sz: sz, icon: g.iconSz,
           tx: Math.max(0, x - Math.floor((t - sz) / 2)), ty: Math.max(0, y - Math.floor((t - sz) / 2)), t: t };
}

function _drawBackFallback(ctx, env, k) {
  var on = pressing(env, k.x, k.y, k.sz, k.sz);
  ctx.setColor(on ? THEME.ink : THEME.bg);
  ctx.fillRect(k.x, k.y, k.sz, k.sz);
  ctx.setColor(on ? THEME.bg : THEME.ink);
  ctx.setLineWidth(RULE);
  ctx.strokeRect(k.x, k.y, k.sz, k.sz);
  ctx.setLineWidth(1);
  var o = Math.floor((k.sz - k.icon) / 2);
  drawIcon(ctx, 'back', k.x + o, k.y + o, k.icon, k.icon);
  ctx.setColor(THEME.ink);
  env.hitZone(k.tx, k.ty, k.t, k.t, '_nav_back');
}

// The layout() path: a card over the tree, its zone a layer hit.
function _backFallbackNode(env) {
  var k = _backFallbackGeom(env, null);
  return ui.canvas({
    key: 'key', x: 0, y: 0, w: k.tx + k.t, h: k.ty + k.t, z: 1000, origin: 'widget', zones: true,
    deps: [k.x, k.y, k.sz, k.t], transition: _UI_CUT,
    draw: function (c) { _drawBackFallback(c, env, k); }
  }).enter({ opacity: 1, scale: 1 });
}

// Collect foreground transitions for Home's persistent recents strip. The
// shared cache carries visits across a hot reload before Home consumes them.
var _foregroundSpec = '';
function recordForegroundApp(env, spec) {
  if (isEmbedded(env) || !env.cacheShared) return;
  spec = String(spec || '').replace(/@full(?:\(\))?$/, '@full()');
  if (spec === _foregroundSpec) return;
  _foregroundSpec = spec;
  if (!spec || spec.indexOf('app.home.launcher@') === 0) return;
  var visits = env.cacheShared('_foregroundVisits') || {};
  // Keep insertion order correct even when two transitions share a timestamp.
  delete visits[spec];
  visits[spec] = Date.now();
  env.cacheShared('_foregroundVisits', visits);
}

// The plain-render path, called by the engine after the nav top rendered.
function __berrryBackFallback(ctx, env, hasBack, mod) {
  // The modal host reports its displayed app from render().
  if (!mod || mod.name !== 'app.modal_host') recordForegroundApp(env, env.spec);
  var owner = _uiOwner(env), was = _uiBackFrame[owner];
  // An opted-out screen counts as having its Back, for the layout() path too.
  if (mod && mod.backFallback === false) hasBack = true;
  _uiBackFrame[owner] = !!hasBack;
  // A layout() screen gets the key as a card on its next reconcile: make
  // sure there is one, an idle screen would never draw again.
  if (!hasBack && was !== false && owner in _uiBackLayer && !_uiBackLayer[owner]) env.timeout(16);
  if (hasBack || _uiBackLayer[owner] || !_backFallbackWanted(env, mod)) return;
  ctx.unclip();
  ctx.resetTransform();
  ctx.setAlpha(1);
  _drawBackFallback(ctx, env, _backFallbackGeom(env, ctx));
}

// uiHeaderActionZone(env, rect) -> the touch target for a header action
// drawn at rect. The key is one text row tall (FONT.back + 14: 61 px, under
// 4 mm at 420 dpi); its target is the whole header band, like Back's, and at
// least the physical touch minimum (uiMinTouchPx) wide. Only the zone grows,
// never the pixels. Hand-built headers (weather, gallery) use it too.
function uiHeaderActionZone(env, a) {
  _updateBackZone(env);
  var bz = _backZone, W = env.w;
  var zy = Math.min(a.y, bz.y), zh = Math.max(a.y + a.h, bz.y + bz.h) - zy;
  var zw = Math.max(a.w, uiMinTouchPx(env)), zx = a.x - Math.floor((zw - a.w) / 2);
  if (zx + zw > W) zx = W - zw;
  return { x: zx, y: zy, w: zw, h: zh };
}

function drawHeader(ctx, env, title, opts) {
  if (isEmbedded(env)) return PAD;
  // The top-of-stack full screen owns the recents card identity.
  setAppTask(env, title);
  var g = _uiHeaderGeom(env, title, opts, _uiMeasurer(env, ctx));
  var bz = g.back;
  // Register the back chevron as a REAL zone, not just a rect backPressed()
  // hit-tests in JS. The runtime pops the nav stack for any unclaimed Back, and
  // it can only recognise one by id — a geometric-only back button is invisible
  // to it, so tapping it would do nothing at all. Registered first, so a widget
  // that puts its own zone over this corner still wins (last match wins).
  if (!atStandaloneRoot(env)) {
    env.hitZone(bz.x, bz.y, bz.w, bz.h, 'back_btn');
    // Back button
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.back);
    var backIsPressed = pressing(env, bz.x, bz.y, bz.w, bz.h);
    if (backIsPressed) {
      ctx.fillRect(bz.x, bz.y, bz.w, bz.h);
      ctx.setColor(THEME.bg);
    }
    drawIcon(ctx, 'back', PAD, g.backIconY, g.iconSz, g.iconSz);
    ctx.fillText('Back', g.backTextX, g.backTextY);
    if (backIsPressed) ctx.setColor(THEME.ink);
  }

  // Optional right-side action buttons. act.icon renders a square vector-icon
  // button (e.g. 'menu'); otherwise act.label renders a text button.
  for (var ai = 0; ai < g.actions.length; ai++) {
    var a = g.actions[ai], act = a.act;
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.back);
    var ap = pressing(env, a.x, a.y, a.w, a.h);
    var afill = act.filled ? !ap : ap;
    // Header actions are borderless by default — like Back, just text/icon
    // with fill-on-press feedback. Pass {filled:true} for a solid button.
    // reserveOnly keeps the exact layout + hit zone while a retained layer
    // supplies animated pixels (used by PRESENT Lab's changing page action).
    if (!act.reserveOnly) {
      if (afill) { ctx.fillRect(a.x, a.y, a.w, a.h); ctx.setColor(THEME.bg); }
      if (act.icon) drawIcon(ctx, act.icon, a.x, a.y, a.w, a.h);
      else ctx.fillText(act.label, a.textX, a.textY);
      if (afill) ctx.setColor(THEME.ink);
    }
    if (act.id) { var az = uiHeaderActionZone(env, a); env.hitZone(az.x, az.y, az.w, az.h, act.id); }
  }

  // opts.tabs puts joined keys in the header row instead of a title (round 4:
  // Clock's Clock/Alarm/Timer). {items, selected, ids|idPrefix}. The keys
  // span the band from a little right of Back to the right margin (or the
  // leftmost action), slightly taller than the Back row.
  if (opts && opts.tabs) {
    var tb = opts.tabs;
    drawSegmented(ctx, env, tb.items, g.tabs.x, g.tabs.y, g.tabs.w, g.tabs.h,
                  tb.selected, tb.ids || tb.idPrefix || 'tab_', { size: tb.size });
  }

  // Title. With no chrome on the right, center across the full width (classic
  // look). When actions (and/or a wide title) would collide, center within the
  // free band between Back and the leftmost action, truncating to fit — so the
  // title stays balanced and never overlaps the buttons.
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  // A retained-chrome user may reserve these exact pixels and draw the title
  // as a layer. Exposing the resolved slot avoids duplicating Back/action
  // measurements in the caller when a changing action recenters the title.
  if (opts && opts.titleSlot) {
    opts.titleSlot.x = g.title.x;
    opts.titleSlot.y = g.title.y;
    opts.titleSlot.w = g.title.w;
    opts.titleSlot.h = g.title.h;
    opts.titleSlot.text = g.title.text;
  }
  if (!(opts && opts.titleReserveOnly)) ctx.fillText(g.title.text, g.title.x, g.title.y);

  // Optional subtitle: a small centered line under the title, kept inside the
  // header band (above the rule) so it costs no extra row below it.
  if (g.subtitle) {
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small);
    ctx.fillText(g.subtitle.text, g.subtitle.x, g.subtitle.y);
  }

  // One rule (round 4: never two), then two GAPs of air before the body.
  ctx.fillRect(PAD, g.ruleY, g.W - PAD * 2, RULE);
  return g.top;
}

// backPressed: true if user tapped the header Back zone OR pressed Escape
// this frame. Does NOT call env.back() — caller decides what to do. Use this
// when a widget has internal sub-modes and Back should pop the sub-mode first.
function backPressed(env) {
  _updateBackZone(env);
  var bz = _backZone;
  // 'Back' is the hardware/system back key/gesture (AKEYCODE_BACK); 'Escape' is
  // the keyboard key. Both pop, matching native back behavior.
  return env.input.key === 'Escape' || env.input.key === 'Back' ||
         env.input.hit === 'back_btn' ||
         tapped(env, bz.x, bz.y, bz.w, bz.h);
}

// claimed([repaint]) — "I consumed this event; do not let it bubble, and do
// not let the nav stack act on it." The distinction matters for Back/Escape:
// an unclaimed Back pops the nav stack, so a widget that dismisses its own
// menu MUST claim, or the screen pops out from under the dismissal.
// Returns the {handled, repaint} shape onInput understands.
function claimed(repaint) {
  return { handled: true, repaint: repaint !== false };
}

// handleBack(env) — now only REPORTS. The runtime pops the nav stack for any
// Back/Escape no widget claimed, so calling env.back() here would pop twice.
// Every existing call site (`if (handleBack(env)) return true`) keeps working:
// it returns a bare true, which means "repaint me" and leaves the event
// unclaimed, so the runtime does the popping. A widget that wants to KEEP the
// screen must return claimed() instead.
function handleBack(env) {
  if (isEmbedded(env)) return false;
  return backPressed(env);
}

// minimizeApp(env) — send the whole task to the background, like pressing Home
// or back-ing out of a normal Android app. Use at the nav root (home launcher)
// so system Back leaves Vibe instead of dead-ending. moveTaskToBack keeps the
// process + state alive (unlike finish()), so resuming is instant. Runs on the
// JS/UI thread via callSync, which is where activity methods must run.
function minimizeApp(env) {
  if (!env.jni) return false;
  var a = env.jni.getActivity();
  if (a == null || a < 0) return false;
  try {
    env.jni.callSync(a, 'moveTaskToBack', '(Z)Z', [true]);
    return true;
  } catch (e) {
    return false;
  }
}

// setAppTask(env, label) — set the Android recents/app-switcher card label to
// the current screen ("Weather" instead of "Berrry OS") so internal navigation is
// reflected at the system level. Cached cross-widget by label so it only fires
// JNI when the label actually changes (not every frame). The TaskDescription
// String ctor + Activity.setTaskDescription must run on the UI thread; the async
// findClass->newObject->call chain hops back to it. iconRes/color are left to
// the system default to stay version-robust across Android releases.
function setAppTask(env, label) {
  if (!env.jni || !label) return;
  if (env.cacheShared('taskLabel') === label) return;
  // Rate-limit the JNI chain: a dynamic title (live ETA, tab count) would
  // otherwise fire findClass->newObject->setTaskDescription every render, and
  // any in-flight chain orphaned by the next render leaks handles faster than
  // GC reclaims. The recents card doesn't need sub-2s updates; the final label
  // still lands within the window. Don't stamp taskLabel until we actually
  // fire, so a throttled change isn't wrongly marked applied.
  var now = Date.now();
  if (now - (env.cacheShared('_taskTs') || 0) < 2000) return;
  env.cacheShared('_taskTs', now);
  env.cacheShared('taskLabel', label);  // optimistic: avoid re-entrancy storms
  var a = env.jni.getActivity();
  if (a == null || a < 0) return;
  env.jni.findClass('android/app/ActivityManager$TaskDescription', function(err, cls) {
    if (err || cls == null || cls < 0) return;
    env.jni.newObject(cls, '(Ljava/lang/String;)V', [label], function(e2, td) {
      env.jni.release(cls);                 // done with the class ref (was leaking every label change)
      if (e2 || td == null || td < 0) {
        if (td != null && td >= 0) env.jni.release(td);   // release on error path too
        return;
      }
      env.jni.call(a, 'setTaskDescription',
        '(Landroid/app/ActivityManager$TaskDescription;)V', [td], function() {
          env.jni.release(td);
        });
    });
  });
}

// batteryLevel(env) -> 0-100 or null. Reads Android BatteryManager over the JS
// JNI bridge because untrusted apps can't read /sys/class/power_supply/battery/
// capacity under SELinux (env.system.battery falls back to a constant 100 there).
// The service handle + last reading are cached cross-widget so home/sysinfo/
// settings share one poll; the actual JNI read is throttled to once a minute
// since battery moves slowly and callSync crosses the bridge each time. Returns
// null until the first real read lands (callers should render blank, not the
// bogus sysfs 100) — the async getService handle is ready within a frame or two.
function batteryLevel(env) {
  var last = env.cacheShared('_batLast');
  if (!env.jni) {
    // Hosts without JNI (Kindle sysfs, iOS UIDevice) publish a real reading,
    // or null when they have none.
    var b = env.system && env.system.battery;
    return typeof b === 'number' && b >= 0 && b <= 100 ? b : (last != null ? last : null);
  }

  var h = env.cacheShared('_bmHandle');
  if (h == null || h < 0) {
    if (!env.cacheShared('_bmPending')) {
      env.cacheShared('_bmPending', true);
      env.jni.getService('batterymanager', function(err, bm) {
        env.cacheShared('_bmPending', null);
        if (!err && bm != null && bm >= 0) env.cacheShared('_bmHandle', bm);
      });
    }
    return last != null ? last : null;   // blank until the async handle lands
  }

  var now = (env.system && env.system.time)
    ? (env.system.time.getTime ? env.system.time.getTime() : +env.system.time) : 0;
  var lastPoll = env.cacheShared('_batPollTs') || 0;
  if (last == null || now - lastPoll >= 60000) {
    env.cacheShared('_batPollTs', now);
    try {
      // BatteryManager.BATTERY_PROPERTY_CAPACITY == 4
      var v = env.jni.callSync(h, 'getIntProperty', '(I)I', [4]);
      if (typeof v === 'number' && v >= 0 && v <= 100) {
        env.cacheShared('_batLast', v);
        return v;
      }
    } catch (e) { /* stale handle after process restart -> refetch */
      env.cacheShared('_bmHandle', null);
    }
  }
  return last != null ? last : null;
}

// drawButton: the round-4 key. A 2px edge; black fill means on/primary
// (opts.filled or opts.on); a press inverts. No inner lines, no shadow.
// opts.size sets the label font (bold when filled, or with opts.bold);
// without it the label uses whatever font the caller set.
function drawButton(ctx, env, label, x, y, w, h, id, opts) {
  var minH = opts && opts.compact ? Math.max(30, FONT.small + GAP) : 48;
  h = Math.max(minH, opts && opts.compact ? FONT.small + GAP : FONT.body + PAD, h);
  var isPressed = opts && opts.pressed != null ? !!opts.pressed : (pressing(env, x, y, w, h) || pressedId(env, id));
  var filled = opts && (opts.filled || opts.on);
  if (opts && opts.size) ctx.setFont(opts.size, (filled || opts.bold) ? 'bold' : undefined);
  // Invert on press: filled becomes stroked, stroked becomes filled
  var show = filled ? !isPressed : isPressed;

  if (show) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.bg);
  } else if (!(opts && opts.ghost)) {
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }
  // Ellipsize labels that would overflow the button (e.g. tight grid cells in
  // app.ask). Keeps a small horizontal inset so text never kisses the border.
  // opts.labelAlt offers shorter spellings to try first, so a narrow key reads
  // "Shft" rather than the useless "S...".
  var avail = w - GAP * 2;
  if (opts && opts.labelAlt && ctx.measureText(label).width > avail) {
    for (var ai = 0; ai < opts.labelAlt.length; ai++) {
      if (ctx.measureText(opts.labelAlt[ai]).width <= avail) { label = opts.labelAlt[ai]; break; }
    }
  }
  var fitted = truncateText(ctx, label, avail);
  var m = ctx.measureText(fitted);
  ctx.fillText(fitted, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
  if (show) ctx.setColor(THEME.ink);
  registerHitZone(env, x, y, w, h, id);
  return (id && env.input.hit === id) || tapped(env, x, y, w, h);
}

// ── Round-4 shared pieces (docs/design-system.md, "Round 4") ──────────────
// The sweep applies these to every app; reach for them before hand-drawing.

// uiPx(env, n): n density-independent px at this screen's scale (the mock's
// u()). uiLine(env, n): a stroke that never thins below n px (the mock's lw()).
function uiPx(env, n) { return Math.round(n * uiScale(env)); }
function uiLine(env, n) { return Math.max(n, Math.round(n * uiScale(env))); }

// Height of a text line in the current font, and the y that centres it in a
// box: fillText draws downward from y, so y = box + (h - lineH) / 2.
function textHeight(ctx) { return ctx.measureText('Mg').height; }
function midTextY(ctx, y, h) { return y + Math.floor((h - textHeight(ctx)) / 2); }

// Section label: the ONLY place capitals are used. Bold FONT.label caps with
// 1px tracking (scaled). drawCaps returns the x after the last letter.
function _capsTrack(env) { return Math.max(1, uiPx(env, 1)); }
function capsWidth(ctx, env, text) {
  ctx.setFont(FONT.label, 'bold');
  var s = String(text).toUpperCase(), t = _capsTrack(env), w = 0;
  for (var i = 0; i < s.length; i++) w += ctx.measureText(s[i]).width + (i < s.length - 1 ? t : 0);
  return w;
}
function drawCaps(ctx, env, text, x, y) {
  ctx.setFont(FONT.label, 'bold');
  var s = String(text).toUpperCase(), t = _capsTrack(env);
  for (var i = 0; i < s.length; i++) { ctx.fillText(s[i], x, y); x += ctx.measureText(s[i]).width + t; }
  return x;
}
// sectionLabel(ctx, env, 'Recent', y, {right: '3 open', x, w}) -> y below.
// Caps on the left, an optional plain FONT.small caption on the right margin
// (counts, "Page 1", "All day": captions are never capitals).
function sectionLabel(ctx, env, text, y, opts) {
  opts = opts || {};
  var x = opts.x != null ? opts.x : PAD;
  var w = opts.w != null ? opts.w : env.w - x - PAD;
  ctx.setColor(THEME.ink);
  drawCaps(ctx, env, text, x, y);
  if (opts.right) {
    ctx.setFont(FONT.small);
    ctx.fillText(opts.right, x + w - ctx.measureText(opts.right).width, y);
  }
  return y + FONT.label + GAP;
}

// drawRule(ctx, env, y, {x, w}) -> y + RULE. The one separator: RULE thick,
// PAD to PAD. Never stack two.
function drawRule(ctx, env, y, opts) {
  var x = opts && opts.x != null ? opts.x : PAD;
  var w = opts && opts.w != null ? opts.w : env.w - x - PAD;
  ctx.fillRect(x, y, w, RULE);
  return y + RULE;
}

// drawKey(ctx, env, label, x, y, w, h, id, opts) -> tapped this frame.
// The round-4 key: 2px edge; opts.on = solid black with a bold white label.
// opts.size (default FONT.body), opts.bold, opts.draw(x, y, w, h) for an icon
// key (drawn in the label colour), opts.pressed to force press state. A press
// inverts. Unlike drawButton it never enforces a minimum height: size keys
// with uiKeyHeight() so they keep a natural size on tall screens.
function drawKey(ctx, env, label, x, y, w, h, id, opts) {
  opts = opts || {};
  var isPressed = opts.pressed != null ? !!opts.pressed : (id ? pressing(env, x, y, w, h) : false);
  var dark = opts.on ? !isPressed : isPressed;
  if (dark) { ctx.fillRect(x, y, w, h); ctx.setColor(THEME.bg); }
  else {
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }
  if (label != null && label !== '') {
    ctx.setFont(opts.size || FONT.body, (opts.on || opts.bold) ? 'bold' : undefined);
    var fitted = truncateText(ctx, String(label), w - GAP * 2);
    ctx.fillText(fitted, x + Math.floor((w - ctx.measureText(fitted).width) / 2), midTextY(ctx, y, h));
  }
  if (opts.draw) opts.draw(x, y, w, h);
  ctx.setColor(THEME.ink);
  if (id) registerHitZone(env, x, y, w, h, id, opts.exact ? { exact: true } : null);
  return !!(id && (env.input.hit === id || tapped(env, x, y, w, h)));
}

// drawSegmented(ctx, env, ['Day','Week','Month'], x, y, w, h, selected, ids, opts)
// Joined keys that share one 2px edge (no doubled inner lines); the selected
// one is on. ids is an array or a prefix ('view_' -> view_0..). Returns the
// index tapped this frame, or -1.
function drawSegmented(ctx, env, items, x, y, w, h, selected, ids, opts) {
  opts = opts || {};
  var n = items.length, lwd = uiLine(env, 2), tw = Math.floor(w / n), hit = -1;
  for (var i = 0; i < n; i++) {
    var id = ids == null ? null : (typeof ids === 'string' ? ids + i : ids[i]);
    var kx = x + tw * i - (i ? lwd * i : 0);
    var kw = (i === n - 1) ? (x + w - kx) : tw + lwd;
    if (drawKey(ctx, env, items[i], kx, y, kw, h, id, { on: i === selected, size: opts.size, exact: true })) hit = i;
  }
  return hit;
}

// uiKeyHeight(env, cellW, {min, max}) -> a keypad key's natural height: about
// square, at least the touch floor (72dp) and capped at 100dp, so a tall
// screen puts its extra height into content (history, rows), not bigger keys.
function uiKeyHeight(env, cellW, opts) {
  opts = opts || {};
  var lo = uiPx(env, opts.min != null ? opts.min : 72), hi = uiPx(env, opts.max != null ? opts.max : 100);
  return Math.max(lo, Math.min(cellW, hi));
}

// drawCheckbox(ctx, env, x, y, size, on): square box, 2px edge; on = black
// with a white tick. Centre it on the text line: y = textY + (lineH - s) / 2.
function drawCheckbox(ctx, env, x, y, s, on) {
  if (on) {
    ctx.fillRect(x, y, s, s);
    ctx.setColor(THEME.bg);
    ctx.setLineWidth(uiLine(env, 3));
    ctx.drawLine(x + s * 0.22, y + s * 0.52, x + s * 0.42, y + s * 0.72);
    ctx.drawLine(x + s * 0.42, y + s * 0.72, x + s * 0.8, y + s * 0.28);
    ctx.setLineWidth(1);
    ctx.setColor(THEME.ink);
  } else {
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x, y, s, s);
    ctx.setLineWidth(1);
  }
}

// drawRowClose(ctx, env, rowY, rowH, id): the list-row X, always on the
// right margin (28dp glyph, full-height tap target). Returns tapped.
function drawRowClose(ctx, env, rowY, rowH, id) {
  var s = uiPx(env, 28), x = env.w - PAD - s;
  drawIcon(ctx, 'close', x, rowY + Math.floor((rowH - s) / 2), s, s);
  if (!id) return false;
  var tw = Math.max(s + PAD, uiMinTouchPx(env));
  registerHitZone(env, env.w - tw, rowY, tw, rowH, id);
  return env.input.hit === id;
}

// Intrinsic width for a drawButton holding `label` at the current font. Matches
// drawButton's GAP*2 ellipsize inset, so a slot sized to this never truncates.
// Pair with layoutX.split([-1, buttonWidth(ctx, label)], GAP) for a flex field
// next to a content-sized button.
function buttonWidth(ctx, label) {
  return Math.ceil(ctx.measureText(label).width) + GAP * 2;
}

// Word-wrap `text` to fit within maxW px at the current font. Honors explicit
// newlines and char-splits any single word too long to fit. Returns lines[].
// Each word is measured once and widths add up (kerning across the space is
// ignored), and a word seen before is not measured again, so wrapping a whole
// book costs one measureText per distinct word. maxLines: keep that many, the
// last one ending in an ellipsis when text was cut.
function wrapText(ctx, text, maxW, maxLines) {
  var out = [], spaceW = ctx.measureText(' ').width, seen = Object.create(null);
  var paras = String(text == null ? '' : text).split('\n');
  for (var p = 0; p < paras.length; p++) {
    var words = paras[p].split(' ');
    var line = '', lineW = 0;
    for (var i = 0; i < words.length; i++) {
      var word = words[i], wordW = seen[word];
      if (wordW === undefined) wordW = seen[word] = ctx.measureText(word).width;
      while (wordW > maxW && word.length > 1) {
        if (line) { out.push(line); line = ''; lineW = 0; }
        var fit = '', c = 0;
        for (; c < word.length; c++) {
          if (ctx.measureText(fit + word[c]).width > maxW && fit) break;
          fit += word[c];
        }
        out.push(fit);
        word = word.slice(c);
        wordW = ctx.measureText(word).width;
      }
      if (line && lineW + spaceW + wordW > maxW) { out.push(line); line = word; lineW = wordW; }
      else if (line) { line += ' ' + word; lineW += spaceW + wordW; }
      else { line = word; lineW = wordW; }
    }
    out.push(line);
  }
  if (maxLines > 0 && out.length > maxLines) {
    out.length = maxLines;
    out[maxLines - 1] = truncateText(ctx, out[maxLines - 1] + '…', maxW);
  }
  return out;
}

// Draw `text` wrapped to w at (x, y), lineH apart, at most maxLines (0 = all);
// returns the y under the last line. Nothing drawn for empty text.
function drawWrapped(ctx, text, x, y, w, lineH, maxLines) {
  if (text == null || text === '') return y;
  var lines = wrapText(ctx, text, w, maxLines);
  for (var i = 0; i < lines.length; i++) { ctx.fillText(lines[i], x, y); y += lineH; }
  return y;
}

// Keep source offsets while wrapping, so drawing and caret placement agree.
function _fieldVisualLines(ctx, env, text, width) {
  var lines = [], start = 0, pos = 0, space = -1;
  // Repeated words produce identical prefixes on many rows. Keep a bounded,
  // per-call cache so font/layout changes can never reuse stale measurements.
  var widths = Object.create(null), widthCount = 0;
  function measuredWidth(value) {
    if (typeof widths[value] === 'number') return widths[value];
    var measured = ctx.measureText(value).width;
    if (widthCount >= 256) { widths = Object.create(null); widthCount = 0; }
    widths[value] = measured; widthCount++;
    return measured;
  }
  while (pos < text.length) {
    if (text[pos] === '\n') {
      lines.push({start:start, end:pos, text:text.slice(start, pos)});
      start = ++pos; space = -1; continue;
    }
    var next = textBoundary(env, text, pos, 1);
    if (pos > start && measuredWidth(text.slice(start, next)) > width) {
      var end = space > start ? space : pos;
      lines.push({start:start, end:end, text:text.slice(start, end)});
      start = pos = end; space = -1; continue;
    }
    if (text[pos] === ' ') space = next;
    pos = next;
  }
  lines.push({start:start, end:pos, text:text.slice(start, pos)});
  return lines;
}

// Height an auto-expanding (multiline) text field needs for `text` at width w.
// Single-line fields stay at the base 48px, or one body line + PAD where the
// type is bigger (a dense phone: 47px text would not fit 48px). Caps growth at
// opts.maxLines.
function textFieldHeight(ctx, text, w, opts) {
  if (!(opts && opts.multiline)) return Math.max(48, FONT.body + PAD);
  var lineH = FONT.body + 8;
  var maxLines = opts.maxLines || 6;
  var lines = text ? _fieldVisualLines(ctx, null, text, w - GAP * 2) : [];
  var n = Math.min(maxLines, Math.max(1, lines.length));
  return Math.max(48, n * lineH + 22);
}

// Placeholder (hint) text for an empty field, in gray so it can't read as
// typed text. E-ink gets a darker gray: a light one dithers into a faint
// smear there. Pass opts.env to pick the shade. Returns the y the text was
// drawn at.
function fieldPlaceholderColor(env) {
  return isEinkSlow(env) ? '#666666' : '#9E9E9E';
}

function drawFieldPlaceholder(ctx, text, x, y, w, h, opts) {
  var size = (opts && opts.size) || Math.min(FONT.body, Math.max(FONT.small, Math.floor(h * 0.6)));
  ctx.setFont(size);
  ctx.setColor(fieldPlaceholderColor(opts && opts.env));
  var shown = truncateText(ctx, String(text), Math.max(1, w));
  var m = ctx.measureText(shown);
  var ty = (opts && opts.top != null) ? opts.top : y + Math.floor((h - m.height) / 2);
  ctx.fillText(shown, x, ty);
  ctx.setColor(THEME.ink);
  return ty;
}

// Text caret (2 density-scaled px wide): blinks at 500ms on LCD panels;
// steady on e-ink, where each blink would be a visible panel refresh.
function _caretVisible(env) {
  return isEinkSlow(env) || Math.floor(Date.now() / 500) % 2 === 0;
}
function _caretTick(env) {
  if (!isEinkSlow(env)) env.timer(500 - (Date.now() % 500) + 10);
}

function drawTextField(ctx, env, text, x, y, w, h, id, opts) {
  var focused = opts && opts.focused;
  var isPressed = pressing(env, x, y, w, h) || pressedId(env, id);

  if (isPressed) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.bg);
  } else {
    ctx.setLineWidth((opts && opts.lineWidth) || uiControlStroke(env));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }

  var display = text || '';
  var selection = env.cache && env.cache('_fieldSelection:' + id);
  var selected = focused && selection && selection.text === String(display) && display.length > 0;
  var selectionRange = _fieldSelectionRange(String(display), selection && selection.range);
  var drawSelectedLine = function(start, end, left, top, height) {
    if (!selected || isPressed) {
      if (isPressed) ctx.setColor(THEME.bg);
      ctx.fillText(display.slice(start,end), left, top); return;
    }
    var lo = Math.max(start, Math.min(end, selectionRange.start));
    var hi = Math.max(lo, Math.min(end, selectionRange.end));
    var prefix = display.slice(start,lo), middle = display.slice(lo,hi);
    var mx = left + ctx.measureText(prefix).width, mw = ctx.measureText(middle).width;
    ctx.setColor(THEME.ink);
    ctx.fillText(prefix,left,top);
    ctx.fillRect(mx,top,mw,height);
    ctx.setColor(THEME.bg); ctx.fillText(middle,mx,top);
    ctx.setColor(THEME.ink); ctx.fillText(display.slice(hi,end),mx+mw,top);
  };
  var placeholder = opts && opts.placeholder;
  var cursorState = env.cache && env.cache('_fieldCursor:' + id);
  var cursor = cursorState && cursorState.text === String(display) ? textBoundary(env, display, cursorState.index, 0) : display.length;
  var layout = {text:String(display), lines:[]};
  var saveLine = function(line, left, top, height, adjacent) {
    // Only retain visible caret stops; long single-line values may be scrolled.
    var lo = line.start, hi = line.end;
    while (lo < hi) {
      var mid = Math.floor((lo + hi) / 2);
      if (left + ctx.measureText(display.slice(line.start, mid)).width < x + GAP) lo = mid + 1;
      else hi = mid;
    }
    var at = textBoundary(env, display, lo, 0);
    if (at > line.start) at = textBoundary(env, display, at, -1);
    var points = [];
    while (true) {
      var px = left + ctx.measureText(display.slice(line.start, at)).width;
      points.push({index:at, x:px});
      if (at >= line.end || px > x + w - GAP) break;
      at = textBoundary(env, display, at, 1);
    }
    var row = {y:top, h:height, points:points};
    if (!adjacent) layout.lines.push(row);
    return row;
  };

  // Auto-expanding multiline path: wrap text and stack lines from the top.
  if (opts && opts.multiline) {
    var mLineH = FONT.body + 8;
    var mMax = opts.maxLines || 6;
    var mH = ctx.measureText('M').height;
    var lines = _fieldVisualLines(ctx, env, String(display), w - GAP * 2);
    // Center the visible block of lines (glyph box of the last one, not its
    // leading) so one line sits mid-field like the single-line path.
    var shownLines = Math.max(1, Math.min(mMax, lines.length));
    var topPad = opts.verticalAlign === 'top' ? GAP : Math.max(GAP, Math.floor((h - ((shownLines - 1) * mLineH + mH)) / 2));
    var caretLine = 0;
    for (var ci = 0; ci < lines.length; ci++) if (cursor >= lines[ci].start) caretLine = ci;
    // Cache destinations on adjacent visual rows, including offscreen rows.
    // Retain the desired x across short rows; horizontal edits reset it.
    var preferredX = cursorState && cursorState.text === String(display) && typeof cursorState.preferredX === 'number'
      ? cursorState.preferredX : ctx.measureText(display.slice(lines[caretLine].start, cursor)).width;
    layout.vertical = {x:preferredX, up:cursor, down:cursor, cursor:cursor};
    for (var direction = -1; direction <= 1; direction += 2) {
      var targetLine = caretLine + direction;
      if (targetLine < 0 || targetLine >= lines.length) continue;
      var target = lines[targetLine], best = target.start, distance = Infinity;
      for (var stop = target.start; stop <= target.end;) {
        // At a soft wrap, the shared end offset belongs to the following row.
        if (stop === target.end && targetLine + 1 < lines.length && lines[targetLine + 1].start === stop && stop > target.start) break;
        var delta = Math.abs(ctx.measureText(display.slice(target.start, stop)).width - preferredX);
        if (delta < distance) { best = stop; distance = delta; }
        if (stop === target.end) break;
        stop = textBoundary(env, display, stop, 1);
      }
      layout.vertical[direction < 0 ? 'up' : 'down'] = best;
    }
    var firstLine = focused ? Math.max(0, caretLine - mMax + 1) : 0;
    // One adjacent row on each side lets continued edge dragging reveal text
    // beyond the viewport without retaining every caret in a long document.
    if (firstLine > 0) layout.above = saveLine(lines[firstLine - 1], x + GAP, y + topPad - mLineH, mLineH, true);
    if (firstLine + mMax < lines.length) layout.below = saveLine(lines[firstLine + mMax], x + GAP, y + topPad + mMax * mLineH, mLineH, true);
    lines = lines.slice(firstLine, firstLine + mMax);
    caretLine -= firstLine;
    if (!display && placeholder && !focused) {
      if (opts.verticalAlign === 'top') drawFieldPlaceholder(ctx, placeholder, x + GAP, y + GAP, w - GAP * 2, mH, { env: env });
      else if (isPressed) ctx.fillText(placeholder, x + GAP, y + Math.floor((h - mH) / 2));
      else drawFieldPlaceholder(ctx, placeholder, x + GAP, y, w - GAP * 2, h, { env: env });
    } else {
      for (var li = 0; li < lines.length; li++) {
        drawSelectedLine(lines[li].start, lines[li].end, x + GAP, y + topPad + li * mLineH, mH);
        saveLine(lines[li], x + GAP, y + topPad + li * mLineH, mLineH);
        if (selected) ctx.setColor(THEME.ink);
      }
    }
    if (focused && !isPressed && !selected) {
      if (_caretVisible(env)) {
        var prefix = display.slice(lines[caretLine].start, cursor);
        var cx = x + GAP + ctx.measureText(prefix).width + 1;
        var cy = y + topPad + caretLine * mLineH;
        ctx.fillRect(cx, cy, uiLine(env, 2), mH);
      }
      _caretTick(env);
    }
    if (env.cache) env.cache('_fieldLayout:' + id, layout);
    if (isPressed) ctx.setColor(THEME.ink);
    registerHitZone(env, x, y, w, h, id);
    return (id && env.input.hit === id) || tapped(env, x, y, w, h);
  }

  var tm = ctx.measureText(display || placeholder || 'M');
  var textY = y + Math.floor((h - tm.height) / 2);
  var iw = Math.max(1, w - GAP * 2);

  // Clip to the field and scroll horizontally so a long value keeps its tail
  // (and the cursor) in view instead of spilling past the border.
  ctx.clip(x + GAP, y, iw, h);
  if (!display && placeholder && !focused) {
    if (isPressed) ctx.fillText(placeholder, x + GAP, textY);
    else drawFieldPlaceholder(ctx, placeholder, x + GAP, y, iw, h, { env: env });
  } else {
    var dw = ctx.measureText(display).width;
    var cw = ctx.measureText(display.slice(0, cursor)).width;
    var off = focused ? Math.max(0, cw - iw + 3) : 0;
    drawSelectedLine(0, display.length, x + GAP - off, textY, tm.height);
    saveLine({start:0, end:display.length}, x + GAP - off, textY, tm.height);
    if (selected) ctx.setColor(THEME.ink);
    if (focused && !isPressed && !selected) {
      if (_caretVisible(env)) {
        ctx.fillRect(x + GAP + (cw - off) + 1, textY, uiLine(env, 2), tm.height);
      }
      _caretTick(env);
    }
  }
  ctx.unclip();
  if (env.cache) env.cache('_fieldLayout:' + id, layout);

  if (isPressed) ctx.setColor(THEME.ink);
  registerHitZone(env, x, y, w, h, id);
  return (id && env.input.hit === id) || tapped(env, x, y, w, h);
}

function _fieldFilterValue(prev, raw, filter, opts, env) {
  prev = String(prev == null ? '' : prev);
  raw = String(raw == null ? '' : raw);
  if (opts && opts.multiline) raw = raw.replace(/\r\n/g, '\n');
  var next = prev;
  for (var i = 0; i < raw.length;) {
    var end = textBoundary(env, raw, i, 1);
    var ch = raw.slice(i, end);
    i = end;
    var beforeCharacter = next;
    if (ch === '\x7f' || ch === '\b') {
      next = next.slice(0, textBoundary(env, next, next.length, -1));
      continue;
    }
    if (ch < ' ' && !(opts && opts.multiline && ch === '\n')) continue;
    var candidate = next + ch;
    if (typeof filter === 'function') {
      candidate = filter(candidate, next, ch, opts || {});
      if (candidate != null && !(opts && opts.maxLen && String(candidate).length > opts.maxLen)) next = String(candidate);
      continue;
    }
    if (filter === 'integer') {
      if (ch >= '0' && ch <= '9') next += ch;
      else if (ch === '-' && next.length === 0) next += ch;
    } else if (filter === 'decimal' || filter === 'number') {
      if (ch >= '0' && ch <= '9') next += ch;
      else if (ch === '.' && next.indexOf('.') < 0) next += ch;
      else if (ch === '-' && next.length === 0) next += ch;
    } else if (filter === 'money') {
      if (ch >= '0' && ch <= '9') {
        var dot = next.indexOf('.');
        if (dot < 0 || next.length - dot <= 2) next += ch;
      } else if (ch === '.' && next.indexOf('.') < 0) {
        next += ch;
      }
    } else if (filter === 'phone') {
      if ((ch >= '0' && ch <= '9') || ch === '+' || ch === '-' || ch === ' ' || ch === '(' || ch === ')') next += ch;
    } else {
      next += ch;
    }
    if (opts && opts.maxLen && next.length > opts.maxLen) next = beforeCharacter;
  }
  return next;
}

// Immediate-mode text input: handles focus, keyboard, typed text, backspace,
// filtering, hit zone, and drawing. The app owns state[key]; this helper just
// mutates it during the render frame that carries env.input.
// Input half of inputField: focus tracking + key handling, no drawing.
// Widgets that export onInput call this from there and pass `managed: true` to
// inputField so the draw pass does not re-apply the same keystrokes.
//
// The rect is only known at draw time, so inputField stashes the last one it
// drew in env.cache; that is what the outside-tap test reads here.
// Indices remain UTF-16 offsets, matching JS strings. Native hosts may provide
// full grapheme boundaries; the fallback at least keeps surrogate pairs intact.
function textBoundary(env, text, index, direction) {
  text = String(text);
  index = Math.max(0, Math.min(text.length, Math.floor(index) || 0));
  if (env && env.text && env.text.boundary) {
    var nativeIndex = env.text.boundary(text, index, direction);
    if (typeof nativeIndex === 'number' && nativeIndex >= 0 && nativeIndex <= text.length) return nativeIndex;
  }
  if (direction < 0 && index > 0) index--;
  else if (direction > 0 && index < text.length) {
    var high = text.charCodeAt(index++);
    if (high >= 0xd800 && high <= 0xdbff && index < text.length && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff) index++;
    return index;
  }
  if (index > 0 && index < text.length && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff && text.charCodeAt(index-1) >= 0xd800 && text.charCodeAt(index-1) <= 0xdbff) index--;
  return index;
}

// Insert at a UTF-16 grapheme boundary without filtering away the existing suffix.
function textWordRange(env, text, index) {
  if (!text.length) return null;
  index = textBoundary(env, text, Math.min(index, text.length - 1), 0);
  if (env.text && env.text.wordRange) {
    var range = env.text.wordRange(text,index);
    if (range && typeof range.start === 'number' && typeof range.end === 'number' &&
        range.start >= 0 && range.end > range.start && range.end <= text.length) {
      return {start:textBoundary(env,text,range.start,0), end:textBoundary(env,text,range.end,0)};
    }
  }
  // Older hosts select a non-whitespace run, preserving grapheme boundaries.
  var start = index, end = textBoundary(env,text,index,1);
  if (!/\s/.test(text.slice(start,end))) {
    while (start > 0) {
      var previous = textBoundary(env,text,start,-1);
      if (/\s/.test(text.slice(previous,start))) break;
      start = previous;
    }
    while (end < text.length) {
      var next = textBoundary(env,text,end,1);
      if (/\s/.test(text.slice(end,next))) break;
      end = next;
    }
  }
  return {start:start,end:end};
}
function _fieldSelectionRange(text, selected) {
  return selected && typeof selected === 'object' ? selected : {start:0, end:text.length, anchor:0};
}
function _fieldEditValue(text, cursor, selected, raw, filter, opts, env) {
  raw = String(raw).replace(/\r\n?/g, opts.multiline ? '\n' : '');
  for (var i = 0; i < raw.length;) {
    var end = textBoundary(env, raw, i, 1), ch = raw.slice(i, end); i = end;
    if (ch === '\b' || ch === '\x7f') {
      var range = _fieldSelectionRange(text, selected);
      var previous = selected ? range.start : textBoundary(env, text, cursor, -1);
      text = text.slice(0, previous) + text.slice(selected ? range.end : cursor);
      cursor = previous; selected = false; continue;
    }
    if (ch < ' ' && !(opts.multiline && ch === '\n')) continue;
    var range = _fieldSelectionRange(text, selected);
    var base = selected ? text.slice(0, range.start) + text.slice(range.end) : text, at = selected ? range.start : cursor;
    var candidate = base.slice(0, at) + ch + base.slice(at);
    if (opts.maxLen && candidate.length > opts.maxLen) continue;
    if (typeof filter === 'function') {
      var result = filter(candidate, base, ch, opts);
      if (result == null || (opts.maxLen && String(result).length > opts.maxLen)) continue;
      candidate = String(result);
    } else {
      // Validate the complete number, including the suffix, without rebuilding it.
      if (['integer', 'decimal', 'number', 'money', 'phone'].indexOf(filter) >= 0 && /[\r\n]/.test(candidate)) continue;
      if (filter === 'integer' && !/^-?[0-9]*$/.test(candidate)) continue;
      if ((filter === 'decimal' || filter === 'number') && !/^-?[0-9]*(?:\.[0-9]*)?$/.test(candidate)) continue;
      if (filter === 'money' && !/^[0-9]*(?:\.[0-9]{0,2})?$/.test(candidate)) continue;
      if (filter === 'phone' && !/^[0-9+() -]*$/.test(candidate)) continue;
    }
    text = candidate; cursor = textBoundary(env, text, Math.min(text.length, at + ch.length), 0); selected = false;
  }
  return {text:text, cursor:cursor, selected:selected};
}

function _fieldPositionFromLayout(layout, x, y, extendBeyondViewport) {
  var row = layout.lines[0];
  for (var li = 0; li < layout.lines.length; li++) {
    if (y >= layout.lines[li].y) row = layout.lines[li];
  }
  if (extendBeyondViewport) {
    var first = layout.lines[0], last = layout.lines[layout.lines.length - 1];
    if (y < first.y && layout.above) row = layout.above;
    else if (y >= last.y + last.h && layout.below) row = layout.below;
  }
  var nearest = row.points[0], wordIndex = nearest.index;
  for (var pi = 1; pi < row.points.length; pi++) {
    if (Math.abs(row.points[pi].x - x) < Math.abs(nearest.x - x)) nearest = row.points[pi];
  }
  for (var wi = 0; wi + 1 < row.points.length; wi++) {
    if (row.points[wi].x <= x) wordIndex = row.points[wi].index;
  }
  return {index:nearest.index, wordIndex:wordIndex};
}

function fieldInput(env, state, key, opts) {
  opts = opts || {};
  var id = opts.id || key;
  var focusValue = opts.focusValue != null ? opts.focusValue : id;
  var focusKey = opts.focusKey || 'focus';
  var rect = opts.rect || env.cache('_fieldRect:' + id) || null;
  var x = opts.x, y = opts.y, w = opts.w, h = opts.h;
  if (rect) { x = rect[0]; y = rect[1]; w = rect[2]; h = rect[3]; }

  if (state[key] == null) state[key] = '';
  var before = String(state[key]);
  var selectionKey = '_fieldSelection:' + id;
  var selection = env.cache && env.cache(selectionKey);
  var selected = selection && selection.text === before && before.length ? (selection.range || true) : false;
  var wasSelected = selected;
  var cursorKey = '_fieldCursor:' + id;
  var cursorState = env.cache && env.cache(cursorKey);
  var cursor = cursorState && cursorState.text === before ? textBoundary(env, before, cursorState.index, 0) : before.length;
  var oldCursor = cursor;
  var verticalX = cursorState && cursorState.text === before ? cursorState.preferredX : null;
  var historyKey = '_fieldHistory:' + id;
  var policy = JSON.stringify([String(opts.filter || 'text'), opts.maxLen || null, !!opts.multiline]);
  var history = env.cache && env.cache(historyKey);
  if (!history || history.current !== before || history.policy !== policy) {
    history = {current:before, policy:policy, undo:[], redo:[]};
  }
  var historyAction = false;
  var forcedFocus = opts.focused === true;
  var focused = forcedFocus || state[focusKey] === focusValue;
  // Focus can move below (tap in, tap out, Escape); remember where it started
  // so the caller can be told to repaint the caret.
  var focusedAtEntry = focused;
  var input = editShortcutInput(env.input || {});
  var keyboardHit = !!(input.hit && input.hit.indexOf('kbd:') === 0);
  var touch = input.touch || {};
  var hasRect = x != null && y != null && w != null && h != null;
  var outsideTap = hasRect && touch.active && (touch.type === 'tap' || touch.type === 'hold') &&
    !keyboardHit && !(touch.x >= x && touch.x < x + w && touch.y >= y && touch.y < y + h);
  var submitted = false;

  var drag = input.drag || {};
  var dragKey = '_fieldDragSelection:' + id;
  var dragging = drag.active || drag.ended;
  var dragLayout = env.cache && env.cache('_fieldLayout:' + id);
  var dragOriginInside = hasRect && drag.startX >= x && drag.startX < x + w && drag.startY >= y && drag.startY < y + h;
  if (!dragging && env.cache) env.cache(dragKey, null);
  var dragSelection = env.cache && env.cache(dragKey);
  var continuingDrag = dragSelection && dragSelection.text === before && dragSelection.x === drag.startX && dragSelection.y === drag.startY;
  if (dragging && focused && (selected || continuingDrag) && dragOriginInside && dragLayout && dragLayout.text === before && dragLayout.lines.length) {
    var origin = continuingDrag ? dragSelection : null;
    if (!origin || origin.text !== before || origin.x !== drag.startX || origin.y !== drag.startY) {
      var originalRange = _fieldSelectionRange(before,selected);
      origin = {text:before,x:drag.startX,y:drag.startY,start:originalRange.start,end:originalRange.end};
    }
    cursor = _fieldPositionFromLayout(dragLayout,drag.x,drag.y,true).index;
    var dragAnchor = cursor < origin.start ? origin.end : origin.start;
    selected = cursor === dragAnchor ? false : {start:Math.min(cursor,dragAnchor),end:Math.max(cursor,dragAnchor),anchor:dragAnchor};
    verticalX = null;
    if (env.text && env.text.repeatDrag) {
      var firstDragRow = dragLayout.lines[0], lastDragRow = dragLayout.lines[dragLayout.lines.length - 1];
      var atScrollableEdge = (drag.y < firstDragRow.y && dragLayout.above) ||
        (drag.y >= lastDragRow.y + lastDragRow.h && dragLayout.below);
      env.text.repeatDrag(!drag.ended && atScrollableEdge ? 120 : 0);
    }
    if (env.cache) env.cache(dragKey,drag.ended ? null : origin);
  } else if (input.hit === id) {
    verticalX = null;
    selected = false;
    var wordIndex = cursor;
    var layout = env.cache && env.cache('_fieldLayout:' + id);
    if (touch.active && layout && layout.text === before && layout.lines.length) {
      var position = _fieldPositionFromLayout(layout, touch.x, touch.y);
      cursor = position.index;
      wordIndex = position.wordIndex;
    }
    if (touch.type === 'hold' && before.length) {
      var word = textWordRange(env,before,wordIndex);
      selected = {start:word.start,end:word.end,anchor:word.start};
      cursor = word.end;
    }
    state[focusKey] = focusValue;
    focused = true;
    if (env.showKeyboard) env.showKeyboard(fieldKeyboard(opts));
  } else if (!forcedFocus && focused && ((input.hit && !keyboardHit) || outsideTap)) {
    state[focusKey] = null;
    focused = false;
    if (env.hideKeyboard) env.hideKeyboard();
  }

  if (focused) {
    if (env.showKeyboard) env.showKeyboard(fieldKeyboard(opts));
    var keyName = input.key;
    var rawInput = input.rawText || input.text || '';
    if (rawInput || (keyName && keyName !== 'ArrowUp' && keyName !== 'ArrowDown' && keyName !== 'SelectUp' && keyName !== 'SelectDown' && keyName !== 'Copy')) verticalX = null;
    if (keyName === 'Undo' || keyName === 'Redo') {
      historyAction = true;
      var source = keyName === 'Undo' ? history.undo : history.redo;
      var target = keyName === 'Undo' ? history.redo : history.undo;
      if (source.length) {
        target.push({text:before, selected:selected, cursor:cursor});
        var restored = source.pop();
        state[key] = restored.text;
        selected = restored.selected;
        cursor = restored.cursor == null ? restored.text.length : restored.cursor;
      }
    } else if (keyName === 'SelectAll') {
      selected = before.length > 0; cursor = before.length;
    } else if (keyName === 'Copy' || keyName === 'Cut') {
      if (selected && env.clipboard && env.clipboard.set) {
        var range = _fieldSelectionRange(before, selected);
        var copied = env.clipboard.set(before.slice(range.start, range.end));
        if (keyName === 'Cut' && copied !== false) { state[key] = before.slice(0, range.start) + before.slice(range.end); selected = false; cursor = range.start; }
      }
    } else if (keyName === 'Paste') {
      var pasted = env.clipboard && env.clipboard.get ? env.clipboard.get() : null;
      if (typeof pasted === 'string' && pasted.length) {
        var edit = _fieldEditValue(before, cursor, selected, pasted, opts.filter || 'text', opts, env);
        state[key] = edit.text; cursor = edit.cursor; selected = edit.selected;
      }
    } else if (keyName === 'Backspace' && !rawInput) {
      var range = _fieldSelectionRange(before, selected);
      var previous = selected ? range.start : textBoundary(env, before, cursor, -1);
      state[key] = before.slice(0, previous) + before.slice(selected ? range.end : cursor);
      cursor = previous; selected = false;
    } else if (keyName === 'Delete') {
      var range = _fieldSelectionRange(before, selected);
      state[key] = selected ? before.slice(0, range.start) + before.slice(range.end) : before.slice(0, cursor) + before.slice(textBoundary(env, before, cursor, 1));
      if (selected) cursor = range.start;
      selected = false;
    } else if (keyName === 'SelectLeft' || keyName === 'SelectRight' || keyName === 'SelectHome' || keyName === 'SelectEnd') {
      var anchor = selected ? _fieldSelectionRange(before, selected).anchor : cursor;
      cursor = keyName === 'SelectHome' ? 0 : keyName === 'SelectEnd' ? before.length : textBoundary(env, before, cursor, keyName === 'SelectLeft' ? -1 : 1);
      selected = cursor === anchor ? false : {start:Math.min(anchor,cursor), end:Math.max(anchor,cursor), anchor:anchor};
    } else if (keyName === 'ArrowLeft' || keyName === 'ArrowRight') {
      var range = _fieldSelectionRange(before, selected);
      cursor = selected ? (keyName === 'ArrowLeft' ? range.start : range.end) : textBoundary(env, before, cursor, keyName === 'ArrowLeft' ? -1 : 1);
      selected = false;
    } else if ((keyName === 'SelectUp' || keyName === 'SelectDown') && opts.multiline) {
      var navigation = env.cache && env.cache('_fieldLayout:' + id);
      if (navigation && navigation.text === before && navigation.vertical && navigation.vertical.cursor === cursor) {
        var anchor = selected ? _fieldSelectionRange(before, selected).anchor : cursor;
        cursor = navigation.vertical[keyName === 'SelectUp' ? 'up' : 'down'];
        verticalX = navigation.vertical.x;
        selected = cursor === anchor ? false : {start:Math.min(anchor,cursor), end:Math.max(anchor,cursor), anchor:anchor};
      }
    } else if ((keyName === 'ArrowUp' || keyName === 'ArrowDown') && opts.multiline) {
      var navigation = env.cache && env.cache('_fieldLayout:' + id);
      if (selected) {
        var range = _fieldSelectionRange(before, selected);
        cursor = keyName === 'ArrowUp' ? range.start : range.end;
      } else if (navigation && navigation.text === before && navigation.vertical && navigation.vertical.cursor === cursor) {
        cursor = navigation.vertical[keyName === 'ArrowUp' ? 'up' : 'down'];
        verticalX = navigation.vertical.x;
      }
      selected = false;
    } else if (keyName === 'Home' || keyName === 'End') {
      cursor = keyName === 'Home' ? 0 : before.length; selected = false;
    } else if (keyName === 'Enter' && opts.multiline && !opts.submitOnEnter) {
      var edit = _fieldEditValue(before, cursor, selected, '\n', opts.filter || 'text', opts, env);
      state[key] = edit.text; cursor = edit.cursor; selected = edit.selected;
    } else if (keyName === 'Enter') {
      submitted = true;
      if (opts.hideOnSubmit) {
        state[focusKey] = null;
        focused = false;
        if (env.hideKeyboard) env.hideKeyboard();
      }
    } else if (keyName === 'Escape') {
      state[focusKey] = null;
      focused = false;
      if (env.hideKeyboard) env.hideKeyboard();
    } else {
      var raw = rawInput;
      if (!raw && keyName && keyName.length === 1) raw = keyName;
      if (raw) {
        var edit = _fieldEditValue(before, cursor, selected, raw, opts.filter || 'text', opts, env);
        state[key] = edit.text; cursor = edit.cursor; selected = edit.selected;
      }
    }
  }

  if (!focused) { selected = false; verticalX = null; }
  if (env.cache) env.cache(selectionKey, selected ? {text:String(state[key]), range:typeof selected === 'object' ? selected : null} : null);
  var after = String(state[key] == null ? '' : state[key]);
  cursor = textBoundary(env, after, cursor, 0);
  if (env.cache) env.cache(cursorKey, {text:after, index:cursor, preferredX:verticalX});
  var changed = after !== before;
  if (changed) {
    if (!historyAction) {
      history.undo.push({text:before, selected:wasSelected, cursor:oldCursor});
      history.redo = [];
    }
    history.current = after;
    var retained = function(stack) { return stack.reduce(function(n, entry) { return n + entry.text.length; }, 0); };
    while (history.undo.length + history.redo.length > 50 || retained(history.undo) + retained(history.redo) > 1048576) {
      if (history.undo.length) history.undo.shift();
      else history.redo.shift();
    }
  }
  if (env.cache) env.cache(historyKey, history);
  // A focused field consumes keystrokes whether or not they alter the text --
  // Escape, a rejected character, Backspace on an empty value. Under bubbling
  // that must still count as handled, or the key reaches the parent and (say)
  // Escape pops the screen out from under an open field. `repaint` stays tied
  // to visible change, including focus moving, since that redraws the caret.
  var focusMoved = focused !== focusedAtEntry;
  return {
    value: after,
    focused: focused,
    changed: changed,
    repaint: changed || submitted || focusMoved || selected !== wasSelected || cursor !== oldCursor,
    handled: changed || submitted || focused,
    submitted: submitted
  };
}

// Soft-keyboard mode a text field asks the host for: opts.keyboard (or the
// older opts.mode) wins; opts.prose: true is 'prose', the natural-language
// mode (Android: dictation, suggestions, sentence caps; issue #2); anything
// else is 'text' (dictation on, no suggestions: nothing typed is rewritten).
// The terminal asks for 'terminal' (a shell: incognito, no mic) or 'agent'.
function fieldKeyboard(opts) {
  if (opts && (opts.keyboard || opts.mode)) return opts.keyboard || opts.mode;
  return opts && opts.prose ? 'prose' : 'text';
}

function inputField(ctx, env, state, key, opts) {
  opts = opts || {};
  var id = opts.id || key;
  var focusValue = opts.focusValue != null ? opts.focusValue : id;
  var focusKey = opts.focusKey || 'focus';
  var x = opts.x, y = opts.y, w = opts.w, h = opts.h;
  if (opts.rect) { x = opts.rect[0]; y = opts.rect[1]; w = opts.rect[2]; h = opts.rect[3]; }

  // Publish the drawn rect so fieldInput can do outside-tap hit testing from
  // onInput, where no layout has been computed yet.
  if (env.cache) env.cache('_fieldRect:' + id, [x, y, w, h]);

  var before = String(state[key] == null ? '' : state[key]);
  var res = opts.managed
    ? { value: before, focused: opts.focused === true || state[focusKey] === focusValue,
        changed: false, submitted: false }
    : fieldInput(env, state, key, opts);
  var focused = res.focused;
  // Keyboard visibility is a per-frame assertion, so the managed (draw-only)
  // path has to keep making it even though it applies no keystrokes.
  if (opts.managed && focused && env.showKeyboard) {
    env.showKeyboard(fieldKeyboard(opts));
  }
  var submitted = res.submitted;

  var value = String(state[key] == null ? '' : state[key]);
  var display = value || opts.emptyDisplay || '';
  var baseLine = opts.lineWidth || uiControlStroke(env);
  var line = focused ? (opts.focusLineWidth || Math.max(baseLine, uiSize(RULE, env, { min: RULE, max: RULE + 2, px: true }))) : baseLine;
  ctx.setLineWidth(line);
  drawTextField(ctx, env, display, x, y, w, h, id, {
    focused: focused,
    lineWidth: line,
    placeholder: opts.placeholder,
    multiline: opts.multiline,
    verticalAlign: opts.verticalAlign,
    maxLines: opts.maxLines
  });
  ctx.setLineWidth(1);

  return {
    value: value,
    focused: focused,
    changed: value !== before,
    submitted: submitted
  };
}

// Cross-widget user settings. env.state is per widget, so app.settings
// mirrors its settings object into data/settings.json and anything that needs
// a setting (the launcher's "Developer tools" gate) reads it here. Plain
// env.fs, so it works on both hosts. Missing/corrupt file => {}.
var SHARED_SETTINGS_PATH = 'settings.json';

function readSharedSettings(env) {
  if (!env || !env.fs || !env.fs.read) return {};
  var raw = null;
  try { raw = env.fs.read(SHARED_SETTINGS_PATH); } catch (e) { raw = null; }
  if (!raw) return {};
  try {
    var obj = JSON.parse(raw);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    return {};
  }
}

function writeSharedSettings(env, settings) {
  if (!env || !env.fs || !env.fs.write) return false;
  try { return !!env.fs.write(SHARED_SETTINGS_PATH, JSON.stringify(settings || {})); }
  catch (e) { return false; }
}

// Settings "Clock format": true when the user picked 24h. Default 12h, the
// same default app.settings seeds. Every time display reads this so Home,
// Clock and Calendar agree; nothing else keeps its own 12/24h toggle.
var _clock24Memo = { at: 0, val: false };
function clockUses24h(env) {
  // A list of timed rows asks once per row; one settings read per second is plenty.
  var now = Date.now();
  if (now - _clock24Memo.at > 1000) {
    _clock24Memo.val = readSharedSettings(env).clockFormat === '24h';
    _clock24Memo.at = now;
  }
  return _clock24Memo.val;
}

// Time of day in the Settings clock format: "2:05 PM" or "14:05". Takes a
// Date, epoch ms, or (hours, minutes).
function formatClockTime(env, d, m) {
  var h;
  if (m != null) h = d;
  else { if (!(d instanceof Date)) d = new Date(d); h = d.getHours(); m = d.getMinutes(); }
  if (clockUses24h(env)) return pad2(h) + ':' + pad2(m);
  var h12 = h % 12; if (h12 === 0) h12 = 12;
  return h12 + ':' + pad2(m) + ' ' + (h < 12 ? 'AM' : 'PM');
}

var MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A message or mail time stamp: the time of day within the last 24 h (the
// Settings clock format), else "Mar 5".
function formatWhen(env, ts) {
  var d = new Date(ts);
  if (Date.now() - ts < 86400000) return formatClockTime(env, d);
  return MONTH_ABBR[d.getMonth()] + ' ' + d.getDate();
}

// "2026-12-05": the local calendar day of Date d, or its UTC day (all-day
// events are stored at UTC midnight).
function dayKey(d, utc) {
  return utc
    ? d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
    : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

// Today's dayKey by the host clock (env.system.time, which a testbed can pin).
function todayKey(env) {
  var t = env.system && env.system.time;
  return dayKey(t instanceof Date ? t : (typeof t === 'number' ? new Date(t) : new Date()));
}

// "Developer tools" toggle: hides dev/test tiles on the launcher. Default off.
function devToolsEnabled(env) {
  var v = readSharedSettings(env).devTools;
  return v === true || v === 'on';
}

function initState(env, defaults) {
  var s = env.state;
  var keys = Object.keys(defaults);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (s[k] == null) s[k] = defaults[k];
  }
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function formatMs(totalMs) {
  var mins = Math.floor(totalMs / 60000);
  var secs = Math.floor((totalMs % 60000) / 1000);
  return pad2(mins) + ':' + pad2(secs);
}

function formatHMS(totalMs) {
  var hrs = Math.floor(totalMs / 3600000);
  var mins = Math.floor((totalMs % 3600000) / 60000);
  var secs = Math.floor((totalMs % 60000) / 1000);
  if (hrs > 0) return hrs + ':' + pad2(mins) + ':' + pad2(secs);
  return pad2(mins) + ':' + pad2(secs);
}

function formatSec(totalSec) {
  var hrs = Math.floor(totalSec / 3600);
  var mins = Math.floor((totalSec % 3600) / 60);
  var secs = totalSec % 60;
  if (hrs > 0) return hrs + 'h ' + pad2(mins) + 'm ' + pad2(secs) + 's';
  return pad2(mins) + ':' + pad2(secs);
}

// The largest font size from maxFS down to minFS (in steps of `step`, default
// 2) at which text fits maxW; leaves the font set to it and returns it.
function fitFont(ctx, text, maxW, maxFS, minFS, weight, step) {
  step = step || 2;
  for (var fs = maxFS; fs > minFS; fs -= step) {
    ctx.setFont(fs, weight);
    if (ctx.measureText(text).width <= maxW) return fs;
  }
  ctx.setFont(minFS, weight);
  return minFS;
}

function truncateText(ctx, text, maxW) {
  var m = ctx.measureText(text);
  if (m.width <= maxW) return text;
  var ellipsis = '...';
  var eW = ctx.measureText(ellipsis).width;
  var lo = 0, hi = text.length, fit = 0;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (ctx.measureText(text.slice(0, mid)).width <= maxW - eW) {
      fit = mid; lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, fit) + ellipsis;
}

// Pack rows into pages no taller than areaH, in order; [] for no rows. A
// row's height is opts.h(r), default r.h. opts.need(r, i, h): the height that
// must still fit to start r on this page (a heading kept with the row after
// it), default h. opts.dropAtBreak(r): true drops a row that would open a new
// page (a spacer). A row taller than a page gets a page of its own.
function packPages(rows, areaH, opts) {
  opts = opts || {};
  var pages = [], cur = [], used = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], h = opts.h ? opts.h(r) : r.h;
    var need = opts.need ? opts.need(r, i, h) : h;
    if (cur.length && used + need > areaH) {
      pages.push(cur); cur = []; used = 0;
      if (opts.dropAtBreak && opts.dropAtBreak(r)) continue;
    }
    cur.push(r); used += h;
  }
  if (cur.length) pages.push(cur);
  return pages;
}

function clampScroll(scrollY, itemCount, visible) {
  var max = Math.max(0, itemCount - visible);
  if (scrollY < 0) return 0;
  if (scrollY > max) return max;
  return scrollY;
}

// ── layoutY: vertical layout cursor ──
// Tracks y position top-to-bottom. Nest by creating more cursors at the same y.
//   var ly = layoutY(startY);
//   ly.text(ctx, 'Hello', {center: w});  // draw + advance by measured height
//   ly.gap();                             // advance by GAP
//   ly.rule(ctx, w);                      // draw rule + advance by RULE + GAP
//   var ry = ly.reserve(80);              // get y, advance by 80 (draw there yourself)
//   ly.y = env.h - 60;                   // jump to bottom-anchored section
// Nesting for multi-column variable heights:
//   var left = layoutY(ly.y), right = layoutY(ly.y);
//   /* draw into each independently */
//   ly.y = Math.max(left.y, right.y);
function layoutY(startY) {
  var _y = startY;
  return {
    get y() { return _y; },
    set y(v) { _y = v; },
    advance: function(h) { _y += h; return _y; },
    gap: function(n) { _y += (n != null ? n : GAP); return _y; },
    rule: function(ctx, w, x) {
      x = x || 0;
      ctx.fillRect(x, _y, w, RULE);
      _y += RULE + GAP;
      return _y;
    },
    text: function(ctx, str, opts) {
      opts = opts || {};
      var m = ctx.measureText(str);
      var tx = opts.x || 0;
      if (opts.center) tx = Math.floor((opts.center - m.width) / 2) + (opts.x || 0);
      else if (opts.right) tx = opts.right - m.width;
      ctx.fillText(str, tx, _y);
      _y += m.height + (opts.gap != null ? opts.gap : 0);
      return m;
    },
    reserve: function(h) { var prev = _y; _y += h; return prev; }
  };
}

// ── layoutX: column geometry (stateless) ──
// Returns arrays of {x, w} spans for grid and split layouts.
//   var lx = layoutX(PAD, env.w - PAD * 2);
//   var c = lx.cols(3);           // 3 equal columns
//   var c = lx.cols(3, GAP);      // 3 equal columns with GAP between
//   var c = lx.split([40, -1, 60]);        // fixed 40, stretch, fixed 60
//   var c = lx.split([0.3, 0.7]);          // 30% / 70%
//   var c = lx.split([40, -1, 60], GAP);   // with gaps between
function layoutX(startX, totalW) {
  return {
    x: startX,
    w: totalW,
    cols: function(n, gap) {
      gap = gap || 0;
      var cellW = Math.floor((totalW - gap * (n - 1)) / n);
      var result = [];
      for (var i = 0; i < n; i++) {
        result.push({ x: startX + i * (cellW + gap), w: cellW });
      }
      return result;
    },
    split: function(sizes, gap) {
      gap = gap || 0;
      var totalGap = gap * (sizes.length - 1);
      var available = totalW - totalGap;
      // Sum fixed and fractional, find flex slots (-1)
      var fixedSum = 0;
      var fracSum = 0;
      var flexCount = 0;
      for (var i = 0; i < sizes.length; i++) {
        if (sizes[i] === -1) flexCount++;
        else if (sizes[i] > 0 && sizes[i] < 1) fracSum += sizes[i];
        else fixedSum += sizes[i];
      }
      // Resolve fractional to pixels first
      var resolved = [];
      var fracAvailable = available - fixedSum;
      for (var i = 0; i < sizes.length; i++) {
        if (sizes[i] === -1) resolved.push(-1);
        else if (sizes[i] > 0 && sizes[i] < 1) resolved.push(Math.floor(sizes[i] * fracAvailable / (fracSum || 1)));
        else resolved.push(sizes[i]);
      }
      // Compute remaining for flex slots
      var usedByResolved = 0;
      for (var i = 0; i < resolved.length; i++) {
        if (resolved[i] !== -1) usedByResolved += resolved[i];
      }
      var flexW = flexCount > 0 ? Math.floor((available - usedByResolved) / flexCount) : 0;
      // Build result
      var result = [];
      var cx = startX;
      for (var i = 0; i < resolved.length; i++) {
        var w = resolved[i] === -1 ? flexW : resolved[i];
        result.push({ x: cx, w: w });
        cx += w + gap;
      }
      return result;
    }
  };
}

// ── flowRow: wrapping tag/chip layout ──
// Lays out variable-width items left-to-right, wrapping to new rows.
// opts: { items, x, y, w, rowH, gap, render(item, i, x, y, w, h) }
// If render is omitted, items are drawn as buttons (strings → drawButton).
// Returns total height consumed.
function flowRow(ctx, env, opts) {
  var items = opts.items;
  var ox = opts.x || 0;
  var oy = opts.y || 0;
  var areaW = opts.w;
  var rowH = opts.rowH || Math.max(36, FONT.small + GAP * 2);
  var gap = opts.gap != null ? opts.gap : GAP;
  var renderFn = opts.render;

  var cx = ox;
  var cy = oy;
  var maxY = cy + rowH;

  for (var i = 0; i < items.length; i++) {
    var itemW;
    if (renderFn) {
      // Measure pass: render function must accept a null ctx for measuring,
      // or we estimate. For simplicity, require items to have a .w property
      // or be strings we can measure.
      if (typeof items[i] === 'string') {
        itemW = ctx.measureText(items[i]).width + PAD;
      } else if (items[i] && items[i].w) {
        itemW = items[i].w;
      } else {
        itemW = rowH; // fallback square
      }
    } else {
      itemW = ctx.measureText(items[i]).width + PAD;
    }

    // Wrap if needed
    if (cx + itemW > ox + areaW && cx > ox) {
      cx = ox;
      cy += rowH + gap;
    }

    if (renderFn) {
      renderFn(items[i], i, cx, cy, itemW, rowH);
    } else {
      // Default: draw as pill button
      drawButton(ctx, env, items[i], cx, cy, itemW, rowH, 'flow_' + i);
    }

    cx += itemW + gap;
    maxY = cy + rowH;
  }

  return maxY - oy;
}

// ── spendGesture / gestureSpent: one finger, one navigation ──
// The end of a drag is reported twice: the drag event with ended=true, and a
// separate swipe/fling pulse for the same finger. A widget that runs its own
// live transition off the drag consumes the gesture there, and the shared list
// helpers below would then count the fling as a *second* step -- that is what
// made swiping out of a page skip the next one. Any widget that handles a
// gesture itself calls spendGesture(env) to mark it; the helpers treat a swipe
// belonging to a spent finger as already handled. The mark is touch.gestureId,
// which the input layer bumps on every DOWN -- the down coordinates do NOT
// identify a gesture (two swipes made the same way share them, which marked the
// *next* gesture spent as well and dropped its page).
function spendGesture(env) {
  var t = (env.input && env.input.touch) || {};
  if (!t.gestureId || !env.cache) return false;
  env.cache('_spentGesture', t.gestureId);
  return true;
}

function gestureSpent(env) {
  if (!env.cache) return false;
  var spent = env.cache('_spentGesture');
  var t = (env.input && env.input.touch) || {};
  return !!spent && spent === t.gestureId;
}

// ── scrollListInput / pageListInput: the input half of the list helpers ──
// Same split as fieldInput/inputField: a widget with onInput calls these from
// the handler and passes `managed: true` to the drawing call so the list is not
// scrolled twice. Only render can measure how many rows fit, so it publishes
// the counts through env.cache for these to clamp against.
function scrollListInput(env, opts) {
  opts = opts || {};
  var key = opts.stateKey || 'scrollY';
  var s = env.state;
  var meta = (env.cache && env.cache('_scrollList:' + key)) || {};
  var count = opts.count != null ? opts.count : (meta.count || 0);
  var visible = opts.visibleCount || meta.visibleCount || 1;
  var input = env.input || {};
  var before = s[key] || 0;
  var scrollY = before;

  // `handled` is "a scroll gesture was recognised and consumed"; `changed` is
  // "the position actually moved". They differ at the ends of the list, and
  // that gap is a real bug under bubbling: a swipe at the bottom moves nothing,
  // so `changed` is false, which reads as "not mine" and lets the parent handle
  // the same swipe again. Keep them separate rather than collapsing -- a
  // repaint costs an e-ink refresh, so `handled` must not imply `repaint`.
  var handled = false;
  var sw = input.swipe;
  if (sw && sw.active && gestureSpent(env)) {
    handled = true;  // the widget already scrolled on this finger
  } else if (sw && sw.active) {
    if (sw.dir === 'up') { scrollY += 1; handled = true; }
    if (sw.dir === 'down') { scrollY -= 1; handled = true; }
  }
  var k = input.key;
  if (k === 'ArrowDown') { scrollY += 1; handled = true; }
  if (k === 'ArrowUp') { scrollY -= 1; handled = true; }
  if (k === 'PageDown') { scrollY += visible; handled = true; }
  if (k === 'PageUp') { scrollY -= visible; handled = true; }

  s[key] = clampScroll(scrollY, count, visible);
  var changed = s[key] !== before;
  // repaint mirrors changed so the result can be returned straight from
  // onInput; the runner reads .repaint (falling back to .changed).
  return { scrollY: s[key], changed: changed, repaint: changed, handled: handled };
}

// ── pageSwipeInput: a page that follows the finger ──
// On an LCD (layer cadence "vsync") a horizontal drag slides the page with the
// finger and lets go with a short settle, the way a phone launcher pages. The
// compositor does the motion (env.layers.swipe / swipeReveal / swipeEnd): it
// snapshots the outgoing page, the widget renders the incoming one ONCE when
// the drag passes the start threshold, and every frame after that is C moving
// two bitmaps. On e-ink (cadence "ink") this returns null and callers keep
// the one-refresh swipe: no frame of a page in motion ever reaches the panel.
//
// Call it with each input event (pageListInput does). Returns null when the
// event is not part of a live page drag, else
//   { page, changed, repaint, handled }   (onInput-ready, like pageListInput)
// opts: { stateKey, total, wrap, y, h, min, max, layerKey }
//   y/h  the band that slides, widget-local (chrome above/below stays put)
//   min/max  page bounds when they are not 0..total-1 (a launcher's -1 page)
//   layerKey(page)  the env.layer key the widget draws that page under; when
//        the neighbor is already drawn there (a prefetch), the slide starts
//        from those pixels and no render lands on the gesture
// One finger is one page change: the end of a live drag spends the gesture,
// so the fling the kernel reports for the same finger does not page again.
function layersAnimate(env) {
  var L = env && env.layers;
  if (!L) return false;
  if (typeof L.cadence === 'function') return L.cadence() !== 'ink';
  return !isEinkSlow(env);
}

// How far a page that follows the finger must have gone, when the finger
// lifts without a fling, to turn: past half, as on iOS/Android pagers. At
// 16% (the e-ink release rule, uiPagerInput) a peek at the next page that
// stopped and lifted turned it. A flick turns from any distance (the
// kernel's swipe, the engine's quick/flung rules).
// The page offset for finger travel dx with the drag's start slop taken out:
// 0 within slop of the down point, then 1:1 with the finger.
function _swipeSlopOff(dx, slop) { return dx > slop ? dx - slop : dx < -slop ? dx + slop : 0; }
function _swipeFar(env) { return Math.max(72, Math.round((env.w || 600) * 0.5)); }

// Tell the engine where the live page band is, so a finger moving sideways
// in it starts the slide on the frame clock even while this JS thread is busy
// (pageSwipeInput then joins that drag). Same conditions as pageSwipeInput:
// LCD, full width, an input path that takes live drags, and a page that way.
function _pageListBand(env, key, y, h, page, total, wrap) {
  var L = env.layers;
  if (!L || typeof L.swipeBand !== 'function' || !env.cache || !env.cache('_pageListLive:' + key)) return;
  if (!layersAnimate(env) || (env.screen && env.screen.w && env.w < env.screen.w)) return;
  var dirs = (wrap || page < total - 1 ? 1 : 0) | (wrap || page > 0 ? 2 : 0);
  if (total > 1 && dirs) L.swipeBand(y, h, dirs, _swipeFar(env));
}

// viewSlide(env, dir[, band]) -> bool: an in-app screen change (s.view =
// 'detail') slides like a nav push (dir 1, from the right) or pop (-1), on
// the same engine path: the screen on display becomes the outgoing snapshot
// and the next render is the incoming page. band {y, h}: slide only that
// strip (a tab's content under a tab bar that stays put). Call it from
// onInput right before changing the state, and return a repaint. A cut on
// INK, embedded, or when a slide is already running.
function viewSlide(env, dir, band) {
  var L = env && env.layers;
  if (!dir || !L || typeof L.swipeReveal !== 'function' || !layersAnimate(env)) return false;
  if (env.embedded || (env.screen && env.screen.w && env.w < env.screen.w)) return false;
  if (typeof L.settling === 'function' && L.settling()) return false;
  dir = dir > 0 ? 1 : -1;
  var y = band && band.y > 0 ? Math.round(band.y) : 0;
  var h = band && band.h > 0 ? Math.round(band.h) : env.h - y;
  if (!L.swipe(0, y, h)) return false;
  if (!L.swipeReveal(dir)) { L.swipeEnd(0); return false; }
  L.swipeEnd(dir);
  return true;
}

function pageSwipeInput(env, opts) {
  var L = env && env.layers;
  if (!L || typeof L.swipe !== 'function' || typeof L.swipeReveal !== 'function' ||
      typeof L.swipeEnd !== 'function' || !env.cache) return null;
  opts = opts || {};
  var key = opts.stateKey || 'page';
  var gkey = '_pageSwipe:' + key;
  var s = env.state;
  var input = env.input || {};
  var drag = input.drag || {};
  var sw = input.swipe || {};
  var touch = input.touch || {};
  var g = env.cache(gkey) || null;
  var lo = opts.min != null ? opts.min : 0;
  var hi = opts.max != null ? opts.max : Math.max(1, opts.total || 1) - 1;
  var span = hi - lo + 1;

  if (g) {
    var cancel = touch.type === 'cancel';
    var sameFinger = !touch.gestureId || touch.gestureId === g.gid;
    if (sameFinger && drag.active && !drag.ended && !sw.active && !cancel) {
      g.dx = (drag.x || 0) - (drag.startX || 0);
      env.cache(gkey, g);
      L.swipe(_swipeSlopOff(g.dx, g.slop || 0), g.y, g.h);
      return { page: s[key], changed: false, repaint: false, handled: true };
    }
    // Release (a dragend or the fling), a cancel, or a new finger whose
    // predecessor never reported its end: settle the slide one way or back.
    // An armed swipe was settled by the engine on the finger's own UP (or is
    // now): its answer stands, whatever these older events say.
    var native = typeof L.swipeResult === 'function' ? L.swipeResult() : 0;
    var same = g.dir > 0 ? g.dx < 0 : g.dx > 0;
    var fling = sameFinger && sw.active &&
                (g.dir > 0 ? sw.dir === 'left' : sw.dir === 'right');
    var far = Math.abs(g.dx) >= _swipeFar(env);
    var commit = native ? native === 2 : !cancel && same && (far || fling);
    if (!native) L.swipeEnd(commit ? g.dir : 0);
    if (!commit) s[key] = g.from;
    env.cache(gkey, null);
    if (sameFinger) spendGesture(env);
    // A commit repaints once: the page under the finger is already the new
    // one (rendered at the reveal), but the indicator kept the old number
    // (_shownPage). A cancel must not swap the neighbor mid-slide -- the
    // engine asks for one render when the page is back in place.
    if (sameFinger) return { page: s[key], changed: false, repaint: commit, handled: true };
    g = null;  // a new finger: fall through and let it start its own drag
  }

  if (!layersAnimate(env) || !drag.active || drag.ended || gestureSpent(env)) return null;
  // The compositor slides full framebuffer rows, so only a full-width page
  // may use it; a pager in a column would drag its neighbors along.
  if (env.screen && env.screen.w && env.w < env.screen.w) return null;
  var y = opts.y || 0;
  var h = opts.h || env.h;
  // Only a drag that starts on the page band; one on the header or the pager
  // row is somebody else's.
  if (drag.startY != null && (drag.startY < y || drag.startY >= y + h)) return null;
  var dx = (drag.x || 0) - (drag.startX || 0);
  var dy = (drag.y || 0) - (drag.startY || 0);
  if (!(Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.15)) return null;
  var step = dx < 0 ? 1 : -1;
  var from = s[key] || 0;
  var to = from + step;
  if (opts.wrap) to = ((to - lo) % span + span) % span + lo;
  else if (to < lo || to > hi) return null;   // at an end: the plain swipe says no
  // The kernel calls it a drag only once the finger is dragStart px out (48
  // on an iPad): the page starts from rest there and trails the finger by
  // that much, instead of jumping to it on the first frame.
  var slop = Math.abs(dx);
  if (!L.swipe(0, y, h)) return null;
  var revealed = L.swipeReveal(step, opts.layerKey ? opts.layerKey(to) : undefined);
  if (!revealed) { L.swipeEnd(0); return null; }
  // From here the engine moves the page from the finger's own samples and
  // settles it on the UP, so a busy JS thread freezes neither (an engine
  // without swipeArm, or a finger already lifted, keeps the JS path below).
  if (typeof L.swipeArm === 'function') L.swipeArm(step, drag.startX || 0, drag.startY || 0, _swipeFar(env), slop);
  env.cache(gkey, { gid: touch.gestureId || 0, from: from, to: to, dir: step,
                    dx: dx, slop: slop, y: y, h: h });
  s[key] = to;
  // 2: the neighbor came from its cached page; the engine renders once after
  // the settle. Otherwise render it now, while the finger is down; the
  // compositor kept the outgoing page before this state change.
  if (revealed === 2) return { page: to, changed: true, repaint: false, handled: true };
  return { page: to, changed: true, repaint: true, handled: true };
}

function pageListInput(env, opts) {
  opts = opts || {};
  var key = opts.stateKey || 'page';
  // A ui.pageList laid out under this key: its pager takes the input.
  var tree = env && env.cache && env.cache(_uiPagerKey(env, key)) ? uiPagerInput(env, key, opts) : null;
  if (tree) return tree;
  var s = env.state;
  var meta = (env.cache && env.cache('_pageList:' + key)) || {};
  var total = Math.max(1, opts.totalPages || meta.totalPages || 1);
  var wrap = opts.wrap != null ? opts.wrap : !!meta.wrap;
  var input = env.input || {};
  var before = s[key] || 0;
  var page = before;
  // Press feedback is a two-frame state transition even though DOWN itself is
  // not a navigation command. Widgets with onInput otherwise suppress the
  // runtime's default DOWN/UP repaint and retained pager controls never see
  // their active/inactive targets.
  var touchDown = !!(input.touch && input.touch.down);
  var pagerPressed = touchDown &&
    (input.pressed === '_page_prev' || input.pressed === '_page_next')
    ? input.pressed : null;
  var pressKey = '_pageListPress:' + key;
  var oldPressed = env.cache ? (env.cache(pressKey) || null) : null;
  var pressChanged = oldPressed !== pagerPressed;
  if (pressChanged && env.cache) env.cache(pressKey, pagerPressed);

  // Live page drag (LCD only). Needs the band pageList drew, so a widget that
  // calls this without drawing a pageList keeps the plain swipe.
  if (meta.y != null && opts.live !== false) {
    // pageList declares its band to the engine only for a key whose input
    // goes through here (see _pageListBand).
    if (env.cache && !env.cache('_pageListLive:' + key)) env.cache('_pageListLive:' + key, true);
    var live = pageSwipeInput(env, { stateKey: key, total: total, wrap: wrap,
                                     y: meta.y, h: meta.h,
                                     layerKey: meta.layer ? function(p) { return _pageListLayerKey(key, p); } : undefined });
    if (live) return { page: live.page, totalPages: total, changed: live.changed,
                       repaint: live.repaint || pressChanged, handled: live.handled };
  }

  // See scrollListInput: `handled` means a page gesture was consumed, which
  // stays true on the first and last page where `changed` goes false.
  var handled = false;
  var sw = input.swipe;
  var dr = input.drag;
  if (sw && sw.active && gestureSpent(env)) {
    handled = true;  // the widget already paged on this finger
  } else if (sw && sw.active) {
    if (sw.dir === 'left') { page += 1; handled = true; }
    if (sw.dir === 'right') { page -= 1; handled = true; }
    // One finger, one page: a dragend reported for it after the fling must
    // not page again.
    if (handled) spendGesture(env);
  } else if (dr && dr.ended && meta.y != null && opts.live !== false && !gestureSpent(env) &&
             (dr.startY == null || (dr.startY >= meta.y && dr.startY < meta.y + meta.h))) {
    // A slow drag across the page band (no fling) pages on release too. This
    // is the e-ink path: nothing moved while the finger was down, and the
    // page turns in the one refresh after it lifts.
    var ddx = (dr.x || 0) - (dr.startX || 0);
    var ddy = (dr.y || 0) - (dr.startY || 0);
    if (Math.abs(ddx) >= Math.max(72, Math.round((env.w || 600) * 0.16)) &&
        Math.abs(ddx) > Math.abs(ddy) * 1.15) {
      page += ddx < 0 ? 1 : -1;
      handled = true;
      spendGesture(env);
    }
  }
  var k = input.key;
  if (k === 'ArrowRight' || k === 'ArrowDown') { page += 1; handled = true; }
  if (k === 'ArrowLeft' || k === 'ArrowUp') { page -= 1; handled = true; }
  if (input.hit === '_page_next') { page += 1; handled = true; }
  if (input.hit === '_page_prev') { page -= 1; handled = true; }

  if (wrap) page = ((page % total) + total) % total;
  else page = Math.max(0, Math.min(page, total - 1));
  s[key] = page;
  var changed = page !== before;
  return { page: page, totalPages: total, changed: changed,
           repaint: changed || pressChanged, handled: handled };
}

// ── scrollList: item-by-item scrollable list ──
// opts: { items, y, h, rowH, renderItem(i,x,y,w), stateKey, reverse, margin, managed }
function scrollList(ctx, env, opts) {
  var items = opts.items;
  var count = typeof items === 'number' ? items : items.length;
  var areaY = opts.y;
  var areaH = opts.h;
  var rowH = opts.rowH;
  var margin = opts.margin != null ? opts.margin : PAD;
  var key = opts.stateKey || 'scrollY';
  var reverse = opts.reverse || false;
  var s = env.state;

  var visibleCount = Math.floor(areaH / rowH);
  if (visibleCount < 1) visibleCount = 1;
  var maxScroll = Math.max(0, count - visibleCount);

  // Publish what scrollListInput needs to clamp against.
  if (env.cache) env.cache('_scrollList:' + key, { count: count, visibleCount: visibleCount });

  // Input: swipe up/down, ArrowUp/Down, PageUp/Down
  if (!opts.managed) {
    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'up') s[key] = (s[key] || 0) + 1;
      if (sw.dir === 'down') s[key] = (s[key] || 0) - 1;
    }
    var k = env.input.key;
    if (k === 'ArrowDown') s[key] = (s[key] || 0) + 1;
    if (k === 'ArrowUp') s[key] = (s[key] || 0) - 1;
    if (k === 'PageDown') s[key] = (s[key] || 0) + visibleCount;
    if (k === 'PageUp') s[key] = (s[key] || 0) - visibleCount;
  }

  // Clamp
  if (s[key] == null) s[key] = 0;
  s[key] = clampScroll(s[key], count, visibleCount);
  var scrollY = s[key];

  // Clip and render visible items
  ctx.clip(0, areaY, env.w, areaH);
  var areaW = env.w - margin * 2;
  for (var vi = 0; vi < visibleCount && vi + scrollY < count; vi++) {
    var idx = reverse ? (count - 1 - scrollY - vi) : (scrollY + vi);
    var iy = areaY + vi * rowH;
    opts.renderItem(idx, margin, iy, areaW);
  }
  ctx.unclip();

  return { scrollY: scrollY, visibleCount: visibleCount, maxScroll: maxScroll };
}

function _pageListLayerKey(key, page) { return 'pl:' + key + ':' + page; }

// ── pageList: page-by-page navigation with render loop ──
// opts: { items, y, h, rowH, renderItem(i,x,y,w), cols, stateKey, wrap, margin,
//         version }
// version (opt-in): what the pages show besides their items' indexes, as any
// JSON value or a function(page) -> value. With it each page is kept as an
// env.layer and only redrawn when that changes; renderItem must then draw
// nothing that the version does not cover (a clock, a loading icon).
function pageList(ctx, env, opts) {
  var items = opts.items;
  var count = typeof items === 'number' ? items : items.length;
  var areaY = opts.y;
  var areaH = opts.h;
  var rowH = opts.rowH;
  var cols = opts.cols || 1;
  var margin = opts.margin != null ? opts.margin : PAD;
  var key = opts.stateKey || 'page';
  var wrap = opts.wrap || false;
  var s = env.state;

  var areaW = env.w - margin * 2;
  var cellW = Math.floor(areaW / cols);
  var rowsPerPage = Math.floor(areaH / rowH);
  if (rowsPerPage < 1) rowsPerPage = 1;
  var perPage = rowsPerPage * cols;
  var totalPages = Math.max(1, Math.ceil(count / perPage));

  // Publish what pageListInput needs to clamp against.
  var kept = opts.version !== undefined && !!env.layer;
  if (env.cache) env.cache('_pageList:' + key, { totalPages: totalPages, perPage: perPage, wrap: wrap,
                                                 y: areaY, h: areaH, layer: kept });

  // Input: swipe left/right, ArrowLeft/Right, Space
  if (!opts.managed) {
    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') s[key] = (s[key] || 0) + 1;
      if (sw.dir === 'right') s[key] = (s[key] || 0) - 1;
    }
    var k = env.input.key;
    if (k === 'ArrowRight' || k === 'ArrowDown') s[key] = (s[key] || 0) + 1;
    if (k === 'ArrowLeft' || k === 'ArrowUp') s[key] = (s[key] || 0) - 1;
  }

  // Clamp or wrap
  if (s[key] == null) s[key] = 0;
  if (wrap) {
    s[key] = ((s[key] % totalPages) + totalPages) % totalPages;
  } else {
    if (s[key] < 0) s[key] = 0;
    if (s[key] >= totalPages) s[key] = totalPages - 1;
  }
  var page = s[key];
  _pageListBand(env, key, areaY, areaH, page, totalPages, wrap);

  // Render items for current page
  var drawPage = function(p) {
    return function() {
      var start = p * perPage;
      var end = Math.min(start + perPage, count);
      ctx.clip(0, areaY, env.w, areaH);
      for (var i = start; i < end; i++) {
        var pi = i - start;
        var col = pi % cols;
        var row = Math.floor(pi / cols);
        var ix = margin + col * cellW;
        var iy = areaY + row * rowH;
        opts.renderItem(i, ix, iy, cellW);
      }
      ctx.unclip();
    };
  };
  if (kept) {
    // Kept pages: each page is an env.layer, replayed while its version (the
    // widget's opts.version, or opts.version(page)) and the geometry hold;
    // the pressed zone is part of the current page's version. On VSYNC both
    // neighbours are drawn ahead, so a live swipe slides cached pixels.
    var band = { x: 0, y: areaY, w: env.w, h: areaH };
    var pressed = (env.input && env.input.pressed) || null;
    if (pressed === '_page_prev' || pressed === '_page_next') pressed = null;  // the indicator's
    var pageVersion = function(p, pr) {
      var v = typeof opts.version === 'function' ? opts.version(p) : opts.version;
      return [v, p, count, perPage, cols, rowH, margin, env.w, areaY, areaH, pr];
    };
    env.layer(_pageListLayerKey(key, page), band, pageVersion(page, pressed), drawPage(page));
    if (layersAnimate(env)) {
      for (var d = -1; d <= 1; d += 2) {
        var nb = page + d;
        if (wrap) nb = ((nb % totalPages) + totalPages) % totalPages;
        if (nb < 0 || nb >= totalPages || nb === page) continue;
        env.layer(_pageListLayerKey(key, nb), band, pageVersion(nb, null), drawPage(nb), { prefetch: true });
      }
    }
  } else {
    drawPage(page)();
  }

  // Handle page indicator hit zones
  if (!opts.managed) {
    var step = env.input.hit === '_page_prev' ? -1
             : env.input.hit === '_page_next' ? 1 : 0;
    // Tapping an arrow follows the same wrap rule as swiping does; it used to
    // clamp while the swipe wrapped.
    if (step) s[key] = wrap ? ((page + step) % totalPages + totalPages) % totalPages
                            : Math.max(0, Math.min(totalPages - 1, page + step));
  }

  // Page indicator
  if (opts.indicator !== false && totalPages > 1) {
    drawPageIndicator(ctx, env, _shownPage(env, key, s[key]), totalPages, margin, areaY + areaH,
                      env.w - margin * 2, uiPagerHeight(env), { wrap: wrap });
  }

  return { page: s[key], totalPages: totalPages, perPage: perPage };
}

// ── drawPageIndicator: < ○ ● ○ > with tappable left/right halves ──
// env is optional — if provided, registers hitZones for prev/next
// The indicator's geometry, shared by drawPageIndicator and
// ui.pagerIndicator. Layout and interaction use different bounds at the
// physical footer: the glyphs stay inside the rounded-corner safe area, while
// each target keeps the familiar full-screen half and extends to the bottom
// edge.
function _pagerIndicatorGeom(env, page, total, x, y, w, h, opts) {
  var footerDocked = !!(env && env.h && env.w &&
                        y + h >= env.h - uiFooterBottomPad(env));
  if (footerDocked) {
    var safeX = uiFooterHorizontalInset(env);
    x = safeX;
    w = env.w - safeX * 2;
    y = env.h - uiFooterBottomPad(env) - h;
  }
  var g = { x: x, y: y, w: w, h: h, footerDocked: footerDocked };
  g.hitX = footerDocked ? 0 : x;
  g.hitW = footerDocked ? env.w : w;
  g.hitHalfW = Math.floor(g.hitW / 2);
  var hitLift = footerDocked
    ? uiSize(24, env, { min: 20, max: 36, gain: 0.7 }) : 0;
  g.hitY = Math.max(0, y - hitLift);
  g.hitH = footerDocked ? env.h - g.hitY : h;
  // A wrapping pager has no ends. Hiding the arrows at page 0 and the last
  // page then tells the user "you cannot go that way" while a swipe in the
  // same direction wraps happily -- the chrome and the input disagreed.
  // Callers that clamp (the default) keep the hide-at-the-ends look.
  g.wraps = !!(opts && opts.wrap);
  g.hasPrev = g.wraps || page > 0;
  g.hasNext = g.wraps || page < total - 1;
  g.prevHit = { x: g.hitX, y: g.hitY, w: g.hitHalfW, h: g.hitH };
  g.nextHit = { x: g.hitX + g.hitHalfW, y: g.hitY, w: g.hitW - g.hitHalfW, h: g.hitH };
  var insetY = Math.max(4, Math.floor(h * 0.08));
  var innerY = y + insetY;
  var innerH = Math.max(28, h - insetY * 2);
  g.arrowW = uiIconSize(env, 44, { min: 36, max: 56, gain: 0.6 });
  g.centerW = w - g.arrowW * 2;
  g.midY = innerY + Math.floor(innerH / 2);
  g.arrowH = Math.min(innerH, g.arrowW);
  g.arrowY = g.midY - Math.floor(g.arrowH / 2);
  g.activeH = footerDocked
    ? uiPagerHeight(env, { base: 72, min: 72, max: 96 }) : innerH;
  g.activeY = g.midY - Math.floor(g.activeH / 2);
  g.activeRadius = uiSize(10, env, { min: 10, max: 18, gain: 0.7 });
  g.centerCx = x + g.arrowW + Math.floor(g.centerW / 2);
  if (total <= 6) {
    g.dotR = uiIconSize(env, 7, { min: 6, max: 10, gain: 0.8 });
    g.dotGap = uiIconSize(env, 10, { min: 8, max: 14, gain: 0.8 });
    g.dotsW = total * g.dotR * 2 + (total - 1) * g.dotGap;
    g.dotsX = g.centerCx - Math.floor(g.dotsW / 2);
    g.activeCx = g.dotsX + page * (g.dotR * 2 + g.dotGap) + g.dotR;
  }
  return g;
}

function drawPageIndicator(ctx, env, page, total, x, y, w, h, opts) {
  if (total <= 1) return;

  var g = _pagerIndicatorGeom(env, page, total, x, y, w, h, opts);
  x = g.x; y = g.y; w = g.w;
  var hitX = g.hitX, hitW = g.hitW, hitHalfW = g.hitHalfW, hitY = g.hitY, hitH = g.hitH;
  var retainedArrows = layersAnimate(env);
  var wraps = g.wraps, hasPrev = g.hasPrev, hasNext = g.hasNext;
  // Use the live DOWN state, not input.pressed. The latter names the gesture
  // owner and can survive into the UP repaint that changes pages, baking an
  // inverted half-pager into the base under native-only settle frames.
  var prevPressed = !!(env && hasPrev &&
                       pressing(env, hitX, hitY, hitHalfW, hitH));
  var nextPressed = !!(env && hasNext &&
                       pressing(env, hitX + hitHalfW, hitY,
                                hitW - hitHalfW, hitH));
  var arrowW = g.arrowW, midY = g.midY, arrowH = g.arrowH, arrowY = g.arrowY;
  var activeH = g.activeH, activeY = g.activeY;

  function retainedArrow(side, visible, pressed, arrowX,
                         activeX, activeW, fromVisible) {
    var keyBase = '_pagerArrow:' + side + ':' + Math.round(x) + ':' +
                  Math.round(y) + ':' + total;
    var key = keyBase + ':normal';
    var activeBgKey = keyBase + ':activeBg';
    var activeIconKey = keyBase + ':activeIcon';
    var cx = arrowX + arrowW / 2;
    var cy = arrowY + arrowH / 2;
    var activeCx = activeX + activeW / 2;
    var activeRadius = uiSize(10, env, { min: 10, max: 18, gain: 0.7 });
    env.layers.card(key, {
      cx: cx, cy: cy, w: arrowW, h: arrowH,
      icon: side === 'left' ? 'chevron_left' : 'chevron_right',
      labelColor: THEME.ink, opacity: visible && !pressed ? 1 : 0,
      scale: pressed ? 0.84 : 1, z: 30011
    });
    env.layers.card(activeBgKey, {
      cx: activeCx, cy: midY, w: activeW, h: activeH,
      radius: activeRadius, fill: THEME.ink, border: THEME.ink,
      opacity: visible && pressed ? 1 : 0,
      scale: pressed ? 1 : 0.98, z: 30010
    });
    env.layers.card(activeIconKey, {
      cx: cx, cy: cy, w: arrowW, h: arrowH,
      icon: side === 'left' ? 'chevron_left' : 'chevron_right',
      labelColor: THEME.bg, opacity: visible && pressed ? 1 : 0,
      scale: pressed ? 1 : 0.84, z: 30012
    });
    var cacheKey = '_pagerArrowState:' + keyBase;
    var old = env.cache ? env.cache(cacheKey) : null;
    var target = { visible: !!visible, pressed: !!pressed };
    var tr = opts && opts.transition;
    if (tr && tr.interactive && fromVisible !== visible &&
        typeof env.layers.swipeMove === 'function') {
      // A boundary arrow is chrome state, so scrub its appearance from the
      // same native PRESENT progress as the page and reverse it on cancel.
      env.layers.swipeMove(key, cx, cy, cx, cy,
                           fromVisible ? 1 : 0, visible ? 1 : 0, 1, 1);
    } else if (old && (old.visible !== target.visible || old.pressed !== target.pressed)) {
      var visibilityChanged = old.visible !== target.visible;
      var duration = visibilityChanged ? 180 : (pressed ? 55 : 90);
      env.layers.to(key, {
        cx: cx, cy: cy,
        opacity: visible && !pressed ? 1 : 0,
        scale: pressed ? 0.84 : 1,
        duration: duration,
        ease: 'ease'
      });
      env.layers.to(activeBgKey, {
        cx: activeCx, cy: midY,
        opacity: visible && pressed ? 1 : 0,
        scale: pressed ? 1 : 0.98,
        duration: duration,
        ease: 'ease'
      });
      env.layers.to(activeIconKey, {
        cx: cx, cy: cy,
        opacity: visible && pressed ? 1 : 0,
        scale: pressed ? 1 : 0.84,
        duration: duration,
        ease: 'ease'
      });
    }
    if (env.cache) env.cache(cacheKey, target);
  }

  if (retainedArrows) {
    // Both layers stay declared at the boundaries. A hidden chevron therefore
    // has a retained zero-opacity PRESENT value to animate from/to instead of
    // being destroyed on the frame where it should fade out.
    var transition = opts && opts.transition;
    var fromPage = transition && transition.from != null ? transition.from : page;
    retainedArrow('left', hasPrev, prevPressed, x,
                  hitX, hitHalfW, wraps || fromPage > 0);
    retainedArrow('right', hasNext, nextPressed,
                  x + w - arrowW, hitX + hitHalfW, hitW - hitHalfW,
                  wraps || fromPage < total - 1);
  } else {
    if (hasPrev) {
      if (prevPressed) {
        ctx.fillRoundRect(hitX, activeY, hitHalfW, activeH,
                          uiSize(10, env, { min: 10, max: 18, gain: 0.7 }));
        ctx.setColor(THEME.bg);
      }
      drawIcon(ctx, 'chevron_left', x, arrowY, arrowW, arrowH);
      if (prevPressed) ctx.setColor(THEME.ink);
    }
    if (hasNext) {
      if (nextPressed) {
        ctx.fillRoundRect(hitX + hitHalfW, activeY,
                          hitW - hitHalfW, activeH,
                          uiSize(10, env, { min: 10, max: 18, gain: 0.7 }));
        ctx.setColor(THEME.bg);
      }
      drawIcon(ctx, 'chevron_right', x + w - arrowW, arrowY, arrowW, arrowH);
      if (nextPressed) ctx.setColor(THEME.ink);
    }
  }

  // Center: dots (≤6) or "N / M" text (>6)
  var centerCx = g.centerCx;

  if (total <= 6) {
    var dotR = g.dotR, dotGap = g.dotGap, dx = g.dotsX, activeCx = g.activeCx;
    var animateMarker = layersAnimate(env);
    for (var p = 0; p < total; p++) {
      var px = dx + p * (dotR * 2 + dotGap);
      var dotCx = px + dotR;
      if (p === page && !animateMarker) {
        ctx.fillCircle(dotCx, midY, dotR);
      } else {
        ctx.drawCircle(dotCx, midY, dotR);
      }
    }
    if (animateMarker) {
      // The selected dot is a retained layer on fast-refresh panels. A page
      // change repaints JS once to draw the new content, then C glides this
      // marker to the new slot while JS sleeps. Geometry is part of the key so
      // two pagers owned by one widget do not collide.
      var markerKey = '_pager:' + Math.round(x) + ':' + Math.round(y) + ':' + total;
      env.layers.card(markerKey, {
        cx: activeCx, cy: midY,
        w: dotR * 2, h: dotR * 2, radius: dotR,
        fill: THEME.ink, border: THEME.ink, z: 30000
      });
      var cacheKey = '_pagerTarget:' + markerKey;
      var oldCx = env.cache ? env.cache(cacheKey) : null;
      if (oldCx == null) {
        if (env.cache) env.cache(cacheKey, activeCx);
      } else if (Math.abs(oldCx - activeCx) > 0.5) {
        env.layers.to(markerKey, {
          cx: activeCx, cy: midY, duration: 260, ease: 'spring'
        });
        if (env.cache) env.cache(cacheKey, activeCx);
      }
    }
  } else {
    ctx.setFont(FONT.small);
    var label = (page + 1) + ' / ' + total;
    var lm2 = ctx.measureText(label);
    ctx.fillText(label, centerCx - Math.floor(lm2.width / 2), midY - Math.floor(lm2.height / 2));
  }

  // Restore color
  if (prevPressed || nextPressed) ctx.setColor(THEME.ink);

  // Hit zones: left half = prev, right half = next (tappable, not just swipe).
  // env.hitZone applies the widget's draw offset itself. This used to be a
  // workaround for registerHitZone double-offsetting inside a modal (it added
  // params._hitOffsetY on top), which is fixed at the source now — either call
  // is correct here.
  if (env) {
    if (hasPrev)
      env.hitZone(hitX, hitY, hitHalfW, hitH, '_page_prev');
    if (hasNext)
      env.hitZone(hitX + hitHalfW, hitY, hitW - hitHalfW, hitH,
                  '_page_next');
  }
}

// True on panels where a sub-second repaint is a visible full-screen flash
// rather than a cheap partial update (the Kindle). Use it to suppress cursor
// blink and other decorative ticks; never to skip real content updates.
// Platform identity. Use this for things that are true of the device itself --
// filesystem layout, hardware names, wording. For "can the device do X", ask
// env.capabilities instead; that is what it is for.
function isKindle(env) {
  return !!(env && env.system && env.system.platform === 'kindle');
}

// "A screen update costs a whole-panel pass." The Kindle refreshes through
// eips, which takes no region argument, so any change repaints the entire
// panel (~20ms plus a process spawn) no matter how few pixels moved. Widgets
// use this to suppress periodic repaints -- a blinking cursor would otherwise
// flash the whole screen twice a second. Not a synonym for isKindle: it is
// about refresh cost, and it stops being true if we ever get region updates.
function isEinkSlow(env) {
  return isKindle(env) || uiIsMinimalPhone(env) ||
         !!(env && env.screen && env.screen.eink) ||
         !!(env && env.capabilities && env.capabilities.eink);
}

// --- onInput helpers -------------------------------------------------------
// A widget that exports onInput(events, env) is handed a batch of input events
// and the native runner clears the render-time input pulse, so render() must be
// draw-only. applyInputEvent replays one event of that batch onto env.input, so
// handler code written against env.input keeps working inside the batch loop.

function assignInputObject(dst, src, fields) {
  dst = dst || {};
  src = src || {};
  for (var i = 0; i < fields.length; i++) dst[fields[i]] = src[fields[i]];
  return dst;
}

function applyInputEvent(env, ev) {
  var input = env.input || {};
  ev = ev || {};
  assignInputObject(input, ev, [
    'hit', 'pressed', 'key', 'text', 'rawText', 'keyCode', 'rawKeyCode',
    'sym', 'alt', 'ctrl', 'command',
    'altLatched', 'symLatched', 'ctrlLatched', 'commandLatched'
  ]);
  input.touch = assignInputObject(input.touch, ev.touch, [
    'active', 'down', 'type', 'x', 'y', 'downX', 'downY', 'startX', 'startY'
  ]);
  input.swipe = assignInputObject(input.swipe, ev.swipe, [
    'active', 'dir', 'startX', 'startY', 'x', 'y', 'dx', 'dy'
  ]);
  input.drag = assignInputObject(input.drag, ev.drag, [
    'startX', 'startY', 'x', 'y', 'prevX', 'prevY',
    'timeMs', 'prevTimeMs', 'active', 'ended'
  ]);
  input.pinch = ev.pinch || null;
  // A long press is its own gesture (a context menu), never a tap: the zone it
  // was held on is input.held and input.hit stays empty, so every
  // `input.hit === id` check (Back included) ignores it. Keyboard keys keep
  // their hit: holding a key still types it.
  input.kind = ev.kind || null;
  input.held = null;
  if (ev.kind === 'hold' && input.hit && String(input.hit).indexOf('kbd:') !== 0) {
    input.held = input.hit;
    input.hit = null;
  }
  env.input = input;
  return env.input;
}

// Run `handler(env)` once per event with env.input set to that event. Returns
// true when any call asked for a re-render, which is what onInput must return.
// A handler may return a bare boolean (meaning "repaint me", the original and
// still-valid contract) or an object {handled, repaint} / {handled, changed} --
// the shape scrollListInput and pageListInput return, so their result can be
// handed straight back. The two are folded independently: a handler that
// consumed an event without changing anything is handled-but-not-repainting,
// and on e-ink that distinction is worth a ~200ms refresh.
//
// Returns a boolean when no handler reported `handled`, so callers and the
// runtime see exactly what they saw before.
function eachInputEvent(env, events, handler) {
  var needsRender = false;
  var handled = false;
  var sawHandled = false;
  events = events && events.length ? events : [];
  for (var i = 0; i < events.length; i++) {
    applyInputEvent(env, events[i]);
    var r = handler(env, events[i]);
    if (r && typeof r === 'object') {
      var rp = r.repaint != null ? r.repaint : r.changed;
      if (rp) needsRender = true;
      if (r.handled != null) { sawHandled = true; if (r.handled) handled = true; }
    } else if (r) {
      needsRender = true;
    }
  }
  if (!sawHandled) return needsRender;
  // NOT `handled || needsRender`. A handler can decline an event and still want
  // a repaint -- redrawing is not claiming. OR-ing them re-conflates exactly
  // the two answers this split exists to keep apart, and silently stops the
  // event from bubbling.
  return { handled: handled, repaint: needsRender };
}

// touch: rescan for app.tgdesign@full 1785548935

// --- Network failure messages -------------------------------------------
// env.http surfaces transport failures as the raw curl exit string ("curl exit
// 6"), which means nothing on screen -- and on a Kindle tethered over USB it is
// the *normal* state, not a bug. These helpers turn a failed response into one
// human line; keep the raw text for env.log or a small debug sub-line.

// The host told us it has no network at all (Kindle sets env.capabilities;
// Android deliberately does not, so absent == "assume network").
function netUnavailable(env) {
  return !!(env && env.capabilities && env.capabilities.network === false);
}

// True for transport-level failures: no response, an error string, or status 0.
// An HTTP status >= 400 is a *server* answer, not an offline condition.
function isNetError(res) {
  if (!res) return true;
  if (res.error) return true;
  if (!res.status) return true;
  return false;
}

var NET_OFFLINE_MSG = 'Offline - no network';

// One short, human line for a failed env.http response.
function netErrorText(res, env) {
  if (netUnavailable(env)) return NET_OFFLINE_MSG;
  if (!res) return NET_OFFLINE_MSG;
  var e = res.error ? String(res.error) : '';
  var st = res.status || 0;
  if (!e && st >= 400) return 'Service error (' + st + ')';
  if (!e && st > 0) return 'Bad response from server';
  // curl: 6 = DNS, 7 = connect refused/unreachable
  if (/curl exit (6|7)\b/.test(e) || /resolve|refused|unreachable|no route|network is down/i.test(e)) return NET_OFFLINE_MSG;
  if (/curl exit 28\b/.test(e) || /timed? ?out/i.test(e)) return 'Network timeout';
  if (/curl exit (35|58|59|60|77|83)\b/.test(e) || /ssl|tls|certificat/i.test(e)) return 'Secure connection failed';
  if (e) return NET_OFFLINE_MSG;
  return 'Network error';
}

// Raw transport text, for a dim debug sub-line. Empty when there is nothing
// extra to say beyond the friendly message.
function netErrorDetail(res) {
  if (!res || !res.error) return '';
  return String(res.error);
}
