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
expected = "eb7bbb4ddf590ec3d0d2a1ee5c3845ef4984d9e440965a3e7c920cd0c906df94"
if hashlib.sha256(threaded.read_bytes()).hexdigest() != expected:
    raise SystemExit("Unexpected Zig Threaded source; refusing to patch it")
tls = source / "std/crypto/tls/Client.zig"
if hashlib.sha256(tls.read_bytes()).hexdigest() != "1464bd0d53f799e7714fa073a0783cb94c68c10fb1ab4381246e01f9cb130c8a":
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
