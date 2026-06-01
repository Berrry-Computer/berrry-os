# Remote APK Builds + Self-Update via Ascii Box

This doc covers building Vibe APKs in an ASCII [Box](https://box.ascii.dev/) VM
and letting the running app self-update from those builds. It is the recommended
flow for anyone who doesn't have a Mac with the full Android SDK lying around
(e.g. when iterating from on-device Claude inside proot).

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

```
   one-time                                   per release
   --------                                   -----------

   [your laptop]                              [your laptop or cron]
        |                                            |
        | POST /boxes  -> base box                   | POST /boxes/{base}/fork
        | ssh, run box-bootstrap.sh                  | ssh, run box-build.sh
        | box fork -> snapshot id "vibe-base"        |   - git pull
        |                                            |   - make apk
                                                     |   - jarsign w/ release key
                                                     |   - cp APK to /var/www/box
                                                     | DELETE /boxes/{fork}
                                                     |
                                                     v
                              https://<box-id>.preview.box.ascii.dev/
                                  vibe-latest.json   (versionCode, sha256, url)
                                  vibe-<sha>.apk
                                                     |
                                                     v
                                            [phone, services/updater]
                                                     |
                                                     | env.http GET vibe-latest.json
                                                     | if newer: download APK
                                                     | fire ACTION_VIEW install intent
                                                     | user taps "Update"
```

Two boxes ever exist long-term:

- **`vibe-base`** (snapshot only, not running) — base image with SDK/NDK/repo
  installed. Updated rarely (when toolchain or system deps move).
- **`vibe-cdn`** (running, cheap, just an nginx) — hosts `vibe-latest.json`
  and the APKs the phone polls. The CDN box does not need the build toolchain;
  if you'd rather not run a permanent box for this, push the APK to an
  external host (S3, GitHub Releases, your own server) instead.

Every release spawns a third, short-lived box (a fork of `vibe-base`) that
runs the actual build and dies.

## One-time setup

### 1. Create the Box account

Sign up at [box.ascii.dev](https://box.ascii.dev/), grab an API key from the
dashboard, export it locally:

```bash
export BOX_API_KEY="box_live_..."
```

### 2. Spin up the base box

```bash
BOX_ID=$(curl -sS -X POST "https://ascii.dev/api/box/v1/boxes" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"vibe-base-build","ttlSeconds":14400}' | jq -r .id)

# Install your public key so you can ssh in
curl -sS -X POST "https://ascii.dev/api/box/v1/boxes/$BOX_ID/sshkey" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"publicKey\":\"$(cat ~/.ssh/id_ed25519.pub)\"}"

BOX_HOST=$(curl -sS "https://ascii.dev/api/box/v1/boxes/$BOX_ID" \
  -H "Authorization: Bearer $BOX_API_KEY" | jq -r .sshHost)
```

### 3. Bootstrap the toolchain

```bash
scp scripts/box-bootstrap.sh "ubuntu@$BOX_HOST":/tmp/
ssh "ubuntu@$BOX_HOST" 'bash /tmp/box-bootstrap.sh'
```

`box-bootstrap.sh` installs JDK 21, Android cmdline-tools, the exact NDK and
build-tools versions Vibe requires, clones the repo, runs `make apk` once to
prove everything works, then deletes the build artifacts.

### 4. Snapshot

```bash
SNAP_ID=$(curl -sS -X POST "https://ascii.dev/api/box/v1/boxes/$BOX_ID/fork" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -d '{"name":"vibe-base"}' | jq -r .id)
echo "$SNAP_ID" > .box-snapshot-id
```

Stop the original (snapshot keeps the disk image):

```bash
curl -sS -X POST "https://ascii.dev/api/box/v1/boxes/$BOX_ID/stop" \
  -H "Authorization: Bearer $BOX_API_KEY"
```

### 5. Provision release signing keystore

Generate a keystore *once* (locally, not on the box) and upload it as a Box
secret. **Same keystore must sign every release** or installs are rejected
as a different app.

```bash
keytool -genkey -v \
  -keystore vibe-release.keystore \
  -alias vibe-release \
  -keyalg RSA -keysize 2048 -validity 36500 \
  -storepass "$KEYSTORE_PASS" -keypass "$KEYSTORE_PASS" \
  -dname "CN=Vibe OS,O=$ORG,C=$COUNTRY"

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

### 6. Spin up the CDN box (optional)

If you'd rather not push to S3/GitHub:

```bash
CDN_ID=$(curl -sS -X POST "https://ascii.dev/api/box/v1/boxes" \
  -H "Authorization: Bearer $BOX_API_KEY" \
  -d '{"name":"vibe-cdn","ttlSeconds":0}' | jq -r .id)

ssh "ubuntu@$(box host $CDN_ID)" '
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
The phone-side updater requires HTTPS, so route through the preview host, not
the raw IPv4.

## Per-release build

`scripts/box-build.sh` (see file) does:

1. `POST /boxes/$SNAP_ID/fork` → fresh build box.
2. Mount keystore + passphrase secrets into the fork.
3. `ssh box 'cd vibe && git pull && VERSION_CODE=$(git rev-list --count HEAD) make apk-release'`
4. `scp apk + manifest from build box to cdn box's /var/www/box/`
5. `DELETE /boxes/$forkId`.

Per-build cost: ~30 s build, ~15 s fork spin-up. Storage in the fork is
COW so you pay near-zero for the disk.

`make apk-release` is a new Makefile target that:

- Picks `VERSION_CODE` from env (defaults to `git rev-list --count HEAD`)
- Picks `VERSION_NAME` from env (defaults to `$(git describe --tags --always)`)
- Signs with `$KEYSTORE_PATH` / `$KEYSTORE_PASS` (no fallback to debug keystore)
- Writes `build/vibe-os-${VERSION_CODE}.apk` and `build/vibe-latest.json`

Note: the existing Makefile hardcodes
`$(NDK)/toolchains/llvm/prebuilt/darwin-x86_64/...` for libc++_shared.so.
That doesn't resolve on the Linux box. The Makefile needs to detect host OS
and use `linux-x86_64` there.

## Self-update on the phone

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

1. `env.timer(6 * 3600 * 1000)` — poll every 6 h.
2. `env.http(manifestUrl, cb)` — fetch and parse.
3. Compare `versionCode` with the running app's. Currently the running
   versionCode is hardcoded as `1` in the Makefile; updater pulls it from a
   service-owned state file `state/services/updater.json` that the build
   pipeline writes alongside the APK on the phone.
4. If `manifest.versionCode > installed.versionCode`:
   - Download APK to `/sdcard/Download/vibe-latest.apk` via `env.http` with
     binary mode + `env.fs.writeBytes` (landed in commit 1899130b).
   - Verify SHA-256 matches manifest.
   - Drop a marker file `/sdcard/berry-os/vibe/update-ready.json` containing
     the path + manifest. A small JNI hook (to be added in a follow-up
     commit) on the main thread reads this file and fires
     `Intent ACTION_VIEW` with mime `application/vnd.android.package-archive`
     and `FLAG_GRANT_READ_URI_PERMISSION`. The user sees the standard "Update"
     confirm screen.

Why a marker file instead of calling the install intent directly from the
service: services run inside the JS bridge thread; firing an intent needs the
NativeActivity's main thread (see `main.c`). Mirrors the pattern used by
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
  (see `app/jni/main.c`); not landed yet. Tracked separately.
- Boxes are x86_64. Vibe's runtime target is arm64-v8a; NDK cross-compiles
  fine, but our build script must not accidentally `apt install` a host
  toolchain that overrides the NDK's clang. The bootstrap script keeps the
  NDK on a separate PATH only when building.
- Version bumping: deriving `versionCode` from `git rev-list --count HEAD`
  is simple and monotonic, but it doesn't survive history rewrites. Acceptable
  for now; switch to a CI-managed counter if we ever rebase main.

## Related files

- `scripts/box-bootstrap.sh` — one-time toolchain install on a fresh box.
- `scripts/box-build.sh` — per-release fork + build + upload + cleanup.
- `vibe/android/eink/minimal_phone/services/updater/index.js` — phone-side
  poll-and-prompt-to-update service.
- `Makefile` — `apk-release` target plus the host-OS NDK toolchain fix.
