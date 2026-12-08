#!/bin/bash
# Build the fakefs root the GPL linuxkit flavor boots (docs/ios-berrry-os.md,
# "Linux guest (GPL flavor)"): Alpine's aarch64 minirootfs (pinned, sha256
# checked) plus a minimal /etc/inittab (busybox init only reaps; no openrc, no
# gettys) and /etc/resolv.conf, optionally with an extra Linux binary such as
# Google's Antigravity CLI. The binary is copied unmodified; it is never
# fetched or redistributed by this repo (its terms forbid modification).
#
# Usage: prepare-linuxkit-rootfs.sh OUT_DIR [--add /usr/local/bin/agy=/path/to/antigravity]...
# OUT_DIR gets data/ + meta.db. Copy it to the device with
#   xcrun devicectl device copy to --device UDID --domain-type appDataContainer \
#     --domain-identifier <bundle id> --source OUT_DIR \
#     --destination "Library/Application Support/linux/alpine"
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:?usage: prepare-linuxkit-rootfs.sh OUT_DIR [--add GUEST=HOST]...}"
shift
ALPINE_URL=https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-minirootfs-3.24.2-aarch64.tar.gz
ALPINE_SHA256=9bf70a7f18ea44094cbb5f70c58f9af129c8214745743db0e68e5502cc2ce773
DL="$ROOT/build/linuxkit-dl"
TARBALL="$DL/alpine-minirootfs-3.24.2-aarch64.tar.gz"
adds=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --add) adds+=("$2"); shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ ! -e "$OUT" ]] || { echo "$OUT exists; remove it first" >&2; exit 1; }

mkdir -p "$DL"
if [[ ! -f "$TARBALL" ]] || ! echo "$ALPINE_SHA256  $TARBALL" | shasum -a 256 -c - >/dev/null 2>&1; then
  curl -fsSL -o "$TARBALL.part" "$ALPINE_URL"
  mv "$TARBALL.part" "$TARBALL"
fi
echo "$ALPINE_SHA256  $TARBALL" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $TARBALL" >&2; exit 1; }

# fakefsify (linuxkit's importer) built for the Mac from the same source.
bash "$ROOT/tools/ios/fetch-linuxkit.sh" >/dev/null
MAC="$ROOT/build/linuxkit-mac"
if [[ ! -x "$MAC/out/tools/fakefsify" ]]; then
  mkdir -p "$MAC"
  [[ -d "$MAC/out" ]] || meson setup "$MAC/out" "$ROOT/build/linuxkit-src" -Dguest_arch=arm64 \
    -Djit=false -Djit_emit=false -Dcli_aot= -Dbuildtype=release >/dev/null
  ninja -C "$MAC/out" tools/fakefsify >/dev/null
fi

WORK="$(mktemp -d "$DL/rootfs.XXXXXX")"
trap 'rm -rf "${WORK:?}"' EXIT
python3 -I - "$TARBALL" "$WORK/root.tar" "${adds[@]+"${adds[@]}"}" <<'EOF'
import io, sys, tarfile
src, dst, adds = sys.argv[1], sys.argv[2], sys.argv[3:]
extra = {
    'etc/inittab': b'# Berrry linuxkit: init only reaps; runs come from the app.\n::sysinit:/bin/true\n',
    'etc/resolv.conf': b'nameserver 1.1.1.1\nnameserver 8.8.8.8\n',
}
binaries = {}
for spec in adds:
    guest, host = spec.split('=', 1)
    binaries[guest.lstrip('/')] = host
with tarfile.open(src, 'r:gz') as tin, tarfile.open(dst, 'w') as tout:
    for m in tin.getmembers():
        name = m.name[2:] if m.name.startswith('./') else m.name
        if name in extra or name in binaries:
            continue
        tout.addfile(m, tin.extractfile(m) if m.isfile() else None)
    def add_dirs(path):
        parts = path.split('/')[:-1]
        for i in range(1, len(parts) + 1):
            d = '/'.join(parts[:i])
            try:
                tout.getmember(d); continue
            except KeyError:
                pass
            try:
                tout.getmember('./' + d); continue
            except KeyError:
                pass
            ti = tarfile.TarInfo(d); ti.type = tarfile.DIRTYPE; ti.mode = 0o755
            tout.addfile(ti)
    for name, data in extra.items():
        ti = tarfile.TarInfo(name); ti.size = len(data); ti.mode = 0o644
        tout.addfile(ti, io.BytesIO(data))
    for name, host in binaries.items():
        add_dirs(name)
        ti = tout.gettarinfo(host, arcname=name)
        ti.uid = ti.gid = 0; ti.uname = ti.gname = 'root'; ti.mode = 0o755
        with open(host, 'rb') as f:
            tout.addfile(ti, f)
EOF
"$MAC/out/tools/fakefsify" "$WORK/root.tar" "$OUT"
echo "fakefs root in $OUT ($(du -sh "$OUT" | cut -f1))"
