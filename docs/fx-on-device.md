# Fx on the Android phones

Vercel's Fx coding agent (github.com/vercel-labs/fx) runs in the Berrry
terminal next to `claude` and `codex`. Fx is a Zig program and publishes no
Android build, so we cross-compile it on a dev machine. Its upstream Linux
binary also could not reach the network here, for three reasons:

| Breakage | Fix |
| --- | --- |
| No `/etc/resolv.conf`, and musl sockets carry no per-UID fwmark, so DNS and direct connects fail | Tunnel through the bionic-node CONNECT proxy codex already uses (`vibe/codex/codex-proxy.js`, 127.0.0.1:8891) |
| Fx builds its own `std.http.Client`s and never calls `initDefaultProxies`, so it ignores `HTTPS_PROXY`. Std's own CONNECT path doesn't help either: through an `http://` proxy it never starts TLS inside the tunnel, so an https request goes out as plain HTTP (the gateway answers `308`) | `tools/kindle/fx-android-zig-std-proxy.patch` changes `connectTcpOptions`: when `HTTPS_PROXY`/`ALL_PROXY` is set (and the target isn't loopback), it opens the TCP stream as a raw `CONNECT` tunnel, and the normal TLS setup runs on top of it. The patch goes into a copy of the Zig std (`artifacts/zig-lib-android`), not into the Fx source |
| `~/.fx` needs file locks and 0600 credentials, which `/sdcard` (the shell's `$HOME`, FUSE) doesn't support | The wrapper sets `HOME=/data/data/com.vibe.os/files/home` for Fx only |

Auto-upgrade is off (`FX_AUTO_UPGRADE=0`), because the upstream binary it would
install cannot reach the network. To upgrade, rebuild and reinstall.

TLS needs nothing extra: Zig's CA scan already reads Android's
`/system/etc/security/cacerts`.

## Build (dev machine)

```sh
tools/kindle/build-fx-armv7.sh build-android
# -> tools/kindle/artifacts/fx-android-arm64/fx  (aarch64-linux-musl, static)
```

This uses the same pinned source (v0.4.5, `14f00f6b`) and Zig 0.16.0 as the
Kindle build. The Kindle ARMv7 patch is applied too; its changes are no-ops on
64-bit.

## Install (per phone)

```sh
adb -s $S push tools/kindle/artifacts/fx-android-arm64/fx /sdcard/berry-os/vibe/fx/fx-aarch64
# then, in the phone's terminal:
bash scripts/install-fx.sh      # -> $PREFIX/opt/fx/bin/fx + $PREFIX/bin/fx wrapper
fx --version
fx login                        # Vercel device-code flow
```

Verified on the A142 (2026-09-25): before login, `fx credits` returns the gateway's real
`HTTP 401 Missing Authorization header`, and `fx login` prints a
`vercel.com/oauth/device` code.

`vibe/fx/fx-aarch64` is git-ignored. The wrapper is `vibe/fx/fx`.
