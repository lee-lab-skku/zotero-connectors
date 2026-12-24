"""Authenticated loopback broker for the browser Connector's save-button path.

The broker never fetches publisher pages. A paired extension claims each job
once and executes it in the user's browser. Disconnected jobs are not replayed:
a lost acknowledgement must not create another Zotero item.

Every request carries an HMAC of its method, path, time, nonce and body under
the pairing token, and every authenticated response carries an HMAC proof.
The token itself never crosses the socket, so a process that takes over the
port while the broker is down learns nothing and cannot pose as the broker.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

PROTOCOL = 2
CLOCK_SKEW = 120
DEFAULT_PORT = 23120
MAX_BODY = 1024 * 1024
MAX_CHUNK = 1024 * 1024
UPLOAD_IDLE = 180
FETCH_CAPABILITY = "fetch_stream"
JOB_LIMIT = 1000
DEFAULT_FILE_DIR = "~/.cache/zotero-browser/files"
# Fields the broker keeps for itself and does not show in a job.
PRIVATE_FIELDS = ("read", "claimed_at", "upload", "receipt")
NOT_STARTED = {"ok": False, "state": "not_started",
               "error": "The Connector asked for more work without taking up this job, so it never started it; submit it again"}


class BridgeError(RuntimeError):
    code = "browser_bridge_error"


def read_token(path: str, *, create: bool = False) -> str:
    file = Path(path).expanduser()
    if create:
        file.parent.mkdir(parents=True, exist_ok=True)
        try:
            with open(file, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as out:
                out.write(secrets.token_urlsafe(32) + "\n")
        except FileExistsError:
            pass
    token = file.read_text().strip()
    if len(token) < 32 or not token.isascii() or any(c.isspace() for c in token):
        raise BridgeError("Bridge token must contain at least 32 ASCII characters without whitespace")
    return token


def _digest(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def _mac(token: str, *parts) -> str:
    return hmac.new(token.encode(), "\n".join(str(p) for p in parts).encode(), hashlib.sha256).hexdigest()


def sign_request(token: str, method: str, path: str, body: bytes) -> tuple[str, dict]:
    """Return the nonce and the headers that authenticate one request."""
    stamp, nonce, digest = str(int(time.time())), secrets.token_hex(16), _digest(body)
    return nonce, {"Authorization": "Bridge " + _mac(token, "zotero-browser-request", method, path, stamp, nonce, digest),
                   "X-Bridge-Time": stamp, "X-Bridge-Nonce": nonce, "X-Bridge-Body-SHA256": digest}


def response_proof(token: str, nonce: str, status: int, body: bytes) -> str:
    return _mac(token, "zotero-browser-response", nonce, status, _digest(body))


def _safe_name(name):
    # Names must also work without the job prefix after --out on Windows.
    name = re.sub(r"[^\w.()+-]", "_", name, flags=re.ASCII).strip(".")
    if len(name) > 120:
        suffix = Path(name).suffix[:24]
        name = (name[:120 - len(suffix)] + suffix).rstrip(".")
    if name.startswith("-"):
        name = "_" + name
    if re.fullmatch(r"(?i:con|prn|aux|nul|com\d|lpt\d)", name.split(".")[0]):
        name = "_" + name
    return name or "download.bin"


class Upload:
    """One ordered transfer. Only finish() can give it a public file name."""

    def __init__(self, folder):
        self.stream = tempfile.NamedTemporaryFile(dir=folder, suffix=".part", delete=False, buffering=0)
        self.path = Path(self.stream.name)
        self.size = 0
        self.digest = hashlib.sha256()
        self.updated = time.monotonic()

    def append(self, body):
        if self.stream.write(body) != len(body):
            raise BridgeError("Incomplete download write")
        self.digest.update(body)
        self.size += len(body)
        self.updated = time.monotonic()
        return {"size": self.size, "sha256": self.digest.hexdigest()}

    def finish(self, job_id, result):
        digest = self.digest.hexdigest()
        if (type(result.get("size")) is not int or result["size"] != self.size
                or result.get("sha256") != digest or not isinstance(result.get("name"), str)
                or not isinstance(result.get("contentType"), str)):
            raise BridgeError("Final download receipt does not match the verified upload")
        name = _safe_name(result["name"])
        target = self.path.with_name(f"{job_id[:8]}-{name}")
        self.stream.close()
        if self.path.stat().st_size != self.size:
            raise BridgeError("Stored download length changed")
        # Link only a complete file and never replace an existing download.
        try:
            os.link(self.path, target)
        except FileExistsError:
            raise
        except OSError:
            # FAT and some network mounts have no hard links. A rename would
            # replace a file, so check first: only the broker writes in this
            # folder, and it finishes one upload at a time under its lock.
            if os.path.lexists(target):
                raise
            os.rename(self.path, target)
        return {"path": str(target), "name": name, "size": self.size, "sha256": digest,
                "contentType": result["contentType"]}


class Broker:
    def __init__(self, file_dir=DEFAULT_FILE_DIR):
        self.file_dir = Path(file_dir).expanduser()
        self.lock = threading.RLock()
        self.id = str(uuid.uuid4())
        self.jobs: dict[str, dict] = {}
        self.cleanup_pending: list[Path] = []
        self.client = None
        self.fetch_stream = False
        self.last_seen = 0.0
        self.nonces: set[str] = set()
        self.expiry = deque()

    def fresh_nonce(self, nonce):
        """Accept each request nonce once within the clock window."""
        with self.lock:
            # Chunk traffic can exceed 10,000 requests in one clock window.
            now = time.monotonic()
            while self.expiry and self.expiry[0][0] <= now:
                self.nonces.remove(self.expiry.popleft()[1])
            if nonce in self.nonces:
                return False
            self.nonces.add(nonce)
            self.expiry.append((now + 2 * CLOCK_SKEW, nonce))
            return True

    def submit(self, data):
        action = data.get("action")
        if action not in ("tabs", "targets", "reload", "minimize", "open", "inspect", "read", "find", "fetch", "focus", "hide", "close", "save"):
            raise BridgeError("Unknown browser action")
        if action == "minimize" and ("url" in data or "tab_id" in data):
            raise BridgeError("minimize takes no URL or tab_id; it minimizes every window of the profile")
        if action in ("open", "inspect", "read", "find", "fetch", "focus", "hide", "close", "save"):
            url, tab = data.get("url"), data.get("tab_id")
            if (url is None) == (tab is None):
                raise BridgeError("Provide exactly one URL or tab_id")
            if url is not None:
                if not isinstance(url, str):
                    raise BridgeError("URL must be an HTTP(S) string")
                parsed = urlsplit(url)
                if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
                    raise BridgeError("URL must be HTTP(S), without embedded credentials")
            elif type(tab) is not int or tab < 0:
                raise BridgeError("tab_id must be a non-negative integer from browser tabs")
            if action in ("inspect", "read", "find", "fetch", "focus", "hide", "close") and url is not None:
                raise BridgeError(f"{action} requires an existing tab_id")
            if action == "open" and tab is not None:
                raise BridgeError("open requires a URL")
        if action == "find" or (action == "fetch" and "text" in data):
            text = data.get("text")
            if not isinstance(text, str) or not 2 <= len(text.strip()) <= 100:
                raise BridgeError("find text must be 2 to 100 characters")
            if action == "fetch" and data.get("candidate") is None:
                raise BridgeError("fetch with find text needs a candidate from find's links")
        elif "text" in data:
            raise BridgeError("text is only for find and fetch")
        if action == "fetch":
            candidate, pdf = data.get("candidate"), data.get("pdf", False)
            if type(pdf) is not bool or (candidate is None) != pdf:
                raise BridgeError("fetch needs exactly one of candidate or pdf")
            if candidate is not None and (type(candidate) is not int or not 0 <= candidate < 50):
                raise BridgeError("candidate must be an index into read's supplementary list or find's links")
        elif "candidate" in data or "pdf" in data:
            raise BridgeError("candidate and pdf are only for fetch")
        if "window" in data and (action != "close" or type(data["window"]) is not bool):
            raise BridgeError("window must be boolean and is only for close")
        if "ready_timeout" in data:
            value = data["ready_timeout"]
            if type(value) not in (int, float) or not math.isfinite(value) or not 0.5 <= value <= 120:
                raise BridgeError("ready_timeout must be between 0.5 and 120 seconds")
        for option in ("background", "close_on_success", "defer_user_action"):
            if option in data and type(data[option]) is not bool:
                raise BridgeError(f"{option} must be boolean")
        if "background" in data and (action not in ("open", "save") or not data.get("url")):
            raise BridgeError("background requires an open/save URL")
        # A URL opens in the background unless the request says otherwise.
        if data.get("close_on_success") and (action != "save" or not data.get("url") or data.get("background") is False):
            raise BridgeError("close_on_success requires a background save URL")
        if action == "save":
            for field in ("target", "destination"):
                target = data.get(field)
                if target is not None and (not isinstance(target, str) or re.fullmatch(r"[LC][1-9][0-9]*", target) is None):
                    raise BridgeError(f"{field} must be a Connector target ID from browser targets")
        with self.lock:
            # Bound memory without evicting an unresolved job. Make room by dropping
            # the oldest finished job, first among those whose result a caller has
            # read, so a long batch does not stop and a result nobody has read yet
            # goes last. Only unfinished jobs filling the table refuse a new one.
            if len(self.jobs) >= JOB_LIMIT:
                done = [j for j in self.jobs.values() if j["state"] == "done"]
                oldest = next((j for j in done if j.get("read")), done[0] if done else None)
                if oldest is None:
                    raise BridgeError("Broker job limit reached; inspect results before restarting it")
                del self.jobs[oldest["id"]]
            job_id = str(uuid.uuid4())
            self.jobs[job_id] = {"id": job_id, "state": "queued", "request": data}
            return self._view(self.jobs[job_id])

    def poll(self, client, stamp=None, fetch_stream=False):
        """Hand the Connector the next job, one at a time.

        stamp is the signed time of the poll request, in the Connector's whole
        seconds. The Connector polls only while it holds no job whose result it
        has not delivered, so a poll stamped later than the poll that claimed a
        running job shows that the claim never reached it, for example because
        the reply was lost. That job never started and is closed as such, rather
        than holding every later job until the broker restarts. A late copy of
        an older poll carries an older stamp and changes nothing.
        """
        if not isinstance(client, str) or not 1 <= len(client) <= 128:
            raise BridgeError("Invalid Connector client ID")
        with self.lock:
            if self.client and self.client != client:
                raise BridgeError("Another Connector is paired with this broker; use a separate port/token")
            self.client, self.last_seen = client, time.monotonic()
            self.fetch_stream = fetch_stream
            if stamp is not None:
                for job in self.jobs.values():
                    if job["state"] == "running" and job.get("claimed_at") is not None and stamp > job["claimed_at"]:
                        if "upload" in job:
                            self._abort(job, "Connector stopped during the download")
                        else:
                            job.update(state="done", result=dict(NOT_STARTED))
            # Serialize browser actions, including while a save awaits human input.
            if any(j["state"] == "running" for j in self.jobs.values()):
                return None
            for job in self.jobs.values():
                if job["state"] == "queued":
                    if job["request"]["action"] == "fetch" and not self.fetch_stream:
                        self._abort(job, "Update and reload the Connector for streaming downloads")
                        continue
                    job.update(state="running", claimed_at=stamp)
                    return self._view(job)
            return None

    @staticmethod
    def _view(job):
        return {key: value for key, value in job.items() if key not in PRIVATE_FIELDS}

    def finish(self, job_id, client, result):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or client != self.client or job["state"] not in ("running", "done"):
                raise BridgeError("Unknown or unclaimed job")
            if not isinstance(result, dict) or type(result.get("ok")) is not bool:
                raise BridgeError("Malformed Connector result")
            if job["state"] == "done":
                if result != job.get("receipt", job["result"]):
                    raise BridgeError("Conflicting result for completed job")
                return self._view(job)
            if job["request"]["action"] == "fetch":
                # Preserve the original signed receipt for a lost acknowledgement.
                job["receipt"] = result
                result = {k: v for k, v in result.items() if k not in ("file", "name", "sha256")}
                upload = job.get("upload")
                try:
                    if result["ok"]:
                        if not upload:
                            raise BridgeError("Connector reported a download but delivered no file")
                        result["file"] = upload.finish(job_id, job["receipt"])
                except BridgeError as exc:
                    result = {"ok": False, "error": str(exc)}
                except OSError:
                    result = {"ok": False, "error": "Broker could not finalize the download"}
            job.update(state="done", result=result)
            if upload := job.pop("upload", None):
                self._discard(upload)
            return self._view(job)

    def _discard(self, upload):
        # A temporary file may be busy even after the final link exists.
        # Its removal must not change a receipt or stop the server's idle loop.
        try:
            upload.stream.close()
        except OSError:
            logging.warning("Could not close temporary download %s", upload.path.name)
        try:
            upload.path.unlink(missing_ok=True)
        except OSError:
            self.cleanup_pending.append(upload.path)

    def _abort(self, job, message):
        job.update(state="done", result={"ok": False, "error": message})
        if upload := job.pop("upload", None):
            self._discard(upload)

    def _retry_cleanup(self):
        for path in self.cleanup_pending:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                logging.warning("Could not remove temporary download %s", path.name)
        self.cleanup_pending.clear()

    def expire_uploads(self, *, closing=False):
        with self.lock:
            self._retry_cleanup()
            for job in self.jobs.values():
                upload = job.get("upload")
                if upload and (closing or time.monotonic() - upload.updated > UPLOAD_IDLE):
                    self._abort(job, "Download interrupted before completion")
            if closing:
                self._retry_cleanup()

    def store_chunk(self, job_id, client, offset, body):
        # The HTTP handler reads and authenticates a bounded chunk before
        # taking this lock, so a stalled socket cannot block status or results.
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or client != self.client or job["state"] != "running" or job["request"]["action"] != "fetch":
                raise BridgeError("Unknown or unclaimed fetch job")
            upload = job.get("upload")
            if offset != (upload.size if upload else 0):
                raise BridgeError("Unexpected download offset")
            try:
                if not upload:
                    self.file_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                if shutil.disk_usage(self.file_dir).free < len(body) + (16 << 20):
                    raise BridgeError("Insufficient space for download")
                if not upload:
                    upload = job["upload"] = Upload(self.file_dir)
                return upload.append(body)
            except (OSError, BridgeError) as exc:
                message = str(exc) if isinstance(exc, BridgeError) else "Broker could not write download"
                self._abort(job, message)
                raise BridgeError(message) from exc

    def get(self, job_id):
        with self.lock:
            if job_id not in self.jobs:
                raise BridgeError("Unknown job; the broker keeps the latest results only, and only while it runs")
            job = self.jobs[job_id]
            view = self._view(job)
            # Once a caller has read a finished result, it may make room first.
            if job["state"] == "done":
                job["read"] = True
            return view

    def status(self):
        with self.lock:
            age = time.monotonic() - self.last_seen if self.client else None
            running = next((job for job in self.jobs.values() if job["state"] == "running"), None)
            return {"protocol": PROTOCOL, "brokerID": self.id, "connected": age is not None and age < 15,
                    "lastPollAgeSeconds": int(age) if age is not None else None,
                    "runningJob": {"id": running["id"], "action": running["request"]["action"]} if running else None,
                    "jobs": len(self.jobs), "capabilities": [FETCH_CAPABILITY] if self.fetch_stream else []}


def make_server(token: str, port: int = DEFAULT_PORT, file_dir: str = DEFAULT_FILE_DIR):
    broker = Broker(file_dir)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass  # Do not retain authentication headers or browser URLs.

        def send_json(self, status, data, nonce=None):
            payload = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            if nonce:
                self.send_header("X-Bridge-Proof", response_proof(token, nonce, status, payload))
            self.end_headers()
            self.wfile.write(payload)

        def authenticated(self):
            """Return the request nonce when its signature is valid and new.

            The request's signed time is kept as self.stamp for the job loop.
            """
            try:
                stamp = int(self.headers.get("X-Bridge-Time", ""))
            except ValueError:
                return None
            nonce = self.headers.get("X-Bridge-Nonce", "")
            digest = self.headers.get("X-Bridge-Body-SHA256", "")
            auth = self.headers.get("Authorization", "")
            if (abs(time.time() - stamp) > CLOCK_SKEW or not re.fullmatch(r"[0-9a-f]{32}", nonce)
                    or not re.fullmatch(r"[0-9a-f]{64}", digest) or not auth.startswith("Bridge ")):
                return None
            expected = _mac(token, "zotero-browser-request", self.command, self.path, stamp, nonce, digest)
            if not hmac.compare_digest(auth[7:].encode(), expected.encode()) or not broker.fresh_nonce(nonce):
                return None
            self.stamp = stamp
            return nonce

        def dispatch(self):
            # No website CORS access. Extension fetches use the explicitly granted
            # localhost host permission and the pairing token's signatures.
            origin = self.headers.get("Origin", "")
            if origin and not origin.startswith(("chrome-extension://", "moz-extension://")):
                return self.send_json(403, {"error": "Website origins are not allowed"})
            nonce = self.authenticated()
            if not nonce:
                return self.send_json(401, {"error": "Invalid or repeated bridge signature; pair with the token file"})
            signed_digest = self.headers["X-Bridge-Body-SHA256"]
            try:
                if self.command == "PUT":
                    match = re.fullmatch(r"/files/([a-f0-9-]+)/([0-9]+)", self.path)
                    size = int(self.headers.get("Content-Length", "0"))
                    if not match or not 0 < size <= MAX_CHUNK:
                        raise BridgeError("Expected a bounded file chunk and byte offset")
                    self.connection.settimeout(30)
                    body = self.rfile.read(size)
                    if len(body) != size or not hmac.compare_digest(_digest(body), signed_digest):
                        raise BridgeError("File chunk ended early or does not match its signed digest")
                    result = broker.store_chunk(match[1], self.headers.get("X-Bridge-Client"), int(match[2]), body)
                    return self.send_json(200, result, nonce)
                data, body = {}, b""
                if self.command == "POST":
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= MAX_BODY:
                        raise BridgeError("Invalid request size")
                    body = self.rfile.read(size)
                if not hmac.compare_digest(_digest(body), signed_digest):
                    raise BridgeError("Request body does not match its signature")
                if body:
                    data = json.loads(body)
                    if not isinstance(data, dict):
                        raise BridgeError("Expected JSON object")
                if self.command == "GET" and self.path == "/status":
                    result = broker.status()
                elif self.command == "POST" and self.path == "/jobs":
                    result = broker.submit(data)
                elif self.command == "POST" and self.path == "/poll":
                    result = {"protocol": PROTOCOL, "brokerID": broker.id, "job": broker.poll(
                        data.get("client"), self.stamp, data.get("fetch_stream") is True)}
                elif self.command == "GET" and self.path.startswith("/jobs/"):
                    result = broker.get(self.path[6:])
                elif self.command == "POST" and self.path.startswith("/jobs/"):
                    result = broker.finish(self.path[6:], data.get("client"), data.get("result"))
                else:
                    return self.send_json(404, {"error": "Unknown bridge endpoint"}, nonce)
                self.send_json(200, result, nonce)
            except OSError:
                self.send_json(500, {"error": "Download interrupted"}, nonce)
            except (BridgeError, ValueError, TypeError) as exc:
                self.send_json(400, {"error": str(exc)}, nonce)

        do_GET = dispatch
        do_POST = dispatch
        do_PUT = dispatch

    class Server(ThreadingHTTPServer):
        def service_actions(self):
            broker.expire_uploads()

        def server_close(self):
            super().server_close()
            broker.expire_uploads(closing=True)

    server = Server(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    server.broker = broker
    return server


class BridgeClient:
    def __init__(self, token, port=DEFAULT_PORT):
        self.token = token
        self.base = f"http://127.0.0.1:{port}"
        self.opener = build_opener(ProxyHandler({}))

    def request(self, path, data=None):
        payload = json.dumps(data).encode() if data is not None else b""
        method = "POST" if data is not None else "GET"
        nonce, headers = sign_request(self.token, method, path, payload)
        req = Request(self.base + path, data=payload if data is not None else None, method=method,
                      headers={**headers, "Content-Type": "application/json"})
        try:
            with self.opener.open(req, timeout=10) as response:
                status, body, proof = response.status, response.read(), response.headers.get("X-Bridge-Proof", "")
        except HTTPError as exc:
            status, body, proof = exc.code, exc.read(), exc.headers.get("X-Bridge-Proof", "")
        except Exception as exc:
            raise BridgeError(f"Bridge request failed: {exc}") from exc
        # Only the paired broker can prove it saw this nonce under the token.
        if not hmac.compare_digest(proof.encode(), response_proof(self.token, nonce, status, body).encode()):
            raise BridgeError("Bridge response is not from the paired broker; check the port and token file")
        result = json.loads(body)
        if status != 200:
            raise BridgeError(f"Bridge request failed: {result.get('error', status)}")
        return result

    def run(self, request, timeout=120):
        status = self.request("/status")
        if not status["connected"]:
            raise BridgeError("No paired Connector is polling. Enable Browser CLI in Connector preferences.")
        if request["action"] == "fetch" and FETCH_CAPABILITY not in status.get("capabilities", []):
            raise BridgeError("Streaming downloads require an updated broker and reloaded Connector")
        job = self.request("/jobs", request)
        return self.wait(job["id"], timeout)

    def wait(self, job_id, timeout):
        deadline = time.monotonic() + timeout
        while True:
            job = self.request("/jobs/" + job_id)
            if job["state"] == "done":
                destination = job.get("request", {}).get("destination")
                result = job["result"]
                if destination and result.get("ok") and (
                    result.get("destinationApplied") is not True or result.get("target") != destination
                ):
                    job["result"] = {**result, "ok": False, "destinationApplied": False,
                        "error": "Destination was not confirmed; inspect saved items, then update the Connector and zotero-browser together before retrying"}
                return job
            if time.monotonic() >= deadline:
                if job["request"]["action"] == "fetch":
                    raise BridgeError(f"Download {job_id} is {job['state']}; use zotero-browser result {job_id}")
                raise BridgeError(f"Browser job {job_id} is {job['state']}; its save outcome is not yet known. "
                                  f"Use zotero-browser result {job_id}; do not submit another save.")
            time.sleep(0.25)


def _from_resolver(result):
    """Whether Zotero's resolvers, not the browser, supplied a stored file.

    Connectors that predate the field omit it, so its absence is not evidence
    that the browser supplied the PDF.
    """
    return any(attachment.get("stored") and attachment.get("fromResolver")
               for item in result.get("items") or [] for attachment in item.get("attachments") or [])


def save_batch(client, urls, target=None, interval=2.0, timeout=120, destination=None, ready_timeout=30):
    """Save prechecked new publications, deferring completed attention results.

    Never advance past an unresolved write. The caller owns library duplicate
    checks and the later user-interaction phase; this function never focuses tabs.
    """
    if not target and not destination:
        raise BridgeError("Batch requires a target guard or destination")
    if not math.isfinite(interval) or interval < 0.5 or interval > 60:
        raise BridgeError("Batch interval must be between 0.5 and 60 seconds")
    if not math.isfinite(timeout) or timeout <= 0:
        raise BridgeError("Batch timeout must be positive and finite")
    if not urls or len(urls) != len(set(urls)):
        raise BridgeError("Provide a nonempty list of distinct publication URLs")
    # Validate the complete plan before the first side effect.
    requests = []
    validator = Broker()
    for index, url in enumerate(urls):
        request = {"action": "save", "url": url, "target": target if index == 0 or not destination else None, "destination": destination,
                   "background": True, "close_on_success": True,
                   "require_pdf": True, "defer_user_action": True, "ready_timeout": ready_timeout}
        validator.submit(request)
        requests.append(request)
    report = {"ok": True, "completed": [], "from_resolver": [], "deferred": [], "failed": [],
              "unattempted": [], "stopped": False}
    for index, request in enumerate(requests):
        parsed = urlsplit(request["url"])
        entry = {"url": parsed._replace(query="", fragment="").geturl()}
        try:
            if index:
                time.sleep(interval)
            if not client.request("/status")["connected"]:
                raise BridgeError("Connector is not polling; batch stopped")
            job = client.request("/jobs", request)
            entry["job_id"] = job["id"]
            job = client.wait(job["id"], timeout)
            result = job["result"]
            entry["result"] = result
            if result["ok"]:
                report["from_resolver" if _from_resolver(result) else "completed"].append(entry)
            elif result.get("state") in ("needs_user_action", "loading", "no_items", "not_started"):
                report["deferred"].append(entry)
            else:
                report["failed"].append(entry)
                # A confirmed partial desktop receipt is terminal for this pass.
                # Unknown outcomes and shared setup/destination blockers stop it.
                if result.get("destinationApplied") is False or not result.get("desktopSaved") or "target changed" in result.get("error", "").lower():
                    report["stopped"] = True
        except BridgeError as error:
            entry["error"] = str(error)
            report["failed"].append(entry)
            report["stopped"] = True
        if report["stopped"]:
            report["unattempted"] = [urlsplit(r["url"])._replace(query="", fragment="").geturl()
                                     for r in requests[index + 1:]]
            break
    report["ok"] = not (report["deferred"] or report["failed"] or report["unattempted"])
    return report
