// Probe for touch-cancel: a button that MOVES on every render, with no input
// involved. That reproduces the one case the device hits constantly and a
// single-frame host render cannot -- a repaint sliding a zone out from under a
// finger that is already down.
//
//   --tap X,Y                 down and up resolve against the same frame
//                             -> normal hit
//   --tap X,Y --tap-repaint   a frame is rendered between down and up, the
//                             button moves, the id under the start point
//                             changes -> cancel, and NO click fires
//
// The two buttons are stacked and swap places each frame, so a tap aimed at
// btn:a lands on btn:b after one repaint -- the wrong-click case, not merely
// the vanished-zone case. state.log records what the widget actually acted on,
// which is what the test asserts against.

module.exports = {
  name: 'app.canceltest',
  params: {},

  init(env) {
    initState(env, { renders: 0, log: [], cancels: 0 })
    // Repaint on a timer so the buttons swap ids WHILE a finger is held down.
    // Without this a real tap resolves down and up against the same frame and
    // the cancel path never triggers -- on the host that is what
    // --tap-repaint simulates; on the device it needs actual repaints.
    //
    // 2s, not 300ms: the ids swap on every render, so an EVEN number of
    // repaints between down and up restores the original mapping and the tap
    // is legitimately not a cancel. A device harness has to land the release
    // inside one repaint window, and 300ms is shorter than a poll iteration
    // (usleep + a grep spawn), so it raced and usually lost.
    env.timer(2000)
  },

  onInput(events, env) {
    var s = env.state
    return eachInputEvent(env, events, function (env) {
      var input = env.input || {}
      // A cancel arrives with no hit; the only signal is the kind.
      var kind = input.touch && input.touch.type
      if (kind === 'cancel') {
        s.cancels = (s.cancels || 0) + 1
        return true
      }
      if (!input.hit) return false
      s.log = (s.log || []).concat([input.hit])
      return true
    })
  },

  render(ctx, env) {
    var s = env.state
    s.renders = (s.renders || 0) + 1

    ctx.clear('#FFFFFF')
    ctx.setColor('#000000')
    var y = drawHeader(ctx, env, 'cancel probe')

    // Odd/even renders swap the two ids, so the zone under any fixed point
    // changes identity on every repaint.
    var swap = s.renders % 2 === 0
    var top = swap ? 'btn:b' : 'btn:a'
    var bottom = swap ? 'btn:a' : 'btn:b'

    var h = 120
    drawButton(ctx, env, top, PAD, y + GAP, env.w - PAD * 2, h, top)
    drawButton(ctx, env, bottom, PAD, y + GAP + h + GAP, env.w - PAD * 2, h, bottom)

    ctx.setFont(FONT.small)
    ctx.fillText('renders=' + s.renders, PAD, y + GAP + h * 2 + GAP * 3)
    ctx.fillText('log=' + JSON.stringify(s.log || []), PAD, y + GAP + h * 2 + GAP * 3 + 24)
    ctx.fillText('cancels=' + (s.cancels || 0), PAD, y + GAP + h * 2 + GAP * 3 + 48)
  },

  destroy(env) {}
}
