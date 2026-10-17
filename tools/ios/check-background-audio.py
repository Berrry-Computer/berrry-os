"""Verify native playback telemetry from the simulator background-audio UI test.

Usage: python3 tools/ios/check-background-audio.py TEST_LOG SIMULATOR_UDID
Only the UUID-scoped debug fixture report is read.
"""
import json
from pathlib import Path
import re
import subprocess
import sys

log = Path(sys.argv[1]).read_text()
runs = re.findall(r"AUDIO_BACKGROUND_RUN=([A-F0-9-]{36})", log)
if len(runs) != 1 or "** TEST SUCCEEDED **" not in log:
    raise SystemExit("Expected one completed background-audio UI test")
container = Path(subprocess.check_output([
    "xcrun", "simctl", "get_app_container", sys.argv[2], "com.berrry.os", "data"
], text=True).strip())
report = json.loads((container / "Documents" / "TestRuns" / runs[0] / "audio-background.json").read_text())
assert report["applicationState"] == "background", report
assert report["backgroundSeconds"] >= 6, report
assert report["backgroundTransitions"] >= 1, report
assert report["queueOwned"] and report["playing"], report
assert report["position"] > 0 and report["duration"] > 0, report
assert report["error"] is None, report
print(json.dumps({"run": runs[0], **report}, indent=2))
