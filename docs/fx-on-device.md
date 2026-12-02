# Fx on the Android phones

Vercel's Fx coding agent (github.com/vercel-labs/fx) runs in the Berrry
terminal next to `claude` and `codex`. Fx is a Zig program and publishes no
Android build, so we cross-compile it on a dev machine. Its upstream Linux
binary also could not reach the network here, for three reasons:

| Breakage | Fix |
| --- | --- |
| No `/etc/resolv.conf`, and musl sockets carry no per-UID fwmark, so DNS and direct connects fail | Tunnel through the bionic-node CONNECT proxy codex already uses (`agents/codex/codex-proxy.js`, 127.0.0.1:8891) |
| Fx builds its own `std.http.Client`s and never calls `initDefaultProxies`, so it ignores `HTTPS_PROXY`. Std's own CONNECT path doesn't help either: through an `http://` proxy it never starts TLS inside the tunnel, so an https request goes out as plain HTTP (the gateway answers `308`) | `hosts/kindle/fx-android-zig-std-proxy.patch` changes `connectTcpOptions`: when `HTTPS_PROXY`/`ALL_PROXY` is set (and the target isn't loopback), it opens the TCP stream as a raw `CONNECT` tunnel, and the normal TLS setup runs on top of it. The patch goes into a copy of the Zig std (`artifacts/zig-lib-android`), not into the Fx source |
| `~/.fx` needs file locks and 0600 credentials, which `/sdcard` (the shell's `$HOME`, FUSE) doesn't support | The wrapper sets `HOME=/data/data/com.vibe.os/files/home` for Fx only |
| Fx v0.0.14's `shell` tool runs commands through the user's login shell, which it reads from the passwd database. Static musl finds no `/etc/passwd` on Android, so every agent command failed with `MissingLoginShell` | `fx-armv7.patch` falls back to `$SHELL` when no passwd entry names a shell, and the wrapper exports `SHELL=$PREFIX/bin/bash` |

Auto-upgrade is off (`FX_AUTO_UPGRADE=0`), because the upstream binary it would
install cannot reach the network. To upgrade, rebuild and reinstall.

TLS needs nothing extra: Zig's CA scan already reads Android's
`/system/etc/security/cacerts`.

## Build (dev machine)

```sh
hosts/kindle/build-fx-armv7.sh build-android
# -> hosts/kindle/artifacts/fx-android-arm64/fx  (aarch64-linux-musl, static)
```

This uses the same pinned source (v0.0.14, `1a070af3`) and Zig 0.17.0 as the
Kindle build. The Kindle ARMv7 patch is applied too; its changes are no-ops on
64-bit. Zig 0.17 dropped `zig build --zig-lib-dir`, so the script points
`ZIG_LIB_DIR` at the patched std copy instead.

## Install (per phone)

```sh
adb -s $S push hosts/kindle/artifacts/fx-android-arm64/fx /sdcard/berry-os/agents/fx/fx-aarch64
# then, in the phone's terminal:
bash scripts/install-fx.sh      # -> $PREFIX/opt/fx/bin/fx + $PREFIX/bin/fx wrapper
fx --version                    # 0.0.14
fx login                        # Vercel device-code flow
```

## Log in (per phone)

In the Berrry terminal, run `fx login`. Fx prints

```text
Open https://vercel.com/oauth/device?user_code=XXXX-XXXX
Code: XXXX-XXXX

Waiting for authentication...
```

and polls. The terminal treats any `/oauth` URL in its output as a login link
and offers it in a banner under the header with the full URL and an Open
button (`apps/system/terminal@full`); nothing opens until you tap Open. The
code is already in the URL. Sign in to Vercel there and approve. If the phone has no usable browser (the e-ink Minimal
Phone), open `vercel.com/oauth/device` on a laptop or another phone and type
the code instead. Fx keeps polling until you approve or the code expires; then:

- with more than one Vercel team, pick the one whose AI Gateway credits Fx
  should use (arrow keys + Enter in the terminal, or type its number);
- Fx prints `Signed in to Vercel.` The session lands in
  `/data/data/com.vibe.os/files/home/.fx` (0600 profile file; Linux has no
  keychain). `fx doctor` shows it; `fx logout` removes it.

`fx login codex` (ChatGPT) waits for a browser redirect to `localhost:1455`.
It works only when that redirect comes back to the phone, so prefer the Vercel
device code. `fx setup` takes an AI Gateway API key instead of a login (hidden
paste prompt).

Verified on the A142 (2026-09-25): before login, `fx credits` returns the gateway's real
`HTTP 401 Missing Authorization header`, and `fx login` prints a
`vercel.com/oauth/device` code.

Re-checked for v0.0.14 on the Mac (2026-10-26, no device, no credentials): a
host build of the same patched source and std, run with `HTTPS_PROXY` pointing
at a logging CONNECT proxy, printed the `vercel.com/oauth/device` URL and code
and polled `api.vercel.com` through the tunnel; `fx credits` got the gateway's
`HTTP 401 Missing Authorization header`; `fx doctor` reported `auth=missing`.
A headless `fx ask` against a local gateway stand-in ran `read_file`, the
`shell` tool (after an automatic review) and returned the final answer. The
`$SHELL` fallback itself only matters without `/etc/passwd`, so it is
unverified until it runs on a phone: after installing, `fx ask "run pwd"`
should print a directory, not `shell run profile is invalid: MissingLoginShell`.

`agents/fx/fx-aarch64` is git-ignored. The wrapper is `agents/fx/fx`.
