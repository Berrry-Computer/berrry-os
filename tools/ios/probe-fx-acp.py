#!/usr/bin/env python3
"""Exercise the real embedded Fx ACP server over borrowed socket streams."""
import ctypes
import json
import os
from pathlib import Path
import signal
import socket
import sys
import tempfile
import threading


def vector(strings):
    return (ctypes.c_char_p * (len(strings) + 1))(
        *(value.encode() for value in strings), None
    )


library = ctypes.CDLL(str(Path(sys.argv[1]).resolve()))
run = library.berrry_fx_run
run.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_char_p),
               ctypes.POINTER(ctypes.c_char_p), ctypes.c_int, ctypes.c_int, ctypes.c_int]
run.restype = ctypes.c_int
# A stuck native worker must not leave the verification process running forever.
signal.alarm(45)
with tempfile.TemporaryDirectory(prefix="berrry-fx-acp-") as directory:
    previous_cwd = os.getcwd()
    workspace = Path(directory, "workspace")
    workspace.mkdir()
    job_home = Path(directory, "job-home")
    job_home.mkdir()
    host_home = Path(directory, "host-home")
    host_home.mkdir()
    # Even a regression must not touch the developer's actual home/credentials.
    os.environ.clear()
    os.environ.update(HOME=str(host_home), TERM="dumb")
    os.chdir(workspace)
    try:
        for attempt in range(2):
            pairs = [socket.socketpair() for _ in range(3)]
            argv = vector(["fx", "acp"])
            env = vector([f"HOME={job_home}", "TERM=dumb", "NO_COLOR=1",
                          "VERCEL_OIDC_TOKEN=", "AI_GATEWAY_API_KEY=e2e-placeholder"])
            result = []

            def invoke():
                result.append(run(2, argv, env, *(pair[1].fileno() for pair in pairs)))

            worker = threading.Thread(target=invoke, daemon=True)
            worker.start()
            output = pairs[1][0]
            output.settimeout(10)
            pending = b""

            def request(identifier, method, params):
                global pending
                pairs[0][0].sendall((json.dumps({"jsonrpc": "2.0", "id": identifier,
                                               "method": method, "params": params}) + "\n").encode())
                while True:
                    while b"\n" not in pending:
                        chunk = output.recv(65536)
                        if not chunk:
                            raise AssertionError("ACP output ended before response")
                        pending += chunk
                        assert len(pending) <= 1024 * 1024
                    line, pending = pending.split(b"\n", 1)
                    response = json.loads(line)
                    if response.get("id") == identifier:
                        return response

            response = request(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            assert response["result"]["protocolVersion"] == 1, response
            assert response["result"]["agentInfo"]["name"] == "fx", response
            response = request(2, "berrry/unsupported", {})
            assert response["error"]["code"] == -32601, response
            response = request(3, "session/new", {"cwd": str(workspace), "mcpServers": []})
            session_id = response["result"]["sessionId"]
            assert isinstance(session_id, str) and session_id, response
            response = request(4, "session/close", {"sessionId": session_id})
            assert "result" in response, response
            pairs[0][0].shutdown(socket.SHUT_WR)
            worker.join(10)
            assert not worker.is_alive(), "ACP did not return after input EOF"
            assert result == [0], result
            assert not list(host_home.iterdir()), "Fx wrote into ambient HOME"
            assert (job_home / ".fx").is_dir(), "Fx did not use the supplied job HOME"
            pairs[2][0].setblocking(False)
            errors = bytearray()
            while True:
                try:
                    chunk = pairs[2][0].recv(65536)
                except BlockingIOError:
                    break
                if not chunk:
                    break
                errors.extend(chunk)
                assert len(errors) <= 1024 * 1024
            assert not errors, errors.decode(errors="replace")
            # Fx borrows all descriptors; it must not close any of them.
            for pair in pairs:
                for stream in pair:
                    os.fstat(stream.fileno())
                    stream.close()
            print(f"ACP attempt {attempt}: initialize, protocol error, session create/close, EOF passed")
    finally:
        os.chdir(previous_cwd)
signal.alarm(0)
