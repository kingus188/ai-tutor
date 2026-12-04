"""Measure the built server's HTTP-to-provider path in isolation (requires psutil).

Run after npm run build: python scripts/worksheet-load.py BODY.json CONCURRENCY
Set DATABASE_URL to a disposable PostgreSQL database (the server migrates it).
Uses loopback and an independent stub provider. The 350 ms
provider hold allows concurrent requests to overlap. No credentials are required.
"""

import concurrent.futures
import http.client
import http.server
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import psutil


class Provider(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        remaining = int(self.headers["Content-Length"])
        while remaining:
            chunk = self.rfile.read(min(remaining, 65536))
            if not chunk:
                return
            remaining -= len(chunk)
        time.sleep(0.35)
        result = json.dumps({
            "id": "test", "object": "chat.completion", "created": 0, "model": "fixture",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {
                "role": "assistant", "content": '{"questions":[]}'}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(result)))
        self.end_headers()
        self.wfile.write(result)

    def log_message(self, *args):
        pass


def run(body_path, concurrency):
    if not os.environ.get("DATABASE_URL", "").startswith(("postgres://", "postgresql://")):
        raise SystemExit("Set DATABASE_URL to a disposable PostgreSQL database")
    body = Path(body_path).read_bytes()
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        env = {**os.environ, "HOST": "127.0.0.1", "PORT": str(port),
               "EMENDA_ANALYSIS_KEY": "x" * 32, "QUESTION_INTAKE_MODEL": "default",
               "LLM_MODEL": "fixture", "LLM_MODELS": "", "LLM_API_KEY": "fixture",
               "RUOYU_COMPAT_PORT": "0", "RUOYU_QUESTIONS_ENABLED": "false",
               "LLM_BASE_URL": f"http://127.0.0.1:{provider.server_port}/v1"}
        server = subprocess.Popen(["node", "apps/server/dist/index.js"], env=env,
                                  stdout=subprocess.DEVNULL)
        try:
            for _ in range(150):
                if server.poll() is not None:
                    raise RuntimeError("server exited before startup")
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
                    conn.request("GET", "/health")
                    if conn.getresponse().status == 200:
                        break
                except OSError:
                    time.sleep(0.1)
                finally:
                    conn.close()
            else:
                raise RuntimeError("server startup timed out")
            process = psutil.Process(server.pid)
            baseline = peak = process.memory_info().rss

            def submit():
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
                start = time.monotonic()
                try:
                    conn.request("POST", "/api/v1/problems/analyze-images", body, {
                        "Content-Type": "application/json", "X-Emenda-Analysis-Key": "x" * 32})
                    response = conn.getresponse()
                    response.read()
                    return response.status, round(time.monotonic() - start, 3)
                finally:
                    conn.close()

            with concurrent.futures.ThreadPoolExecutor(concurrency) as pool:
                futures = [pool.submit(submit) for _ in range(concurrency)]
                while not all(f.done() for f in futures):
                    peak = max(peak, process.memory_info().rss)
                    time.sleep(0.005)
            print(json.dumps(dict(bytes=len(body), concurrency=concurrency,
                                  baselineMiB=round(baseline / 2**20, 1),
                                  peakMiB=round(peak / 2**20, 1),
                                  responses=[f.result() for f in futures])))
        finally:
            server.terminate()
            server.wait(timeout=10)
            provider.shutdown()


if __name__ == "__main__":
    run(sys.argv[1], int(sys.argv[2]))
