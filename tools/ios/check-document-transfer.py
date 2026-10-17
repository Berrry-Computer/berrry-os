"""Verify persisted bytes after the simulator Files-provider UI round trip.

Usage: python3 tools/ios/check-document-transfer.py TEST_LOG SIMULATOR_UDID
The UI test prints its unique fixture ID; no personal files are read.
"""
import json
from pathlib import Path
import re
import subprocess
import sys

log = Path(sys.argv[1]).read_text()
runs = re.findall(r"DOCUMENT_TRANSFER_RUN=([A-F0-9-]{36})", log)
if len(runs) != 1 or "** TEST SUCCEEDED **" not in log:
    raise SystemExit("Expected one completed document-transfer UI test")
container = Path(subprocess.check_output([
    "xcrun", "simctl", "get_app_container", sys.argv[2], "com.berrry.os", "data"
], text=True).strip())
root = container / "Documents"
name = "Transfer-" + runs[0] + ".txt"
copies = list(root.glob("Import-*/" + name))
if len(copies) != 1:
    raise SystemExit(f"Expected one imported copy, found {len(copies)}")
expected = b"Berrry document transfer fixture\n"
for path in [root / name, copies[0], root / "data" / name]:
    if path.read_bytes() != expected:
        raise SystemExit(f"Fixture bytes differ: {path.relative_to(root)}")
print(json.dumps({"run": runs[0], "sourceRetained": True,
                  "importMatches": True, "exportMatches": True,
                  "importPath": str(copies[0].relative_to(root)),
                  "exportPath": "data/" + name}, indent=2))
