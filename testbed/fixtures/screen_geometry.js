// Records the responsive-layout interpretation of runtime screen metadata.
// The host runner seeds the same shape Android publishes in env.screen.
module.exports = {
  render: function(ctx, env) {
    env.state.corner = uiRoundedCornerSafeInset(env)
    env.state.headerTop = uiHeaderTopInset(env)
    env.state.footerX = uiFooterHorizontalInset(env)
    env.state.footerBottom = uiFooterBottomPad(env)
    env.state.safeLeft = env.screen.safeInsetLeft
    env.state.safeTop = env.screen.safeInsetTop
    env.state.safeRight = env.screen.safeInsetRight
    env.state.safeBottom = env.screen.safeInsetBottom
    var cutout = uiScreenCutout(env)
    env.state.cutoutLeft = cutout && cutout.left
    env.state.cutoutRight = cutout && cutout.right
    env.state.topLeftAt24 = uiTopCornerSideInset(env, 'left', 24)
  }
}
