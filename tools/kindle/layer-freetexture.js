// Fixture for tools/kindle/layer-test.sh, "freeTexture": one render that
// paints, binds, frees and reuses texture ids through env.layers and records
// the answers in env.state.r. Not a widget in the app tree.
module.exports = {
  render: function(ctx, env) {
    var L = env.layers, r = {};
    ctx.clear('#ffffff');
    r.api = !!L && typeof L.freeTexture === 'function';
    if (!r.api) { env.state.r = r; return; }
    var black = function(c) { c.setColor('#000000'); c.fillRect(0, 0, 100, 100); };
    L.card('ft:a', { w: 100, h: 100, fill: '#ffffff', border: '#ffffff', cx: 100, cy: 100 });
    var a = L.paint(100, 100, black);
    r.bound = L.useTexture('ft:a', a);
    r.free = L.freeTexture(a);
    r.freeTwice = L.freeTexture(a);
    r.useDead = L.useTexture('ft:a', a);
    r.uploadDead = L.upload(a);
    // A freed priorId paints a new texture; the slot comes back, the id does not.
    var b = L.paint(10, 10, black, a);
    r.reuse = b > 0 && b !== a && (b - 1) % 16384 === (a - 1) % 16384;
    L.freeTexture(b);
    var st0 = L.stats(), ok = true;
    for (var i = 0; i < 20000 && ok; i++) {
      var id = L.paint(4, 4, black);
      ok = id > 0 && L.freeTexture(id);
    }
    var st = L.stats();
    r.cycles = ok;
    r.ids = st.textureIds;
    r.textures = st.textures - st0.textures;
    env.state.r = r;
  }
};
