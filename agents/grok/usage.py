"""Read the Grok allowance in a private PTY. Never attach to a user terminal."""
import fcntl
import json
import os
import re
import select
import signal
import struct
import sys
import tempfile
import termios
import time

CSI = re.compile(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*?(?:\x07|\x1b\\))')
LIMIT = re.compile(r'(Weekly|Monthly) limit(?: \(([^()│]{1,60})\))?[\s│]*[█░]{30}\s*(\d{1,3})%')
RESET = re.compile(r'Resets:\s*([A-Za-z]+ \d{1,2}, \d{1,2}:\d{2})')


def parse(screen):
    text = CSI.sub('', screen)
    match = LIMIT.search(text)
    if not match or int(match[3]) > 100:
        return None
    reset = RESET.search(text, match.end())
    return dict(cycle='week' if match[1] == 'Weekly' else 'month',
                plan=match[2] or 'Grok', used=int(match[3]),
                reset=reset[1] if reset else '', at=int(time.time() * 1000))


def probe():
    pid, fd = os.forkpty()
    if not pid:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 100, 0, 0))
        os.environ['TERM'] = 'xterm-256color'
        # A dedicated working directory keeps the probe out of project history.
        # Only resume our own fixed session, never the user's last conversation.
        home = os.environ['GROK_HOME']
        folder = os.path.join(home, 'berrry-probe')
        os.makedirs(folder, mode=0o700, exist_ok=True)
        os.chdir(folder)
        from urllib.parse import quote
        session = 'b98aa463-b2d3-408d-9d60-057080dc6bcc'
        saved = os.path.join(home, 'sessions', quote(os.getcwd(), safe=''), session)
        flag = '--resume' if os.path.isdir(saved) else '--session-id'
        os.execvp('grok', ['grok', flag, session])
    try:
        data = bytearray()
        phase = 0
        deadline = time.monotonic() + 14
        while time.monotonic() < deadline and len(data) < 2000000:
            if not select.select([fd], [], [], 0.25)[0]:
                continue
            block = os.read(fd, 65536)
            if not block:
                break
            data.extend(block)
            text = CSI.sub('', data.decode('utf8', 'replace'))
            if phase == 0 and 'Grok ' in text and '❯' in text and b'\x1b]0;grok' in data:
                os.write(fd, b'/usage')
                phase = 1
            elif phase == 1 and 'View usage' in text:
                # Submit only after the slash command picker recognizes it.
                os.write(fd, b'\r')
                phase = 2
            elif phase == 2:
                result = parse(data.decode('utf8', 'replace'))
                if result and (result['reset'] or 'Session usage' in text):
                    return result
    finally:
        try:
            os.write(fd, b'\x11\x11')
        except OSError:
            pass
        for _ in range(20):
            if os.waitpid(pid, os.WNOHANG)[0]:
                break
            time.sleep(.05)
        else:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(fd)


if __name__ == '__main__':
    try:
        result = probe() or {}
    except OSError:
        result = {}
    if len(sys.argv) == 1:
        print(json.dumps(result))
    else:
        # Only parsed allowance data crosses into the widget, never PTY text.
        folder = os.environ['GROK_HOME']
        result['request'] = sys.argv[1]
        with tempfile.NamedTemporaryFile(mode='w', dir=folder, delete=False) as tmp:
            json.dump(result, tmp)
        os.replace(tmp.name, os.path.join(folder, 'berrry-usage.json'))
