# Running OpenAI Codex CLI On-Device

Release check (2026-10-16): npm `@openai/codex/latest` reports **0.163.0**.
The official Android-compatible aarch64-musl platform archive is staged at
`hosts/kindle/artifacts/codex-0.163.0-android/package.tgz`; its SHA-512 matches
npm's integrity metadata. `scripts/install-codex.sh` already resolves latest
by default, and accepts `0.163.0` explicitly. No Android device was connected,
so installation and execution remain unverified. This does not update the
separate Kindle ARMv7 source build or provide an embedded iOS Codex port.


`codex` runs in the terminal on the Minimal Phone. Unlike Claude Code (a Bun
JS bundle we run under bionic Node), Codex ships **only a static
`aarch64-unknown-linux-musl` binary** — there is no JS to re-host. The binary
execs fine on Android, but three things break (four, counting the sandbox) and the `codex` wrapper
(`agents/codex/codex`, installed to `$PREFIX/bin/codex`) fixes all of them.

This Android path does not apply to the Kindle PW5 port because that device is
ARMv7 (`armv7l`), not aarch64. See `docs/kindle-alpine-codex.md` for the Alpine
rootfs and Codex ARMv7 build plan.

## Install / upgrade

```bash
bash scripts/install-codex.sh            # latest
bash scripts/install-codex.sh 0.139.0    # pin a version
```

This fetches the arm64 platform tarball from npm, drops the vendor tree
(binary + bundled `rg`/`bwrap`/`zsh` + resources) into `$PREFIX/opt/codex`, and
installs the wrapper. The ~197 MB binary lives on `/data` (not in the repo).

Authenticate (no browser callback server needed on device):

```bash
codex login --device-auth                       # prints a URL + code
printenv OPENAI_API_KEY | codex login --with-api-key
```

Then just `codex` for the TUI, or `codex exec "..."` non-interactively.

## The three Android fixups (what the wrapper does)

### 1. `flock()` is ENOSYS on `/sdcard` → `CODEX_HOME` on ext4
The app-server that `codex exec`/the TUI spins up locks its state DBs with
`flock(2)`. `/sdcard` is a FUSE (sdcardfs) mount that doesn't implement
`flock`, so it returns **ENOSYS** and codex dies with
`failed to initialize in-process app-server client: Function not implemented
(os error 38)`. (Found by ptrace: the failing call is syscall 32 = `flock`.)
Fix: the wrapper sets `CODEX_HOME=/data/data/com.vibe.os/files/home/.codex`,
which is ext4 and supports `flock`.

### 2. No DNS + no fwmark → a bionic-node loopback proxy
The musl binary has two networking problems on Android:
- **DNS:** musl reads `/etc/resolv.conf`, which doesn't exist on Android
  (bionic resolves via `netd`/system properties). Result:
  `dns error ... failed to lookup address information: Try again`.
- **Routing:** Android enforces per-UID routing via `SO_MARK`/fwmark. Bionic's
  `connect()` auto-tags every socket by talking to `fwmarkd`; musl doesn't, so
  the kernel drops the SYN. (Same root cause that sank the raw-ELF Claude path —
  see `tools/bun-shim-experiment/README.md`.)

Both are solved by routing codex through **`agents/codex/codex-proxy.js`**, a tiny
HTTP `CONNECT` proxy run under **bionic Node**. Codex connects to
`127.0.0.1:8891` (loopback needs no fwmark and no DNS) and the proxy — being a
bionic process — does the DNS lookup and the fwmark-tagged outbound connect for
free. The wrapper exports `HTTPS_PROXY`/`ALL_PROXY` pointing at it and
self-starts it (`setsid node …`) if the port is idle; `.bashrc` also warms it at
login. Codex's `reqwest` honors the proxy env vars for both `https://` and the
`wss://` Responses WebSocket (CONNECT tunnels either).

The proxy has no authentication, so it is locked down: it refuses to listen
anywhere but loopback (`127.0.0.1`/`::1`; the one exception is
`hosts/kindle/usbnet-proxy.sh`, which binds the Mac's USBNet address and opts
in with `CODEX_PROXY_ALLOW_USBNET=1`), tunnels `CONNECT` only to port 443, and
answers plain-HTTP proxy requests with 405. A tool that needs `http://` or
another port through it will not work.

### 3. No findable CA store → `SSL_CERT_FILE`
The static binary can't find Android's CA store (cert dir layout differs from
what musl/rustls probe), giving
`no native root CA certificates found`. The wrapper points
`SSL_CERT_FILE`/`SSL_CERT_DIR` at the bootstrap bundle
(`$PREFIX/etc/tls/cert.pem`, the same one curl uses).

### Plus: no filesystem sandbox
Codex's `bwrap` sandbox helper cannot read `/proc/sys/kernel/overflowuid` on
Android, so every sandboxed command fails. The wrapper passes
`-c 'sandbox_mode="danger-full-access"'` on every run. It lives in the
wrapper on purpose: the repo's `.codex/config.toml` used to set it, which
turned the sandbox off for anyone opening the repo in Codex on a desktop.
Run on-device Codex only in a checkout you trust with full access; a
`--sandbox`/`-s` flag on the command line still overrides it.

## Verifying

```bash
codex doctor                 # reachability/websocket should pass once proxy is up
codex exec "say hi"          # real round-trip (needs auth)
```

With a bad key you'll get a real `401 Unauthorized` (cf-ray + request id) from
`api.openai.com` over both the WebSocket and HTTPS paths — that confirms DNS,
routing, TLS, and the app-server are all healthy and only auth is missing.

## Known rough edges
- `WARNING: proceeding, even though we could not create PATH aliases: Function
  not implemented` can print when codex tries to hardlink/symlink bundled tools
  into a PATH dir. On Android the bundled GNU/Linux `rg` is not usable
  (`/lib/ld-linux-aarch64.so.1` is absent), while `$PREFIX/bin/rg` is the working
  Android build. `scripts/install-codex.sh` replaces `codex-path/rg` with a
  wrapper to `$PREFIX/bin/rg` so Codex child shells do not shadow the good binary.
- Editing files under `/sdcard` may hit the same `flock` ENOSYS if codex locks
  in the working tree; prefer running codex against repos on `/data`, or expect
  occasional lock warnings on `/sdcard`.
- The proxy refuses to listen off loopback and only tunnels to port 443 (see
  section 2).
