# Sourced inside the Alpine chroot as /workspace/bin/berrry-alpine-agents.sh
# (berrry-alpine-shell): by the Terminal's interactive shell, so `codex` and
# `fx` typed by hand or by the Agent app's hand-off start the way this Kindle
# needs, and by the Codex profile. The image itself is left as installed.

# An interactive bash started with --rcfile skips the login files: read them.
case "$-" in
  *i*) [ -r /etc/profile ] && . /etc/profile ;;
esac

# Codex >= 0.157 runs its TUI against a shared background app-server and
# refuses to start here ("no complete local package"); --no-daemon keeps it
# in-process (agents/codex/codex does the same on Android). The kernel cannot
# create the user namespaces its sandbox needs, and only `codex` is installed
# (no codex-code-mode-host), so default to a direct-tools model.
codex() {
  /usr/local/bin/codex --no-daemon \
    -c "model=${BERRRY_CODEX_MODEL:-gpt-5.5}" \
    -c 'approval_policy="never"' \
    -c 'sandbox_mode="danger-full-access"' \
    -c features.code_mode=false \
    -c features.code_mode_host=false \
    -c features.code_mode_only=false \
    "$@"
}

# No ARMv7 Fx release exists to upgrade to (docs/kindle-fx.md).
fx() {
  FX_AUTO_UPGRADE=0 /usr/local/bin/fx "$@"
}
