# Remote APK Builds + Self-Update via Ascii Box

This doc covers building Vibe APKs in an ASCII [Box](https://box.ascii.dev/) VM,
pulling the APK back to the phone, and (optionally, later) letting the running
app self-update from a manifest URL. It is the recommended flow for anyone who
doesn't have a Mac with the full Android SDK lying around — especially when
iterating from the phone itself.

## TL;DR

```
        +-------------------+
        |  phone (this)     |
        |  ssh + curl       |
        +---------+---------+
                  |  POST /boxes/{base}/fork
                  v
   +--------------+--------------+
   |  ascii box fork  (x86_64)   |
   |  4 vCPU / 8 GB              |
   |  JDK21 + NDK28 + SDK34      |
   |  $ git pull && make apk     |
   +--------------+--------------+
                  |  scp vibe-os.apk
                  v
        /sdcard/Download/vibe-os.apk
                  |
                  v
   am start -a ACTION_VIEW  (one tap)

  one-time : box-bootstrap.sh -> vibe-base
  per build: fork -> make apk -> scp  (~45s)
  no CDN, no manifest, no self-update poll.
```

Mode B (manifest + on-device updater service) layered on top later.

## Where this runs

Two distinct environments call out to Box and they both work:

- **On-device, native shell** (the Vibe-bundled bash at
  `/data/data/com.vibe.os/files/usr/bin/bash`, what you get when you open the
  Term app). `$HOME` is aliased to `/sdcard/berry-os` for convenience, but
  the real bionic filesystem is at `/data/data/com.vibe.os/files/home/` —
  use that path for anything ssh-related, since `/sdcard` is fuse-mounted and
  refuses `0600` perms. `ssh`, `curl`, and `git` are pre-installed; `jq` is
  not. Install jq with `pkg install -y jq`, or pipe through python.
- **Proot Debian** (`proot-distro login debian`). Standard filesystem, but
  heavier — only use this if you already have a session open here.
- **Your laptop**. Works the same as either of the above; `$HOME/.ssh` is
  just the obvious path.

This doc's examples assume the on-device native shell. Where the path differs
under proot it's called out.

## Why Box and not Anthropic Managed Agents

Both work in principle, but for an Android NDK build pipeline Box wins on every
axis that matters:

| | Anthropic cloud sandbox | Ascii Box |
|---|---|---|
| Disk | 10 GB | 80 GB |
| Persistence | per-session, ephemeral | snapshot + fork |
| Network | off by default | on |
| Java/Docker | java21 yes, docker limited | yes / yes |
| Stable HTTPS exposure | no | yes (per-box host) |
| Pricing model | per-session sandbox-seconds | $20/mo flat = 555 h |

The deal-breakers for the Anthropic path: 10 GB of disk is tight after a fresh
SDK + NDK install (~6 GB), and a non-persistent sandbox means re-paying that
install cost every session. Box's snapshot-and-fork model installs the
toolchain *once*, then every build forks the snapshot and warm-builds in
~30 s.

The Anthropic path is still worth considering if you need MCP tunnels into
private infra (which Box can't do) or if you want the agent loop hosted
serverless. For our case — "build an APK, write it to a public URL" — Box is
strictly better.

## Box specs (current)

Hetzner CX33 baseline:

- 4 shared vCPU
- 8 GB RAM
- 80 GB local SSD
- x86_64
- Ubuntu Linux
- Persistent + snapshottable
- Dedicated IPv4, stable HTTPS preview URL per box
- SSH + SCP + Docker
- Pre-installed: node/bun/deno, python3, go, rust, java, c/c++, git, gh, docker, claude-code, codex

What's missing for us: Android SDK, NDK 28.0.13004108, build-tools 35.0.1,
platform android-34. We install these once into a base snapshot.

## Architecture

Two modes; pick based on whether you want unattended updates.

### Mode A — remote build worker (default, no CDN)

The phone uses Box only to offload the build. You ssh in, build, scp the APK
back, install via `am start ACTION_VIEW`. One tap to confirm install. No
self-update polling, no manifest, no second box.

```
   one-time                                  per build
   --------                                  ---------

   [phone or laptop]                         [phone or laptop]
        |                                          |
        | POST /boxes -> base box                  | POST /boxes/{base}/fork
        | ssh, run box-bootstrap.sh                | ssh, git pull && make apk
        | POST /boxes/{base}/fork                  | scp APK to phone /sdcard/Download
        | -> snapshot id "vibe-base"               | DELETE /boxes/{fork}
        |                                          |
        | POST /boxes/{base}/stop                  v
        |                                  am start -a ACTION_VIEW ...
                                           user taps "Install"
```

Two box IDs ever exist: the (stopped) base box you can resume to update the
toolchain, and the snapshot id you fork from for each build. Each per-build
fork lives ~1 minute.

### Mode B — manifest-driven self-update (future)

Same build pipeline, but the build artifact lands on an HTTPS URL the phone
polls. The included `services/updater/` listens for a newer `versionCode` in
`vibe-latest.json` and writes an install-pending marker file. Requires either
an always-on Box with nginx, or pushing to GitHub Releases / S3. The marker
→ DownloadManager → install-intent JNI hook on the phone side is not yet
landed (see open follow-ups).

Skip Mode B until you've felt the friction of Mode A and decided it's worth
the extra infra.

## One-time setup

### 1. Create the Box account and API key

1. Sign up at [box.ascii.dev](https://box.ascii.dev/).
2. Open the dashboard at [box.ascii.dev/box/dashboard](https://box.ascii.dev/box/dashboard).
3. Account / settings → "API Keys" → create one (label it `vibe-build`).
4. Export it where you'll be running the commands:

```bash
export BOX_API_KEY="box_live_..."
# Persist it for future shells:
echo 'export BOX_API_KEY="box_live_..."' >> ~/.bashrc
```

If you're on-device and don't have `jq` (Box API returns JSON), install it
first — `pkg install -y jq` — or substitute `python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])'`
for the `jq -r .id` calls below.

### 2. SSH key

The same key git uses to push to GitHub is reused for Box. On-device that
lives at `/data/data/com.vibe.os/files/home/.ssh/id_ed25519`. Find the public
half:

```bash
SSH_PUB=$(cat /data/data/com.vibe.os/files/home/.ssh/id_ed25519.pub 2>/dev/null \
       || cat ~/.ssh/id_ed25519.pub)
# Sanity: should start with "ssh-ed25519 AAAA..."
echo "$SSH_PUB" | head -c 40; echo
```

If you don't have one yet:

```bash
mkdir -p /data/data/com.vibe.os/files/home/.ssh
ssh-keygen -t ed25519 -N '' \
  -f /data/data/com.vibe.os/files/home/.ssh/id_ed25519
```

### 3. Spin up the base box

```bash
BOX_ID=$(curl -sS -X POST "https://ascii.dev/api/box/v1/boxes" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"vibe-base-build","ttlSeconds":null}' | jq -r .id)

curl -sS -X POST "https://ascii.dev/api/box/v1/boxes/$BOX_ID/sshkey" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"key\":\"$SSH_PUB\"}"

BOX_HOST=$(curl -sS "https://ascii.dev/api/box/v1/boxes/$BOX_ID" \
  -H "Authorization: Bearer $BOX_API_KEY" | jq -r .ip)
echo "$BOX_ID $BOX_HOST"
```

Box state goes `provisioning` → `idle`. `idle` is the steady, reachable state
(it does NOT mean stopped); ssh works from there.

### 4. Bootstrap the toolchain

```bash
scp scripts/box-bootstrap.sh "user@$BOX_HOST":/tmp/
ssh "user@$BOX_HOST" 'bash /tmp/box-bootstrap.sh'
```

`box-bootstrap.sh` installs JDK 21, Android cmdline-tools, the exact NDK and
build-tools versions Vibe requires. It tries to `git clone` the repo
(`REPO_URL` env, defaults to the public Berrry-Computer/berrry-os HTTPS
URL); if that fails (private repo / wrong URL), it skips the clone — push
the repo separately:

```bash
# from a checkout that has HEAD == what you want to build
cd /path/to/berry-os
git archive --format=tar HEAD | ssh "user@$BOX_HOST" \
  'mkdir -p ~/work/berry-os && cd ~/work/berry-os && tar x'
```

No JS engine prebuilt is needed any more: the APK runs the shared QuickJS
engine, and `make ndk` fetches the pinned QuickJS tarball into
`hosts/kindle/artifacts/` on first build (the box needs `curl`). The old
`scripts/setup-jsc.sh` / `libjsc.so` step is gone from APK builds.

### 5. Persistence — stop between builds, keep a saved snapshot

Current practice (2026-11-29): the build box is **stopped** between builds.
Stop now snapshots the disk reliably (`snapshotAvailable: true`,
`lastSnapshotStatus: completed`) and keeps it for at least 14 days;
`scripts/box-rebuild.sh` resumes the box, builds, and stops it again
(`BOX_KEEP_RUNNING=1` to leave it up). Past 14 days the stopped disk can be
deleted (`snapshot_data_expired`; one box was lost that way in Oct 2026),
so the bootstrapped toolchain is also frozen as the saved snapshot
`berrry-apk-build` (`POST https://boat.dev/api/v1/saved-snapshots`
`{sandboxId, name}`; no expiry). Restore: `boat new --from berrry-apk-build`,
then point `BOX_BUILD_ID` at the new box. New boxes have IPv6 addresses;
`box-rebuild.sh` brackets them for rsync.

The notes below are the June 2026 history:


`/stop` *should* snapshot the disk and `/resume` *should* restore it (per
[long-running-tasks](https://docs.ascii.dev/box/long-running-tasks.md)),
but verified 2026-06-01 the resumed box came back with only directory
skeletons — large files (2.7 GB SDK/NDK) silently zeroed.
The fork endpoint behaves the same way if you don't wait for snapshot
completion. The fork-box reference confirms it returns
`provisioning, snapshotAvailable: false` — copy is async, you can't
trust the returned box until `snapshotAvailable: true` AND
`snapshotCompletedAt` is newer than your last write.

Pragmatic workaround (what we actually do):

- **Pass `ttlSeconds: null` on create** to disable auto-stop. `0` is
  invalid (min is 1); the field defaults to 3600 (1 h), which silently
  archives your box after an hour. `null` keeps it alive indefinitely
  (max 30 days, see long-running-tasks).
- **Never call `/stop`.** When you actually want to bring it down,
  `DELETE /boxes/{id}` and start fresh next session — the
  bootstrap is only ~5 min cold.

If you ever do try the snapshot path, poll until
`snapshotCompletedAt > write_time` before trusting the disk image.

## Per-build flow — Mode A (no CDN)

You just want an APK on your phone. From the phone or your laptop:

```bash
SNAP_ID=$(cat .box-snapshot-id)

# Fork the base
FORK_ID=$(curl -sS -X POST "https://ascii.dev/api/box/v1/boxes/$SNAP_ID/fork" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -d '{"name":"vibe-build-'"$(date +%s)"'","ttlSeconds":1800}' | jq -r .id)

# Wait for it to be reachable
for i in $(seq 1 30); do
  STATE=$(curl -sS "https://ascii.dev/api/box/v1/boxes/$FORK_ID" \
    -H "Authorization: Bearer $BOX_API_KEY" | jq -r .state)
  [ "$STATE" = "running" ] && break
  sleep 2
done
FORK_HOST=$(curl -sS "https://ascii.dev/api/box/v1/boxes/$FORK_ID" \
  -H "Authorization: Bearer $BOX_API_KEY" | jq -r .ip)

# Build
ssh "user@$FORK_HOST" 'cd work/berry-os && git pull && make apk'

# Pull APK to phone Downloads (signed with the debug keystore baked into the
# fork — fine for personal devices; reinstall over an existing same-keystore
# build will not nuke data).
scp "user@$FORK_HOST":work/berry-os/build/vibe-os.apk /sdcard/Download/

# Kill the fork
curl -sS -X DELETE "https://ascii.dev/api/box/v1/boxes/$FORK_ID" \
  -H "Authorization: Bearer $BOX_API_KEY"

```

Wrap the above in a single script when you're tired of typing it —
`scripts/box-rebuild.sh` already does.

### Installing the APK on-device

`am start ACTION_VIEW` with a `file:///sdcard/...` URI does NOT work on
Android Q+ — the system installer gets "permission denied" because Vibe
doesn't register a `FileProvider`. `pm install /sdcard/...` also fails
(SELinux blocks `system_server` from reading fuse); `pm install -S` via
stdin trips an AppOps null-package error.

Reliable path: open the **Files** (Google Files) app from your launcher,
navigate to Downloads, tap `vibe-os.apk`. Files passes a proper
`content://` URI to the installer, which can then read the bytes via
content provider regardless of fuse perms.

### Keystore — match what's already installed or be ready to uninstall

Every fresh `make apk` auto-generates a debug keystore at
`build/debug.keystore`. Two builds on different machines produce
**different** keystores → different cert signatures → install over an
existing same-package install fails with "Package conflicts with
existing package", forcing an uninstall (loses app data).

Two ways to avoid that:

1. **Push your existing keystore to the box** and sign with it. The
   `apk` target reads these overrides:

   ```bash
   make apk \
     KEYSTORE_PATH=$HOME/work/berry-os/release.keystore \
     KEYSTORE_PASS=android \
     KEY_ALIAS=androiddebugkey \
     KEY_PASS=android \
     VERSION_CODE=$(git rev-list --count HEAD) \
     VERSION_NAME=$(git describe --tags --always)
   ```

   Same keystore + same signing cert across builds means in-place
   updates. Stash `release.keystore` somewhere durable on the phone
   (e.g. `/sdcard/berry-os/.box-state/`) and push it to the box at
   start of each session.

2. **Stable keystore in the box snapshot.** Drop the keystore into the
   base bootstrap so every fork inherits it. Don't commit the
   keystore — gitignored under `*.keystore` already.

`VERSION_CODE` must be `>=` the currently-installed version or the
install errors with `INSTALL_FAILED_VERSION_DOWNGRADE`. Deriving from
`git rev-list --count HEAD` is monotonic enough.

## Per-build flow — Mode B (manifest + self-update)

Only do this when you want the phone to pull updates on its own. Two pieces
need provisioning on top of Mode A: a stable release keystore and a place
to host the manifest.

### Release signing keystore

Generate a keystore *once* (locally, not on the box) and upload it as a Box
secret. **Same keystore must sign every release** or installs are rejected
as a different app.

```bash
keytool -genkey -v \
  -keystore vibe-release.keystore \
  -alias vibe-release \
  -keyalg RSA -keysize 2048 -validity 36500 \
  -storepass "$KEYSTORE_PASS" -keypass "$KEYSTORE_PASS" \
  -dname "CN=Berrry OS,O=$ORG,C=$COUNTRY"

# Upload to Box secrets store (encrypted at rest, mounted into forks at runtime)
curl -sS -X POST "https://ascii.dev/api/box/v1/secrets" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -F "name=vibe-release-keystore" \
  -F "file=@vibe-release.keystore"

# Stash passphrase next to it
curl -sS -X POST "https://ascii.dev/api/box/v1/secrets" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -d '{"name":"vibe-keystore-pass","value":"'"$KEYSTORE_PASS"'"}'
```

Keep a paper backup of the keystore in cold storage. If you lose it, every
phone running the old signature has to uninstall + reinstall.

### Hosting the manifest

Either GitHub Releases (free, recommended) or a persistent Box with nginx.
For nginx-on-Box:

```bash
CDN_ID=$(curl -sS -X POST "https://ascii.dev/api/box/v1/boxes" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -d '{"name":"vibe-cdn","ttlSeconds":null}' | jq -r .id)

ssh "user@$(box host $CDN_ID)" '
  sudo apt-get install -y nginx
  sudo mkdir -p /var/www/box
  echo "server { listen 80 default_server; root /var/www/box; autoindex on; }" \
    | sudo tee /etc/nginx/sites-enabled/default
  sudo systemctl restart nginx
'

CDN_HOST=$(curl -sS "https://ascii.dev/api/box/v1/boxes/$CDN_ID" \
  -H "Authorization: Bearer $BOX_API_KEY" | jq -r .previewHost)
echo "$CDN_HOST" > .box-cdn-host
```

Box exposes the box's port 80 at `https://<previewHost>` with a free TLS cert.
The phone-side updater requires HTTPS.

### Build + publish

`scripts/box-build.sh` used to do the Mode B variant below. It is retired (it
fetched with `--depth 1`, so every APK got versionCode 1, built origin/main
instead of the release commit, and left the manifest URL at
`example.invalid`) and now only refuses. Releases go through
`scripts/release.sh --box` (build on the long-lived box via `box-rebuild.sh`,
publish to GitHub Releases); see `docs/releases.md`. Historical outline:

1. `POST /boxes/$SNAP_ID/fork` → fresh build box.
2. Mount keystore + passphrase secrets into the fork.
3. `ssh box 'cd vibe && git pull && VERSION_CODE=$(git rev-list --count HEAD) make apk-release'`
4. `scp apk + manifest from build box to cdn box's /var/www/box/`
5. `DELETE /boxes/$forkId`.

Per-build cost: ~30 s build, ~15 s fork spin-up. Storage in the fork is
COW so you pay near-zero for the disk.

`make apk-release` is a Makefile target that:

- Picks `VERSION_CODE` from env (defaults to `git rev-list --count HEAD`)
- Picks `VERSION_NAME` from env (defaults to `$(git describe --tags --always)`)
- Signs with `$KEYSTORE_PATH` / `$KEYSTORE_PASS`
- Writes `build/vibe-os-${VERSION_CODE}.apk` and `build/vibe-latest.json`

(The Linux-host NDK toolchain path is already auto-detected in the Makefile
via `uname -s`; override with `NDK_HOST=...` if you cross-build from
somewhere else.)

### Self-update on the phone

A new headless service at
`vibe/android/eink/minimal_phone/services/updater/index.js` runs alongside
`services/claude_bridge/` and polls the manifest URL every N hours.

Manifest format (`vibe-latest.json`):

```json
{
  "versionCode": 1234,
  "versionName": "2026.06.01-9f378b37",
  "url": "https://vibe-cdn.preview.box.ascii.dev/vibe-os-1234.apk",
  "sha256": "deadbeef...",
  "minSupportedVersionCode": 1000,
  "rolloutPercent": 100
}
```

Update flow inside the service:

1. On init (app boot, hot reload) and on the bus event `updater_check`
   (emitted by `data/providers/updater.check` via the existing claude_bridge
   dispatch), call `env.http(manifestUrl, cb)`. There is no internal timer
   in v1 — periodic polling would need the C main loop to emit a recurring
   event the service can subscribe to. Re-trigger from a cron via
   `vibe-data updater check` or by opening the updater view.
2. Compare `versionCode` to `state.lastSeenVersionCode`. First run: take the
   manifest as baseline, do not pop an install.
3. If `manifest.versionCode > state.lastSeenVersionCode`:
   - Write `/sdcard/berry-os/vibe/update-pending.json` with
     `{ versionCode, versionName, url, sha256 }` as a marker.
   - A JNI hook on the C main thread (TODO, not yet landed) reads the marker,
     uses Android's DownloadManager to fetch the APK to `/sdcard/Download/`,
     verifies SHA-256, then fires the install intent. DownloadManager handles
     binary downloads + progress + wifi-only policy — `env.http` body is
     exposed as a JS string only so we cannot pull
     binaries from JS.
   - The JNI hook fires `Intent ACTION_VIEW` with mime
     `application/vnd.android.package-archive` + `FLAG_GRANT_READ_URI_PERMISSION`.
     The user sees the standard "Update" confirm screen.
   - On `updater_installed` (emitted by the hook after a successful
     `pm install` callback), the service advances
     `state.lastSeenVersionCode` so the next poll doesn't re-prompt.

Why a marker file instead of calling the install intent directly from the
service: services run inside the JS bridge thread; firing an intent needs the
NativeActivity's main thread (see `hosts/android/jni/host_android.c`). Mirrors the pattern used by
`testbed.json` and `claude-query.json`.

### Silent install? Probably not

Stock Android requires `REQUEST_INSTALL_PACKAGES` permission *and* a user
tap per install, unless the app is:

- the device-policy controller (DPC),
- system-signed (factory-installed in `/system/priv-app`), or
- signed with the same key as the previous install AND the user toggled
  "Install from this source" once.

The last bullet is our actual path: after the first manual install, the user
flips "Install from this source" for Vibe in Settings, and subsequent updates
just need the standard install confirmation. We do not chase true silent
install — it's not worth the device-owner setup ceremony for our threat model.

### Rollback

Updater keeps the previous APK at `/sdcard/Download/vibe-prev.apk` and
records the previous versionCode. The Settings app gets a "Roll back"
button that fires the same install intent against the saved APK. Crash-loop
detection is out of scope for v1.

## Cost notes

- Base box runs only during bootstrap and re-baselining (~hours/year). Stop it
  immediately after snapshotting.
- CDN box is always-on but idle, costs roughly continuous 4 vCPU / 8 GB. At
  the $20-for-555h tier that eats all of it. Two cheaper options:
  - Use GitHub Releases or an S3 bucket as the CDN (free), keep Box only
    for builds. Recommended.
  - Use Cloudflare R2 + the build box's `scp` outbound for upload.
- Per-build forks live ~1 min each. At 30 releases/month that's 0.5 h, lost
  in the noise.

If we go with the S3/GitHub Releases CDN path, the `$20/mo` plan is more than
enough for hundreds of builds.

## Open questions / follow-ups

- Box "secrets" API shape is not documented yet — the calls above are
  inferred from the doc index. Verify against `box-v1.yaml` once we have an
  account.
- The phone-side install intent path needs a small JNI hook
  (see `hosts/android/jni/host_android.c`); not landed yet. Tracked separately.
- Boxes are x86_64. Vibe's runtime target is arm64-v8a; NDK cross-compiles
  fine, but our build script must not accidentally `apt install` a host
  toolchain that overrides the NDK's clang. The bootstrap script keeps the
  NDK on a separate PATH only when building.
- Version bumping: deriving `versionCode` from `git rev-list --count HEAD`
  is simple and monotonic, but it doesn't survive history rewrites. Acceptable
  for now; switch to a CI-managed counter if we ever rebase main.

## Related files

- `scripts/box-bootstrap.sh` — one-time toolchain install on a fresh box.
- `scripts/box-build.sh` — retired Mode B script; refuses and points at `scripts/release.sh`.
- `scripts/release.sh` — the release path (`--box` builds on the Ascii Box).
- `vibe/android/eink/minimal_phone/services/updater/index.js` — Mode B
  phone-side poll-and-prompt-to-update service (dormant until a manifest URL
  is dropped at `data/services/updater.json`).
- `vibe/android/eink/minimal_phone/data/providers/updater/index.js` — vibe-data
  CLI provider that emits `updater_check` / reads service state.
- `Makefile` — `apk` (debug, Mode A) and `apk-release` (Mode B) targets, plus
  the host-OS NDK toolchain auto-detect.
- `docs/claude-code-on-device.md` — no-proot ELF runtime explanation.
