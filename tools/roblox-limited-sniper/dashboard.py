"""Local dashboard for the Edge deal watcher."""

import argparse
from collections import deque
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import tomllib
import webbrowser

from edge_watcher import DISCORD_MENTIONS_FILE, load_discord_user_ids, validate_discord_user_ids
import alerting


ROOT = Path(__file__).resolve().parent
CONFIG = ROOT / "watchlist.toml"
ITEM_FIELDS = ("asset_id", "name", "label", "min_discount_percent", "creator_user_id")


def read_config():
    source = CONFIG.read_bytes()
    return source.decode("utf-8"), hashlib.sha256(source).hexdigest()


def public_config(source, revision):
    settings = tomllib.loads(source)
    items = [{key: str(item[key]) for key in ITEM_FIELDS if key in item} for item in settings["items"]]
    return {"items": items, "revision": revision, "defaultDiscount": settings.get("min_discount_percent", 0)}


def save_discord_user_ids(value):
    if not isinstance(value, str):
        raise ValueError("Enter Discord user IDs as text.")
    user_ids = validate_discord_user_ids(value.replace(",", " ").split())
    path = CONFIG.parent / DISCORD_MENTIONS_FILE
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        output.write((json.dumps(user_ids) + "\n").encode("utf-8"))
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
    return user_ids


def save_items(payload):
    source, revision = read_config()
    if payload["revision"] != revision:
        raise ValueError("The watchlist changed on disk. Reload the page before editing again.")
    settings = tomllib.loads(source)
    del settings["items"]
    header = re.search(r"(?m)^[ \t]*\[\[\s*(?:items|\"items\"|'items')\s*\]\]", source)
    if not header:
        raise ValueError("Could not find the item blocks in watchlist.toml.")
    prefix = source[:header.start()]
    blocks = []
    for item in payload["items"]:
        lines = ["[[items]]"]
        for field in ITEM_FIELDS:
            value = item.get(field, "").strip()
            if not value and field not in ITEM_FIELDS[:3]:
                continue
            if field in ("name", "label"):
                literal = json.dumps(value, ensure_ascii=False).replace(chr(127), r"\u007f")
            else:
                if not re.fullmatch(r"[0-9]{1,19}", value) or int(value) > 2**63 - 1:
                    raise ValueError(f"{field.replace('_', ' ').capitalize()} must be a valid whole number.")
                literal = str(int(value))
            lines.append(f"{field} = {literal}")
        blocks.append("\n".join(lines))
    updated = prefix + "\n\n".join(blocks) + "\n"
    parsed = tomllib.loads(updated)
    parsed.pop("items", None)
    if parsed != settings:
        raise ValueError("Cannot save items without altering other settings in watchlist.toml.")

    with tempfile.NamedTemporaryFile(dir=CONFIG.parent, delete=False) as output:
        temporary = Path(output.name)
        output.write(updated.encode("utf-8"))
    try:
        alerting.load_config(temporary)
        if read_config()[1] != revision:
            raise ValueError("The watchlist changed on disk. Reload the page before editing again.")
        os.replace(temporary, CONFIG)
    finally:
        temporary.unlink(missing_ok=True)
    return public_config(*read_config())


class EdgeProcess:
    def __init__(self):
        self.process = None
        self.revision = None
        self.mode = None
        self.stopping = False
        self.logs = deque(maxlen=160)
        self.lock = threading.Lock()

    def start(self, mode):
        if self.process and self.process.poll() is None:
            raise ValueError("The Edge watcher is already running.")
        if mode not in ("preview", "discord"):
            raise ValueError("Choose a watcher mode.")
        self.revision = read_config()[1]
        command = [sys.executable, "-u", str(ROOT / "edge_watcher.py"), "--config", str(CONFIG),
                   "--stop-on-input-close"]
        if mode == "discord":
            command.append("--send-discord")
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        process = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
                                   env={**os.environ, "PYTHONIOENCODING": "utf-8"}, creationflags=flags)
        self.process = process
        self.mode = mode
        self.stopping = False
        self.logs = deque(maxlen=160)
        threading.Thread(target=self.capture, args=(process, self.logs), daemon=True).start()

    def capture(self, process, logs):
        with process.stdout:
            for line in process.stdout:
                line = re.sub(r"https?://\S*/api/webhooks/\S+", "[Discord webhook]", line)
                with self.lock:
                    logs.append(line.rstrip())

    def stop(self):
        if self.process and self.process.poll() is None and not self.stopping:
            self.stopping = True
            self.process.stdin.close()

    def status(self):
        code = self.process.poll() if self.process else None
        running = self.process is not None and code is None
        with self.lock:
            logs = list(self.logs)
        return {"running": running, "stopping": running and self.stopping, "code": code,
                "mode": self.mode, "logs": logs, "revision": self.revision if running else None}


class DashboardHandler(BaseHTTPRequestHandler):
    def send_content(self, code, content_type, data):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, value, code=200):
        self.send_content(code, "application/json; charset=utf-8", json.dumps(value).encode())

    def valid_host(self):
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def do_GET(self):
        if not self.valid_host():
            self.send_error(403)
            return
        try:
            if self.path == "/":
                self.send_content(200, "text/html; charset=utf-8", (ROOT / "dashboard.html").read_bytes())
            elif self.path == "/dashboard.js":
                self.send_content(200, "text/javascript; charset=utf-8", (ROOT / "dashboard.js").read_bytes())
            elif self.path == "/api/watchlist":
                self.send_json(public_config(*read_config()))
            elif self.path == "/api/discord-mentions":
                self.send_json({"userIds": load_discord_user_ids(CONFIG.parent / DISCORD_MENTIONS_FILE)})
            elif self.path == "/api/watcher":
                self.send_json(self.server.edge.status())
            else:
                self.send_error(404)
        except (OSError, ValueError, KeyError) as error:
            self.send_json({"error": str(error)}, 400)

    def do_POST(self):
        host = self.headers.get("Host")
        if (not self.valid_host() or self.headers.get("Origin") != f"http://{host}"
                or self.headers.get_content_type() != "application/json"):
            self.send_error(403)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 1024 * 1024:
                raise ValueError("Invalid request size.")
            data = json.loads(self.rfile.read(length))
            if self.path == "/api/watchlist":
                self.send_json(save_items(data))
                return
            if self.path == "/api/discord-mentions":
                self.send_json({"userIds": save_discord_user_ids(data["userIds"])})
                return
            if self.path == "/api/watcher/start":
                self.server.edge.start(data["mode"])
            elif self.path == "/api/watcher/stop":
                self.server.edge.stop()
            else:
                self.send_error(404)
                return
            self.send_json(self.server.edge.status())
        except (ValueError, OSError, KeyError, TypeError, AttributeError) as error:
            self.send_json({"error": str(error)}, 400)

    def log_message(self, format, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    with HTTPServer(("127.0.0.1", args.port), DashboardHandler) as server:
        server.edge = EdgeProcess()
        url = f"http://127.0.0.1:{server.server_port}"
        print(f"Roxol Deal Watcher is available at {url}", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.edge.stop()
            if server.edge.process:
                server.edge.process.wait()


if __name__ == "__main__":
    main()
