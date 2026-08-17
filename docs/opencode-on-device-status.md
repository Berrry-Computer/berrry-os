# OpenCode on Device Status

Status: investigated, not integrated.

## Current Result

OpenCode is not currently usable inside the Berrry OS terminal.

The official npm install path was tested first:

```sh
npm install -g opencode-ai@latest
```

It failed with `EBADPLATFORM` because `opencode-ai@1.17.7` declares support for `darwin`, `linux`, and `win32`, but this environment reports `os=android`, `cpu=arm64`.

The Android aarch64 binary from `guysoft/opencode-termux` was then tested:

```text
opencode-1.3.13-android-aarch64.zip
sha256 7c42706e853ca0e44e3dc88fe107c2b37d41c83104f4a557a2877acc553c8893
```

The checksum matched the GitHub release metadata, and the binary was installed at:

```text
/data/data/com.vibe.os/files/usr/bin/opencode
```

`command -v opencode` succeeds, but `opencode --version` aborts immediately:

```text
Pointer tag for 0x... was truncated, see 'https://source.android.com/devices/tech/debug/tagged-pointers'.
```

This happens before OpenCode reaches useful CLI behavior.

## What OpenCode Is

OpenCode is primarily TypeScript/JavaScript, but it is built around Bun rather than Node.

Upstream OpenCode is a Bun monorepo. The normal CLI entrypoint is `packages/opencode/src/index.ts`, and the release binary is produced with `bun build --compile`. The npm package is only a tiny installer/stub package; it does not ship a Claude-style JS bundle that can be re-hosted directly under Node.

There is a `packages/opencode/script/build-node.ts`, but it builds `src/node.ts`, which exports library/server pieces. It is not a full interactive `opencode` CLI.

## Bun on Termux Research

There are two active workaround families:

1. Run official Linux Bun under Termux with glibc wrappers.
   Projects like `Happ1ness-dev/bun-termux` use Termux `glibc-runner` plus wrapper/shim code so official Linux Bun can run without proot. This path is aimed at regular Termux, not Vibe's custom prefix.

2. Build native Android/Bionic Bun.
   `guysoft/opencode-termux` cross-compiles Bun, JavaScriptCore/WebKit, ICU, TinyCC, and OpenTUI for Android aarch64, then transplants OpenCode's Bun module graph into the Android Bun binary. That is the binary tested here.

Known Android/Termux Bun issues include:

- official Bun does not generally support Android/Termux as a first-class target;
- Termux uses Bionic, not glibc;
- Android app seccomp can block syscalls such as `close_range`;
- filesystem access and cwd behavior differ from Linux;
- bundled `bun build --compile` executables rely on `/proc/self/exe` and Bun's embedded module trailer;
- OpenCode's current storage is SQLite-backed under XDG data paths, not just legacy JSON session files.

## Vibe-Specific Constraints

Vibe is not standard Termux:

- prefix is `/data/data/com.vibe.os/files/usr`, not `/data/data/com.termux/files/usr`;
- shell `HOME` is currently `/sdcard/berry-os`, while the real ext4 home is `/data/data/com.vibe.os/files/home`;
- SQLite, locks, and agent state should avoid `/sdcard` FUSE;
- the app process policy differs from Termux and currently triggers Android heap pointer-tag checks in the `opencode-termux` binary;
- `ripgrep` also needs to be verified as a real executable, because OpenCode expects it.

## Do Not Integrate Yet

Do not add OpenCode to the Agents UI until the basic runtime works:

```sh
opencode --version
opencode session list --format json
opencode --prompt 'hello' /storage/emulated/0/berry-os
```

If OpenCode becomes runnable, the first integration should list sessions from OpenCode's SQLite database or from `opencode session list --format json`, not from the old JSON storage tree.

## Possible Next Steps

1. Test whether `Happ1ness-dev/bun-termux` can run in Vibe's nonstandard prefix.
2. Test `opencode-termux` inside an app process with heap pointer tagging disabled, but treat that as a compatibility workaround, not proof of memory safety.
3. Investigate the pointer truncation inside the Android Bun/OpenCode binary instead of masking it.
4. If using OpenCode in Vibe, create a wrapper that sets XDG paths to ext4:

```sh
export HOME=/data/data/com.vibe.os/files/home
export XDG_DATA_HOME=$HOME/.local/share
export XDG_STATE_HOME=$HOME/.local/state
export XDG_CACHE_HOME=$HOME/.cache
export XDG_CONFIG_HOME=$HOME/.config
exec /data/data/com.vibe.os/files/usr/bin/opencode "$@"
```
