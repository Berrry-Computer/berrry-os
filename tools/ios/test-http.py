#!/usr/bin/env python3
"""Run the native NSURLSession adapter against a local HTTP fixture."""
import http.server
import json
from pathlib import Path
import subprocess
import threading
import tempfile

root = Path(__file__).resolve().parents[2]
qjs = root / 'tools/kindle/artifacts/quickjs-2026-06-04'
out = root / 'build/ios-http-smoke'
subprocess.run(['xcrun', 'clang', '-fobjc-arc', '-fblocks', '-fwrapv', '-D_GNU_SOURCE',
                '-DCONFIG_VERSION="2026-06-04"', '-I'+str(qjs), '-I'+str(root/'engine'),
                '-I'+str(root/'app/jni'), str(root/'tools/ios/http-smoke.m'),
                *[str(root/'engine'/(f + '.c')) for f in ['util', 'modules', 'raster', 'canvas', 'canvas_ext', 'terminal',
                                                          'input', 'env', 'fs', 'widgets', 'state', 'runtime',
                                                          'layers_env']],
                *[str(root/'engine/layers'/(f + '.c')) for f in ['layer_model', 'layer_cpu', 'layer_gpu_none',
                                                                 'layer_scene']],
                *[str(qjs / f) for f in ['quickjs.c', 'libregexp.c', 'libunicode.c', 'cutils.c', 'dtoa.c']],
                '-framework', 'Foundation', '-o', str(out)], check=True)

class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length'])).decode()
        payload = json.dumps({'body': body, 'header': self.headers.get('X-Berrry-Test')}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
    def log_message(self, *_args):
        pass

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with tempfile.TemporaryDirectory(prefix='berrry-ios-smoke-') as data:
        (Path(data) / 'state').mkdir()
        (Path(data) / 'data').mkdir()
        subprocess.run([str(out), f'http://127.0.0.1:{server.server_port}/echo',
                        str(root / 'build/ios-resources'), data], check=True, timeout=20)
finally:
    server.shutdown()
    server.server_close()
