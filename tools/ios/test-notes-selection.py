#!/usr/bin/env python3
"""Verify Notes Unicode selection across native Copy-menu dismissal on a simulator."""
import argparse
import datetime
import json
from pathlib import Path
import subprocess
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('simulator', help='Booted iOS simulator UDID')
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
stem = root / 'build' / ('ios-notes-selection-' + datetime.datetime.now().strftime('%Y%m%d-%H%M%S'))
stem.parent.mkdir(parents=True, exist_ok=True)
log = stem.with_suffix('.log')
result = stem.with_suffix('.xcresult')
# A failed Copy must not inherit the expected text from an earlier run.
subprocess.run(['xcrun', 'simctl', 'pbcopy', args.simulator],
               input=('notes-selection-fixture-' + str(uuid.uuid4())).encode(), check=True)
with log.open('w') as output:
    subprocess.run([
        'xcodebuild', '-project', 'app/ios/Berrry.xcodeproj', '-scheme', 'Berrry',
        '-configuration', 'Debug', '-sdk', 'iphonesimulator',
        '-destination', 'platform=iOS Simulator,id=' + args.simulator,
        '-derivedDataPath', 'build/ios', '-resultBundlePath', str(result),
        '-only-testing:BerrryUITests/SmokeTests/testNotesUnicodeWordSelection',
        '-parallel-testing-enabled', 'NO', 'CODE_SIGN_IDENTITY=-', 'test',
    ], cwd=root, stdout=output, stderr=subprocess.STDOUT, check=True)
if "testNotesUnicodeWordSelection]' passed" not in log.read_text():
    raise RuntimeError('Notes selection test did not run to a pass; see ' + str(log))
expected = 'café monde'
actual = subprocess.check_output(['xcrun', 'simctl', 'pbpaste', args.simulator])
exact = actual == expected.encode()
stem.with_suffix('.clipboard.json').write_text(json.dumps(
    {'expected': expected, 'exact': exact}, ensure_ascii=False) + '\n')
if not exact:
    raise RuntimeError('Clipboard differs from extended selection; see ' + str(log))
print('PASS: Unicode hold, Copy, menu dismissal, drag, Copy:', result)
