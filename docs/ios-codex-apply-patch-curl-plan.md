# iOS Codex: apply_patch on /Documents, and curl (plan, 2026-12-08)

Handoff from a session that started in berrry-server. The work below is half
done; this file is the source of truth for what remains.

## Background

Codex on the iPad (session of 2026-12-07, backup in
`scratch/ipad-backup/codex-latest.jsonl`) hit three errors:

1. `curl: command not found`. **Fixed in `de0b7af9`**: a bare `curl` runs
   `pkg install curl` on first use (`berrry_curl_main`, `CommandWasi.m`).
2. `writeStdout('text')` gave a bare `TypeError`. **Fixed in `de0b7af9`**
   (message now points at `print()`).
3. `apply_patch` failed: `Failed to read file to update
   /Documents/berry-os/os/apps/media/chords@full/index.js: No such file or
   directory (os error 2)`. **Root cause found, fix written, not verified.**

`de0b7af9` also stops the launcher treating `codex --codex-run-as-*` (Codex's
internal helper modes) as an interactive prompt. It is committed on `main`,
not pushed.

The chords edit Codex made lives only on the iPad (uncommitted in its
`Documents/berry-os` checkout, which cannot push) and in
`scratch/ipad-backup/chords/index.js`.

## 1. apply_patch on virtual paths (finish first)

**Cause.** The session ran `workspace-write`. Under that policy the apply_patch
runtime passes `follow_symlinks: false`, so `LocalFileSystem` reads and writes
through `exec-server/src/no_follow/unix.rs`. That walk opens `"/"` and then
`openat`s each component relative to it (`Documents`, `berry-os`, ...). The VFS
shim (`tools/ios/vfs/berrry_vfs_libc.c`) only rewrites whole paths that start
with `/Documents`, so the relative `Documents` component misses and returns
ENOENT. The existing arg0 test (`testApplyPatchOnVirtualDocumentsPath`) passes
because the helper takes the follow-symlinks path.

**Fix (uncommitted, in `build/codex-src`, NOT yet in
`tools/ios/patches/codex-ios-embedded.patch`).** In `no_follow/unix.rs`,
`components()` maps the path through the shim first, on iOS only. The shim
keeps container roots without `/private`, and `/var` is a symlink that a
no-follow walk rejects, so `/private` is put back:

```rust
#[cfg(target_os = "ios")]
fn host_path(path: &Path) -> io::Result<PathBuf> {
    use std::ffi::CStr;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::ffi::OsStringExt;
    unsafe extern "C" {
        fn berrry_vfs_in(path: *const libc::c_char, buf: *mut libc::c_char) -> *const libc::c_char;
    }
    let virtual_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    let mut buffer = vec![0 as libc::c_char; libc::PATH_MAX as usize];
    let real = unsafe { berrry_vfs_in(virtual_path.as_ptr(), buffer.as_mut_ptr()) };
    if real.is_null() {
        return Err(io::Error::last_os_error());
    }
    let real = unsafe { CStr::from_ptr(real) }.to_bytes();
    let real = if real.starts_with(b"/var/") {
        [b"/private".as_slice(), real].concat()
    } else {
        real.to_vec()
    };
    Ok(PathBuf::from(OsString::from_vec(real)))
}

// in components(), after the is_absolute check:
#[cfg(target_os = "ios")]
let host = host_path(path)?;
#[cfg(target_os = "ios")]
let path = host.as_path();
```

`berrry_vfs_in` is `HIDDEN` in the static archive `cli/build.rs` force-loads
into the same image, so it should link; confirm at build time.

**Test (uncommitted, `hosts/ios/NativeTests/CodexCommandTests.m`).**
`testExecTurnAppliesPatchUnderWorkspaceWrite` runs a whole `codex exec -s
workspace-write` turn against an in-test mock of the Responses API
(`startResponsesServer:`), which answers with two `apply_patch` custom tool
calls (absolute `/Documents/...` path, then relative), then a bare completion.
It asserts exit 0, the file ends `one\nthree\n`, and no request body contains
"Failed to read" / "No such file".

**Steps.**
1. Run that test against the *current* framework (the fix is not in it until
   the framework is rebuilt) and confirm it fails with the iPad's error. If it
   fails differently (mock SSE shape, provider config, websockets), fix the
   test first. The iPad must be unlocked; the last attempt sat waiting on
   that.
   ```
   xcodebuild test -project hosts/ios/Berrry.xcodeproj -scheme BerrryNative \
     -configuration Debug -sdk iphoneos -derivedDataPath build/ios \
     -destination id=00008103-0009313214D0801E -allowProvisioningUpdates \
     "BERRRY_WINE_LDFLAGS=-force_load $PWD/build/wine/ios-iphoneos/libberrry_wine.a" \
     CURRENT_PROJECT_VERSION=2019 \
     "-only-testing:BerrryNativeTests/CodexCommandTests/testExecTurnAppliesPatchUnderWorkspaceWrite" \
     > scratch/ipad-exec-patch-repro.log 2>&1
   ```
