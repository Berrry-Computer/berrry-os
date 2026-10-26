#!/usr/bin/env python3
"""Create an isolated, pinned Zig standard library for embedded iOS probes."""
import hashlib
import pathlib
import shutil
import subprocess
import sys

source = pathlib.Path(sys.argv[1]).resolve()
target = pathlib.Path(sys.argv[2]).resolve()
root = pathlib.Path(__file__).resolve().parents[2]
threaded = source / "std/Io/Threaded.zig"
expected = "1a770001e309f24c8c58a9fdb3c095994c454cbfa9dba9d4f1dede2f134eeac7"
if hashlib.sha256(threaded.read_bytes()).hexdigest() != expected:
    raise SystemExit("Unexpected Zig Threaded source; refusing to patch it")
tls = source / "std/crypto/tls/Client.zig"
if hashlib.sha256(tls.read_bytes()).hexdigest() != "c6fbf80138bcf5cf5e46090294e94159815e2e175df56256679ddec87cf64d2c":
    raise SystemExit("Unexpected Zig TLS client source; refusing to patch it")
target.mkdir()  # Never overwrite a prior build's source.
for entry in source.iterdir():
    if entry.name == "std":
        shutil.copytree(entry, target / entry.name)
    else:
        (target / entry.name).symlink_to(entry, target_is_directory=entry.is_dir())
subprocess.run(["git", "init", "--quiet", str(target)], check=True)
subprocess.run(["git", "-C", str(target), "apply", str(root / "tools/ios/patches/zig-ios-embedded-io.patch")], check=True)
subprocess.run(["git", "-C", str(target), "apply", str(root / "tools/ios/patches/zig-ios-platform-trust.patch")], check=True)
print(f"Embedded Zig library: {target}")
