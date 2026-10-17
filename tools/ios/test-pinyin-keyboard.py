#!/usr/bin/env python3
"""Run the real Pinyin UI test, verify clipboard bytes, restore simulator keyboards."""
import argparse
import datetime
import json
from pathlib import Path
import plistlib
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('simulator', help='Booted iOS simulator UDID')
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
stem = root / 'build' / ('ios-pinyin-' + datetime.datetime.now().strftime('%Y%m%d-%H%M%S'))
log = stem.with_suffix('.log')
result = stem.with_suffix('.xcresult')
defaults = ['xcrun', 'simctl', 'spawn', args.simulator, 'defaults']
config = plistlib.loads(subprocess.check_output(defaults + ['export', 'NSGlobalDomain', '-']))
original = config.get('AppleKeyboards')
keyboards = list(original or [])
pinyin = 'zh_Hans-Pinyin@sw=Pinyin;hw=Automatic'
if pinyin not in keyboards:
    keyboards.append(pinyin)
stem.with_suffix('.keyboards.json').write_text(json.dumps(original))
try:
    subprocess.run(defaults + ['write', '-g', 'AppleKeyboards', '-array'] + keyboards, check=True)
    with log.open('w') as output:
        subprocess.run([
            'xcodebuild', '-project', 'app/ios/Berrry.xcodeproj', '-scheme', 'Berrry',
            '-configuration', 'Debug', '-sdk', 'iphonesimulator',
            '-destination', 'platform=iOS Simulator,id=' + args.simulator,
            '-derivedDataPath', 'build/ios', '-resultBundlePath', str(result),
            '-only-testing:BerrryUITests/SmokeTests/testPinyinCompositionKeyboard',
            '-parallel-testing-enabled', 'NO', 'CODE_SIGN_IDENTITY=-', 'test',
        ], cwd=root, stdout=output, stderr=subprocess.STDOUT, check=True)
    if "testPinyinCompositionKeyboard]' passed" not in log.read_text():
        raise RuntimeError('Pinyin test did not run to a pass (possibly skipped); see ' + str(log))
    actual = subprocess.check_output(['xcrun', 'simctl', 'pbpaste', args.simulator])
    if actual != '你'.encode():
        raise RuntimeError('Clipboard differs from confirmed candidate; see ' + str(log))
    stem.with_suffix('.clipboard.json').write_text(json.dumps(
        {'expected': '你', 'actual': actual.decode(), 'exact': True}, ensure_ascii=False) + '\n')
    print('PASS: real Pinyin candidate commits exactly once:', result)
finally:
    if original is None:
        subprocess.run(defaults + ['delete', '-g', 'AppleKeyboards'], check=True)
    else:
        subprocess.run(defaults + ['write', '-g', 'AppleKeyboards', '-array'] + original, check=True)
    print('Restored original simulator keyboard list')