2. Rebuild the framework (`tools/ios/build-codex-framework.sh iphoneos`) and
   rerun. Writes under workspace-write go through `file_system_for_writes` ->
   `sandboxed()`, which may spawn `codex --codex-run-as-fs-helper`; that has
   never run on iOS. If it fails, that is the next bug, not a test problem.
3. Regenerate `tools/ios/patches/codex-ios-embedded.patch` from
   `build/codex-src` (tracked diff plus the untracked new files listed by
   `git -C build/codex-src ls-files --others --exclude-standard`). Check that
   `tools/ios/fetch-codex.sh` on a fresh clone applies it and that the only
   new hunk is `no_follow/unix.rs`.
4. Rerun the Codex, WASI, WASIX, Command and CommandJob suites (92 tests, 0
   failures before this change). Note the `ios-berrry-os.md` Codex section.
5. Commit the patch, test and doc together.

**Status (2026-12-08): done.** The test first failed differently: under
`approval: never` (exec's default) iOS has no platform sandbox, so the patch
was rejected ("writing outside of the project") before any read. The iPad
session was `on-request` and the user approved. The test now runs
`approval_policy="on-request"` with `approvals_reviewer="auto_review"` (the mock
answers the reviewer with an allow), which reproduced the iPad's exact
"Failed to read" before the fix and passes after it. The fs helper was not
needed. 94 tests (Codex, WASI, WASIX, Command, CommandJob), 6 skipped, 0
failures on the iPad.

## 2. Bundle curl in the app

Nothing ruled it out. rg/jaq/sd/hexyl are bundled because they are built from
source; curl is a prebuilt Wasmer WASIX binary, so it went into `pkg`.
Tarball is 1.6 MB.

- At build time fetch the pinned tarball from `tools/ios/wasi-packages.json`,
  check `wasm_sha256`, and copy `curl.wasm` into the bundled `wasi-bin` and
  the CA bundle into the app resources.
- Point the default `CURL_CA_BUNDLE` (command jobs) at the bundled CA file
  when `Documents/share/curl/ca-certificates.crt` is absent.
- Keep `berrry_curl_main` as the fallback; update its test and the docs.

**Status (2026-12-08): done.** `"bundle": true` on the curl entry;
`tools/ios/fetch-bundled-wasi.sh` (from `scripts/build-ios.sh`) checks both
hashes and copies `wasi-bin/curl.wasm` and `wasi-bin/share/curl/ca-certificates.crt`.
`berrry_curl_main` runs Documents/bin, then the bundled copy, then installs.
iPad: `testBundledCurlNeedsNoInstall` (HTTPS with the default CA) and the
local-server test on the bundled curl pass.

## 3. Benchmark WASIX curl vs native curl (on the iPad)

Native candidate: ios_system's `curl_ios` project in `build/ios-system`
(Apple's curl 8.1.2 fork, OpenSSL 1.1.1w and libssh2 xcframeworks from
`build/ios-system/xcfs/Package.swift`, as a-Shell ships). Not built yet.

- Build `curl_ios.framework` for iphoneos and embed it (plus openssl and
  libssh2) for a benchmark build only; do not ship it by default without a
  decision.
- Workloads, best of 5 on device, cold and warm: HTTPS HEAD example.com,
  HTTPS GET of a 1 MB and a 20 MB file (throughput), 10 sequential small
  requests (startup cost: wasm3 loads and lazily compiles curl.wasm each run).
- Report: wall time, and for the wasm side split load/compile from transfer.
- Add the rows to the **Speed** table in `ios-berrry-os.md` (the existing curl
  row is simulator-only: 0.08 s native Mac vs 0.95 s wasm3 -O2).
- The result decides between: bundle WASIX curl (item 2), ship native
  `curl_ios`, or keep both.

**Status (2026-12-08): measured; the decision is open.** Native curl is 7-14x
faster warm on network work and 29x on startup (table in `ios-berrry-os.md`,
"curl on the iPad"). WASIX curl stays bundled (item 2). Shipping native
`curl_ios` needs a decision, plus: the tool reads the process environment, so
it must get the job's `CURL_CA_BUNDLE` (or a default CA path) another way, and
openssl + libssh2 frameworks (+4.8 MB) go into the app. Benchmark-only scripts:
`tools/ios/build-curl-native-framework.sh`, `tools/ios/embed-curl-native.sh`;
test: `NativeTests/CurlBenchmarkTests.m` (skips without
`BERRRY_CURL_BENCH` and the embedded framework).
