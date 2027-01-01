"""Contract tests for the real HTTP broker and CLI, without a user's library."""
import base64
import hashlib
import json
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from zotero_browser.bridge import BridgeClient, BridgeError, make_server, read_token, sign_request, _safe_name
from zotero_browser.cli import _move
from zotero_browser.launch import launch, load_config, start, windows_script


class BrowserBridgeTests(unittest.TestCase):
    def setUp(self):
        self.files = tempfile.TemporaryDirectory()
        self.server = make_server("t" * 40, 0, self.files.name)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.client = BridgeClient("t" * 40, self.server.server_port)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.files.cleanup()

    def test_authentication_and_website_origin(self):
        for headers, status in [({}, 401),
                ({"Authorization": "Bearer " + "t" * 40, "Origin": "https://evil.example"}, 403)]:
            with self.assertRaises(HTTPError) as error:
                urlopen(Request(self.client.base + "/status", headers=headers))
            self.assertEqual(error.exception.code, status)

    def test_group_save_roundtrip_preserves_receipt(self):
        self.client.request("/poll", {"client": "extension-one"})
        job = self.client.request("/jobs", {"action": "save", "tab_id": 8, "target": "L4"})
        claimed = self.client.request("/poll", {"client": "extension-one"})["job"]
        self.assertEqual(claimed["request"]["target"], "L4")
        self.assertEqual(set(claimed), {"id", "state", "request"})
        result = {"ok": True, "sessionID": "session-one", "target": "L4", "items": []}
        self.client.request("/jobs/" + job["id"], {"client": "extension-one", "result": result})
        self.assertEqual(self.client.wait(job["id"], 1)["result"], result)
        # Lost acknowledgement is safe to resend, but never replays the save.
        self.client.request("/jobs/" + job["id"], {"client": "extension-one", "result": result})
        self.assertIsNone(self.client.request("/poll", {"client": "extension-one"})["job"])

    def test_timeout_does_not_requeue_running_save(self):
        broker = self.server.broker
        broker.poll("one")
        job = broker.submit({"action": "save", "tab_id": 3})
        broker.poll("one")
        with self.assertRaisesRegex(BridgeError, job["id"]):
            self.client.wait(job["id"], 0)
        self.assertEqual(broker.get(job["id"])["state"], "running")
        self.assertIsNone(broker.poll("one"))

    def test_a_later_poll_closes_a_claim_that_never_reached_the_connector(self):
        broker = self.server.broker
        lost = broker.submit({"action": "save", "tab_id": 3})
        self.assertEqual(broker.poll("one", 100)["id"], lost["id"])
        # The same second, or a late copy of an older poll, leaves the claim alone.
        self.assertIsNone(broker.poll("one", 100))
        self.assertIsNone(broker.poll("one", 99))
        self.assertEqual(broker.get(lost["id"])["state"], "running")
        nxt = broker.submit({"action": "tabs"})
        # The Connector polls again only once it holds no job, so this claim was lost.
        self.assertEqual(broker.poll("one", 111)["id"], nxt["id"])
        closed = broker.get(lost["id"])
        self.assertEqual(closed["state"], "done")
        self.assertEqual(closed["result"]["state"], "not_started")
        self.assertFalse(closed["result"]["ok"])
        self.assertNotIn("claimed_at", closed)
        # A result for the closed job is refused rather than taken as its outcome.
        with self.assertRaisesRegex(BridgeError, "Conflicting result"):
            broker.finish(lost["id"], "one", {"ok": True})
        # A job whose result arrived is never closed by a later poll.
        broker.finish(nxt["id"], "one", {"ok": True, "tabs": []})
        self.assertIsNone(broker.poll("one", 200))
        self.assertEqual(broker.get(nxt["id"])["result"], {"ok": True, "tabs": []})

    def test_polls_over_http_carry_their_signed_time(self):
        from unittest.mock import patch

        job = self.client.request("/jobs", {"action": "tabs"})
        with patch("zotero_browser.bridge.time.time", return_value=1_000_000.0):
            self.assertEqual(self.client.request("/poll", {"client": "extension-one"})["job"]["id"], job["id"])
        with patch("zotero_browser.bridge.time.time", return_value=1_000_000.5):
            self.assertIsNone(self.client.request("/poll", {"client": "extension-one"})["job"])
        self.assertEqual(self.client.request("/jobs/" + job["id"])["state"], "running")
        with patch("zotero_browser.bridge.time.time", return_value=1_000_001.0):
            self.client.request("/poll", {"client": "extension-one"})
        self.assertEqual(self.client.request("/jobs/" + job["id"])["result"]["state"], "not_started")

    def test_second_extension_cannot_claim_jobs(self):
        broker = self.server.broker
        broker.poll("one")
        with self.assertRaises(BridgeError):
            broker.poll("two")

    def test_connector_counts_as_connected_only_while_it_polls(self):
        broker = self.server.broker
        self.assertFalse(self.client.request("/status")["connected"])
        self.client.request("/poll", {"client": "extension-one"})
        self.assertTrue(self.client.request("/status")["connected"])
        # A Connector that is busy with a save, or gone, stops polling.
        broker.last_seen -= 14
        self.assertTrue(self.client.request("/status")["connected"])
        broker.last_seen -= 2
        self.assertFalse(self.client.request("/status")["connected"])
        with self.assertRaisesRegex(BridgeError, "No paired Connector is polling"):
            self.client.run({"action": "tabs"}, 1)
        self.assertEqual(self.client.request("/status")["jobs"], 0)
        self.client.request("/poll", {"client": "extension-one"})
        self.assertTrue(self.client.request("/status")["connected"])

    def test_status_identifies_only_the_running_job_without_its_arguments(self):
        broker = self.server.broker
        status = self.client.request("/status")
        self.assertIsNone(status["lastPollAgeSeconds"])
        self.assertIsNone(status["runningJob"])
        broker.poll("one")
        job = broker.submit({"action": "find", "tab_id": 3, "text": "private phrase"})
        self.assertIsNone(broker.status()["runningJob"])
        broker.poll("one")
        broker.last_seen -= 16
        status = self.client.request("/status")
        self.assertFalse(status["connected"])
        self.assertGreaterEqual(status["lastPollAgeSeconds"], 16)
        self.assertEqual(status["runningJob"], {"id": job["id"], "action": "find"})
        self.assertNotIn("private phrase", json.dumps(status))
        broker.finish(job["id"], "one", {"ok": False})
        self.assertIsNone(broker.status()["runningJob"])

    def test_failed_pdf_result_is_preserved(self):
        broker = self.server.broker
        broker.poll("one")
        job = broker.submit({"action": "save", "tab_id": 3})
        broker.poll("one")
        result = {"ok": False, "sessionID": "known", "error": "PDF failed", "items": [{"title": "Saved metadata"}]}
        broker.finish(job["id"], "one", result)
        self.assertEqual(self.client.wait(job["id"], 1)["result"], result)

    def test_token_file_creation_and_reuse(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "bridge.token")
            token = read_token(path, create=True)
            self.assertGreaterEqual(len(token), 32)
            self.assertEqual(read_token(path, create=True), token)

    def test_urls_must_be_http_and_unambiguous(self):
        for request in [{"action":"save","url":"file:///tmp/paper.pdf"},
                        {"action":"save","url":"https://user:secret@example.com"},
                        {"action":"save","url":"https://example.com","tab_id":3},
                        {"action":"inspect","url":"https://example.com"}]:
            with self.assertRaises(BridgeError):
                self.server.broker.submit(request)
        job=self.server.broker.submit({"action":"save","url":"https://doi.org/10.1/example"})
        self.assertEqual(job["state"],"queued")

    def test_invalid_actions_and_tab_ids(self):
        for request in [{"action": "eval"}, {"action": "save", "url": "https://example.org", "destination": "group123"}, {"action": "save", "tab_id": True},
                        {"action": "save", "tab_id": -1},
                        {"action": "save", "tab_id": 1, "target": "6181240"}]:
            with self.assertRaises(BridgeError):
                self.server.broker.submit(request)

    def test_background_lifecycle_contract(self):
        broker = self.server.broker
        for request in [
            {"action": "save", "url": "https://example.org", "background": "yes"},
            {"action": "save", "tab_id": 1, "close_on_success": True},
            {"action": "save", "url": "https://example.org", "background": False, "close_on_success": True},
            {"action": "save", "tab_id": 1, "background": False},
            {"action": "focus", "url": "https://example.org"},
            {"action": "open", "url": "https://example.org", "close_on_success": True},
        ]:
            with self.assertRaises(BridgeError):
                broker.submit(request)
        request = {"action": "save", "url": "https://example.org", "background": True, "close_on_success": True}
        job = broker.submit(request)
        self.assertEqual(broker.poll("test")["request"], request)
        broker.finish(job["id"], "test", {"ok": True, "tab": {"closed": True}})
        self.assertTrue(broker.get(job["id"])["result"]["tab"]["closed"])
        self.assertEqual(broker.submit({"action": "focus", "tab_id": 1})["request"]["tab_id"], 1)
        # A URL opens in the background by default, so cleanup needs no flag.
        for request in [{"action": "save", "url": "https://example.org", "close_on_success": True},
                        {"action": "open", "url": "https://example.org", "background": False}]:
            self.assertEqual(broker.submit(request)["request"], request)

    def test_job_limit_drops_finished_jobs_and_keeps_unfinished_ones(self):
        from unittest.mock import patch
        broker = self.server.broker
        with patch("zotero_browser.bridge.JOB_LIMIT", 3):
            ids = []
            for _ in range(3):
                job = broker.submit({"action": "tabs"})
                self.assertEqual(broker.poll("test")["id"], job["id"])
                broker.finish(job["id"], "test", {"ok": True})
                ids.append(job["id"])
            # A result that a caller has read goes before an older unread one.
            self.assertNotIn("read", broker.get(ids[1]))
            fourth = broker.submit({"action": "tabs"})
            with self.assertRaises(BridgeError):
                broker.get(ids[1])
            fifth = broker.submit({"action": "tabs"})
            with self.assertRaises(BridgeError):
                broker.get(ids[0])
            self.assertEqual(broker.get(ids[2])["state"], "done")
            # Unfinished jobs are never dropped: with the table full of them, a new job is refused.
            broker.submit({"action": "tabs"})
            self.assertEqual(broker.status()["jobs"], 3)
            for job in (fourth, fifth):
                self.assertIn(broker.get(job["id"])["state"], ("queued", "running"))
            with self.assertRaises(BridgeError):
                broker.submit({"action": "tabs"})

    def test_read_and_hide_require_an_existing_tab(self):
        broker = self.server.broker
        for action in ("read", "hide"):
            for request in [{"action": action}, {"action": action, "url": "https://example.org"},
                            {"action": action, "tab_id": 1, "background": True}]:
                with self.assertRaises(BridgeError):
                    broker.submit(request)
            self.assertEqual(broker.submit({"action": action, "tab_id": 4})["request"], {"action": action, "tab_id": 4})

    def test_minimize_takes_no_tab(self):
        broker = self.server.broker
        for request in [{"action": "minimize", "tab_id": 4}, {"action": "minimize", "url": "https://example.org"}]:
            with self.assertRaises(BridgeError):
                broker.submit(request)
        self.assertEqual(broker.submit({"action": "minimize"})["request"], {"action": "minimize"})

    def test_find_and_close_options(self):
        broker = self.server.broker
        for request in [{"action": "find", "tab_id": 1}, {"action": "find", "tab_id": 1, "text": " a "},
                        {"action": "find", "tab_id": 1, "text": "x" * 101}, {"action": "find", "url": "https://example.org", "text": "abc"},
                        {"action": "read", "tab_id": 1, "text": "abc"}, {"action": "close", "tab_id": 1, "window": "yes"},
                        {"action": "focus", "tab_id": 1, "window": True}, {"action": "close", "url": "https://example.org"}]:
            with self.assertRaises(BridgeError, msg=request):
                broker.submit(request)
        self.assertEqual(broker.submit({"action": "find", "tab_id": 2, "text": "Movie S1"})["request"]["text"], "Movie S1")
        # fetch can count its candidate in find's links for a phrase, never with --pdf.
        request = {"action": "fetch", "tab_id": 2, "candidate": 1, "text": "Figure S"}
        self.assertEqual(broker.submit(request)["request"], request)
        for request in [{"action": "fetch", "tab_id": 2, "pdf": True, "text": "Figure S"},
                        {"action": "fetch", "tab_id": 2, "candidate": 0, "text": "x"},
                        {"action": "read", "tab_id": 2, "text": "Figure S"}]:
            with self.assertRaises(BridgeError):
                broker.submit(request)
        self.assertIs(broker.submit({"action": "close", "tab_id": 2, "window": True})["request"]["window"], True)

    def claim_fetch(self):
        job = self.client.request("/jobs", {"action": "fetch", "tab_id": 3, "candidate": 0})
        poll = self.client.request("/poll", {"client": "extension-one", "fetch_stream": True})
        self.assertEqual(poll["job"]["id"], job["id"])
        return job["id"]

    def put_chunk(self, job_id, data, offset=0, client="extension-one", length=None, signed=None):
        path = f"/files/{job_id}/{offset}"
        _, headers = sign_request("t" * 40, "PUT", path, data if signed is None else signed)
        request = Request(self.client.base + path, data=data, method="PUT", headers={
            **headers, "X-Bridge-Client": client, "Content-Length": str(len(data) if length is None else length)})
        with urlopen(request) as response:
            return json.load(response)

    def raw(self, path, headers, data=None, method=None):
        try:
            with urlopen(Request(self.client.base + path, data=data, headers=headers, method=method)) as response:
                return response.status
        except HTTPError as error:
            return error.code

    def test_signatures_are_checked_and_never_reused(self):
        token = "t" * 40
        nonce, good = sign_request(token, "GET", "/status", b"")
        self.assertEqual(self.raw("/status", good), 200)
        self.assertEqual(self.raw("/status", good), 401)  # replayed nonce
        self.assertEqual(self.raw("/status", {"Authorization": "Bearer " + token}), 401)
        _, wrong = sign_request("w" * 40, "GET", "/status", b"")
        self.assertEqual(self.raw("/status", wrong), 401)
        _, stale = sign_request(token, "GET", "/status", b"")
        stale["X-Bridge-Time"] = str(int(stale["X-Bridge-Time"]) - 600)
        self.assertEqual(self.raw("/status", stale), 401)
        _, other_path = sign_request(token, "GET", "/jobs/x", b"")
        self.assertEqual(self.raw("/status", other_path), 401)
        body = json.dumps({"action": "tabs"}).encode()
        _, tampered = sign_request(token, "POST", "/jobs", json.dumps({"action": "targets"}).encode())
        self.assertEqual(self.raw("/jobs", {**tampered, "Content-Type": "application/json"}, body, "POST"), 400)
        _, odd = sign_request(token, "GET", "/status", b"")
        odd["Authorization"] = "Bridge \u00e9" + odd["Authorization"][8:]
        self.assertEqual(self.raw("/status", {k: v.encode("utf-8").decode("latin-1") for k, v in odd.items()}), 401)

    def test_client_rejects_a_broker_without_the_token(self):
        impostor = make_server("i" * 40, 0, self.files.name)
        thread = threading.Thread(target=impostor.serve_forever, daemon=True)
        thread.start()
        try:
            with self.assertRaises(BridgeError) as error:
                BridgeClient("t" * 40, impostor.server_port).request("/status")
            self.assertIn("not from the paired broker", str(error.exception))
        finally:
            impostor.shutdown()
            impostor.server_close()

    def test_fetch_requests_name_one_listed_file(self):
        broker = self.server.broker
        for request in [{"action": "fetch", "tab_id": 1}, {"action": "fetch", "tab_id": 1, "candidate": 0, "pdf": True},
                        {"action": "fetch", "tab_id": 1, "candidate": 50}, {"action": "fetch", "tab_id": 1, "candidate": "0"},
                        {"action": "fetch", "url": "https://example.org/a.pdf", "pdf": True},
                        {"action": "read", "tab_id": 1, "candidate": 0}]:
            with self.assertRaises(BridgeError, msg=request):
                broker.submit(request)
        self.assertEqual(broker.submit({"action": "fetch", "tab_id": 1, "pdf": True})["request"]["pdf"], True)
        self.assertEqual(broker.submit({"action": "reload"})["request"], {"action": "reload"})

    def test_fetched_file_is_stored_privately_and_reported_by_the_broker(self):
        job = self.claim_fetch()
        for options in [{"client": "someone-else"}, {"length": 1024 * 1024 + 1}, {"signed": b"y"}, {"offset": 2}]:
            with self.assertRaises(HTTPError):
                self.put_chunk(job, b"x", **options)
        self.assertEqual(list(Path(self.files.name).iterdir()), [])
        first = self.put_chunk(job, b"%PDF-1.4")
        partial, = Path(self.files.name).iterdir()
        self.assertEqual(partial.suffix, ".part")
        self.assertEqual(partial.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("upload", self.client.request("/jobs/" + job))
        with self.assertRaises(HTTPError):
            self.put_chunk(job, b"x")
        ack = self.put_chunk(job, b" fixture", first["size"])
        self.assertEqual(ack["sha256"], hashlib.sha256(b"%PDF-1.4 fixture").hexdigest())
        receipt = {"client": "extension-one", "result": {"ok": True, **ack, "name": "../../evil name.pdf",
                   "contentType": "application/pdf", "file": {"path": "/etc/passwd"}}}
        result = self.client.request("/jobs/" + job, receipt)
        self.assertEqual(self.client.request("/jobs/" + job, receipt), result)
        self.assertEqual(self.client.wait(job, 1), result)
        stored = result["result"]["file"]
        path = Path(stored["path"])
        self.assertEqual(list(Path(self.files.name).iterdir()), [path])
        self.assertTrue(path.name.endswith("evil_name.pdf"))
        self.assertEqual(path.read_bytes(), b"%PDF-1.4 fixture")
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(stored["sha256"], ack["sha256"])
        with self.assertRaises(HTTPError):
            self.put_chunk(job, b"x", ack["size"])

    def test_fetch_requires_a_current_connector_and_broker(self):
        self.client.request("/poll", {"client": "extension-one"})
        with self.assertRaisesRegex(BridgeError, "updated broker"):
            self.client.run({"action": "fetch", "tab_id": 1, "candidate": 0})
        job = self.client.request("/jobs", {"action": "fetch", "tab_id": 1, "candidate": 0})
        self.assertIsNone(self.client.request("/poll", {"client": "extension-one"})["job"])
        self.assertIn("reload", self.client.wait(job["id"], 1)["result"]["error"])

    def test_fetch_rejects_missing_or_inconsistent_receipts_and_cleans_up(self):
        for override in [None, {"ok": False}, {"size": 1}, {"sha256": "a" * 64}]:
            job = self.claim_fetch()
            result = {"ok": True}
            if override is not None:
                result.update(self.put_chunk(job, b"start"))
                result.update(name="data.raw", contentType="application/octet-stream")
                result.update(override)
            response = self.client.request("/jobs/" + job, {"client": "extension-one", "result": result})
            self.assertFalse(response["result"]["ok"])
            self.assertEqual(list(Path(self.files.name).iterdir()), [])

    def test_stalled_transfer_and_full_disk(self):
        from unittest.mock import patch
        for failure in ("idle", "space", "write", "poll"):
            job = self.claim_fetch()
            ack = self.put_chunk(job, b"start")
            broker = self.server.broker
            if failure == "idle":
                broker.jobs[job]["upload"].updated -= 200
                broker.expire_uploads()
            elif failure == "poll":
                broker.poll("extension-one", broker.jobs[job]["claimed_at"] + 1)
            else:
                with patch("zotero_browser.bridge.shutil.disk_usage") as usage:
                    usage.return_value.free = 0 if failure == "space" else 2**32
                    with patch("zotero_browser.bridge.Upload.append", side_effect=OSError("disk full")):
                        with self.assertRaises(HTTPError):
                            self.put_chunk(job, b"next", ack["size"])
            self.assertFalse(self.client.wait(job, 1)["result"]["ok"])
            self.assertEqual(list(Path(self.files.name).iterdir()), [])

    def test_cleanup_error_preserves_completed_download_and_repeated_receipt(self):
        from unittest.mock import patch

        job = self.claim_fetch()
        ack = self.put_chunk(job, b"video")
        receipt = {"client": "extension-one", "result": {
            "ok": True, **ack, "name": "movie.mp4", "contentType": "video/mp4"}}
        unlink = Path.unlink
        attempts = []

        def busy_once(path, **kwargs):
            attempts.append(path)
            if len(attempts) == 1:
                raise PermissionError("file in use")
            unlink(path, **kwargs)

        with patch.object(Path, "unlink", busy_once):
            result = self.client.request("/jobs/" + job, receipt)
            self.assertEqual(self.client.request("/jobs/" + job, receipt), result)
            self.assertNotIn("upload", result)
            self.server.service_actions()
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0], attempts[1])
        self.assertEqual(self.client.wait(job, 1), result)
        stored = Path(result["result"]["file"]["path"])
        self.assertEqual(stored.read_bytes(), b"video")
        self.assertEqual(list(Path(self.files.name).iterdir()), [stored])

    def test_cleanup_error_during_expiry_does_not_stop_service(self):
        from unittest.mock import patch

        job = self.claim_fetch()
        self.put_chunk(job, b"partial")
        broker = self.server.broker
        with broker.lock:
            broker.jobs[job]["upload"].updated -= 200
            with patch.object(Path, "unlink", side_effect=PermissionError("file in use")):
                self.server.service_actions()
            self.server.service_actions()
        self.assertIn("interrupted", self.client.wait(job, 1)["result"]["error"])
        self.assertEqual(list(Path(self.files.name).iterdir()), [])
        self.claim_fetch()

    def test_cleanup_error_on_shutdown_warns_once_after_retry(self):
        from unittest.mock import patch

        job = self.claim_fetch()
        self.put_chunk(job, b"partial")
        partial, = Path(self.files.name).iterdir()
        self.server.shutdown()
        with patch.object(Path, "unlink", side_effect=PermissionError("busy")) as unlink:
            with self.assertLogs(level="WARNING") as logs:
                self.server.server_close()
        self.assertEqual(unlink.call_count, 2)
        self.assertEqual(len(logs.output), 1)
        self.assertIn(partial.name, logs.output[0])
        self.assertFalse(self.server.broker.get(job)["result"]["ok"])

    def test_folder_without_hard_links_receives_the_download_without_replacing_one(self):
        from unittest.mock import patch

        folder = Path(self.files.name)
        for taken in (False, True):
            job = self.claim_fetch()
            ack = self.put_chunk(job, b"table")
            existing = folder / f"{job[:8]}-table.csv"
            if taken:
                existing.write_bytes(b"earlier")
            receipt = {"client": "extension-one", "result": {
                "ok": True, **ack, "name": "table.csv", "contentType": "text/csv"}}
            # FAT and some network mounts refuse every hard link this way.
            with patch("zotero_browser.bridge.os.link", side_effect=PermissionError("no hard links")):
                result = self.client.request("/jobs/" + job, receipt)["result"]
            self.assertEqual(result["ok"], not taken)
            self.assertEqual(existing.read_bytes(), b"earlier" if taken else b"table")
            self.assertEqual(list(folder.iterdir()), [existing])
            existing.unlink()

    def test_portable_download_names(self):
        self.assertEqual(_safe_name("COM1.csv"), "_COM1.csv")
        self.assertEqual(_safe_name("nul.txt."), "_nul.txt")
        self.assertEqual(_safe_name("..."), "download.bin")
        self.assertEqual(_safe_name("data:run"), "data_run")
        self.assertEqual(_safe_name("a"*200 + ".mp4"), "a"*116 + ".mp4")

    def test_cross_device_copy_removes_incomplete_output(self):
        from unittest.mock import patch
        folder = Path(self.files.name)
        source = folder / "abcd1234-movie.mp4"
        source.write_bytes(b"video")
        with patch("os.link", side_effect=OSError("cross device")):
            with patch("shutil.copyfileobj", side_effect=OSError("disk full")):
                with self.assertRaises(OSError):
                    _move(source, folder)
            self.assertEqual(list(folder.iterdir()), [source])
            target = Path(_move(source, folder))
            self.assertEqual(target.read_bytes(), b"video")
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_fetch_timeout_preserves_job_and_shutdown_removes_partial(self):
        job = self.claim_fetch()
        self.put_chunk(job, b"start")
        with self.assertRaisesRegex(BridgeError, "result " + job):
            self.client.wait(job, 0)
        self.assertEqual(self.client.request("/jobs/" + job)["state"], "running")
        self.server.shutdown()
        self.server.server_close()
        self.assertEqual(list(Path(self.files.name).iterdir()), [])

    def test_out_folder_receives_the_file_without_replacing_one(self):
        with tempfile.TemporaryDirectory() as folder:
            first, second = Path(folder) / "abcd1234-s1.pdf", Path(folder) / "efgh5678-s1.pdf"
            first.write_bytes(b"1")
            second.write_bytes(b"2")
            out = Path(folder) / "out"
            out.mkdir()
            self.assertEqual(Path(_move(str(first), str(out))).name, "s1.pdf")
            self.assertEqual(Path(_move(str(second), str(out))).name, "s1-1.pdf")
            with self.assertRaises(BridgeError):
                _move(str(out / "s1.pdf"), str(Path(folder) / "missing"))


class BrowserBatchTests(unittest.TestCase):
    def test_batch_defers_attention_without_focus_and_paces_saves(self):
        from unittest.mock import Mock, patch

        from zotero_browser.bridge import save_batch
        client = Mock()
        client.request.side_effect = lambda path, data=None: {"connected": True} if path == "/status" else {"id": data["url"]}
        results = [{"ok": False, "state": "needs_user_action", "tab": {"id": 1}},
                   {"ok": True, "tab": {"id": 2, "closed": True}},
                   {"ok": False, "desktopSaved": True, "items": [], "tab": {"id": 3}}]
        client.wait.side_effect = [{"result": r} for r in results]
        with patch("zotero_browser.bridge.time.sleep") as sleep:
            report = save_batch(client, ["https://example.org/a", "https://example.org/b", "https://example.org/c"], "L4")
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual([len(report[k]) for k in ["completed", "deferred", "failed", "unattempted"]], [1, 1, 1, 0])
        self.assertFalse(report["stopped"])
        for call in client.request.call_args_list:
            if call.args[0] == "/jobs":
                self.assertTrue(call.args[1]["background"])
                self.assertTrue(call.args[1]["close_on_success"])
                self.assertTrue(call.args[1]["defer_user_action"])
                self.assertEqual(call.args[1]["action"], "save")

    def test_batch_lists_pdfs_from_resolvers_apart_from_completed(self):
        from unittest.mock import Mock, patch

        from zotero_browser.bridge import save_batch
        client = Mock()
        client.request.side_effect = lambda path, data=None: {"connected": True} if path == "/status" else {"id": data["url"]}

        def saved(**attachment):
            return {"ok": True, "items": [{"attachments": [{"mimeType": "application/pdf", "stored": True, **attachment}]}]}
        # The last receipt has no field, as an older Connector sends it.
        results = [saved(fromResolver=True, title="Accepted Version"), saved(fromResolver=False), saved()]
        client.wait.side_effect = [{"result": r} for r in results]
        urls = [f"https://example.org/{name}" for name in "abc"]
        with patch("zotero_browser.bridge.time.sleep"):
            report = save_batch(client, urls, "L4")
        self.assertEqual([entry["url"] for entry in report["from_resolver"]], urls[:1])
        self.assertEqual([entry["url"] for entry in report["completed"]], urls[1:])
        self.assertTrue(report["ok"])
        self.assertFalse(report["stopped"])

    def test_batch_defers_empty_translation_and_continues(self):
        from unittest.mock import Mock, patch

        from zotero_browser.bridge import save_batch
        client = Mock()
        client.request.side_effect = lambda path, data=None: {"connected": True} if path == "/status" else {"id": data["url"]}
        results = [{"ok": False, "state": "no_items", "desktopSaved": False, "tab": {"id": 1, "closed": False}},
                   {"ok": True, "tab": {"id": 2, "closed": True}}]
        client.wait.side_effect = [{"result": r} for r in results]
        with patch("zotero_browser.bridge.time.sleep"):
            report = save_batch(client, ["https://example.org/a", "https://example.org/b"], "L4")
        self.assertEqual([len(report[k]) for k in ["completed", "deferred", "failed", "unattempted"]], [1, 1, 0, 0])
        self.assertFalse(report["stopped"])

    def test_batch_defers_a_job_the_connector_never_started(self):
        from unittest.mock import Mock, patch

        from zotero_browser.bridge import NOT_STARTED, save_batch
        client = Mock()
        client.request.side_effect = lambda path, data=None: {"connected": True} if path == "/status" else {"id": data["url"]}
        client.wait.side_effect = [{"result": dict(NOT_STARTED)}, {"result": {"ok": True, "tab": {"id": 2, "closed": True}}}]
        with patch("zotero_browser.bridge.time.sleep"):
            report = save_batch(client, ["https://example.org/a", "https://example.org/b"], "L4")
        self.assertEqual([len(report[k]) for k in ["completed", "deferred", "failed", "unattempted"]], [1, 1, 0, 0])
        self.assertFalse(report["stopped"])

    def test_batch_stops_after_a_refused_translator_request(self):
        from unittest.mock import Mock, patch

        from zotero_browser.bridge import save_batch
        client = Mock()
        client.request.side_effect = lambda path, data=None: {"connected": True} if path == "/status" else {"id": data["url"]}
        refused = {"ok": False, "state": "translator_failed", "httpStatus": 429, "desktopSaved": False,
                   "tab": {"id": 1, "closed": False}}
        client.wait.side_effect = [{"result": refused}]
        with patch("zotero_browser.bridge.time.sleep"):
            report = save_batch(client, ["https://example.org/a", "https://example.org/b"], "L4")
        self.assertTrue(report["stopped"])
        self.assertEqual(report["failed"][0]["result"]["httpStatus"], 429)
        self.assertEqual(report["unattempted"], ["https://example.org/b"])

    def test_batch_timeout_retains_job_and_stops_without_resubmission(self):
        from unittest.mock import Mock

        from zotero_browser.bridge import save_batch
        client = Mock()
        client.request.side_effect = [{"connected": True}, {"id": "pending"}]
        client.wait.side_effect = BridgeError("pending outcome unknown")
        report = save_batch(client, ["https://example.org/a", "https://example.org/b"], "L4")
        self.assertTrue(report["stopped"])
        self.assertEqual(report["failed"][0]["job_id"], "pending")
        self.assertEqual(report["unattempted"], ["https://example.org/b"])
        self.assertEqual(client.request.call_count, 2)

    def test_batch_validates_whole_plan_before_writing(self):
        from unittest.mock import Mock

        from zotero_browser.bridge import save_batch
        for urls, interval in [(["https://example.org/a", "file:///bad"], 2),
                               (["https://example.org/a"] * 2, 2),
                               (["https://example.org/a"], float("nan")),
                               (["https://example.org/a"], 0)]:
            client = Mock()
            with self.assertRaises(BridgeError):
                save_batch(client, urls, "L4", interval)
            client.request.assert_not_called()


class BrowserOptionTests(unittest.TestCase):
    def test_output_failure_preserves_download_receipt(self):
        from contextlib import redirect_stderr, redirect_stdout
        from io import StringIO
        from unittest.mock import patch

        from zotero_browser.cli import main
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "12345678-movie.mp4"
            source.write_bytes(b"movie")
            receipt = {"id": "download-job", "state": "done", "result": {"ok": True, "file": {
                "path": str(source), "sha256": hashlib.sha256(b"movie").hexdigest()}}}
            args = ["fetch", "--tab-id", "3", "--candidate", "0", "--out", folder]
            with patch("zotero_browser.cli.read_token", return_value="test"), patch("zotero_browser.cli.BridgeClient") as client:
                client.return_value.run.return_value = receipt
                with patch("os.link", side_effect=OSError("cross device")), patch(
                        "shutil.copyfileobj", side_effect=OSError("disk full")):
                    with redirect_stdout(StringIO()) as output, self.assertRaises(SystemExit) as error:
                        main(["--json", *args])
                    self.assertEqual(error.exception.code, 1)
                    payload = json.loads(output.getvalue())
                    self.assertFalse(payload["ok"])
                    self.assertEqual(payload["data"], receipt)
                    self.assertEqual(payload["error"]["code"], "browser_output_failed")
                    self.assertIn("disk full", payload["error"]["message"])
                    with redirect_stderr(StringIO()) as stderr, self.assertRaises(SystemExit):
                        main(args)
                    self.assertIn(str(source), stderr.getvalue())
                    self.assertIn("disk full", stderr.getvalue())
            self.assertEqual(list(Path(folder).iterdir()), [source])
            self.assertEqual(source.read_bytes(), b"movie")

    def test_destination_batch_drops_initial_guard_after_first_paper(self):
        from unittest.mock import Mock, patch

        from zotero_browser.bridge import save_batch
        client = Mock()
        client.request.side_effect = lambda path, data=None: {"connected": True} if path == "/status" else {"id": "job"}
        client.wait.return_value = {"result": {"ok": True, "destinationApplied": True}}
        with patch("zotero_browser.bridge.time.sleep"):
            result = save_batch(client, ["https://example.org/a", "https://example.org/b"], "L4", destination="L5")
        requests = [c.args[1] for c in client.request.call_args_list if c.args[0] == "/jobs"]
        assert result["ok"]
        self.assertEqual([r["target"] for r in requests], ["L4", None])
        assert all(r["destination"] == "L5" for r in requests)

    def test_unconfirmed_destination_receipt_is_not_success(self):
        client = BridgeClient("test")
        client.request = lambda *_: {"state": "done", "request": {"destination": "L5"},
            "result": {"ok": True, "target": "L4", "sessionID": "partial"}}
        result = client.wait("job", 1)["result"]
        assert result["ok"] is False
        assert result["destinationApplied"] is False
        self.assertEqual(result["sessionID"], "partial")

    def test_cli_refuses_old_connector_before_destination_save(self):
        from unittest.mock import patch

        from zotero_browser.cli import build_parser, run
        args = build_parser().parse_args(["save", "--url", "https://example.org/paper", "--destination", "L5"])
        with patch("zotero_browser.cli.read_token", return_value="test"), patch("zotero_browser.cli.BridgeClient") as client:
            client.return_value.run.return_value = {"result": {"ok": True, "targets": []}}
            with self.assertRaisesRegex(BridgeError, "update and reload"):
                run(args)
            client.return_value.run.assert_called_once_with({"action": "targets"}, args.timeout)
            client.return_value.run.return_value = {"result": {"ok": False, "error": "Open Zotero desktop before using browser CLI saving"}}
            with self.assertRaisesRegex(BridgeError, "Open Zotero desktop"):
                run(args)

    def test_readiness_timeout_validation_and_batch_forwarding(self):
        from unittest.mock import Mock

        from zotero_browser.bridge import Broker, save_batch
        for value in [False, "30", 0, 121, float("inf"), float("nan")]:
            with self.assertRaisesRegex(BridgeError, "ready_timeout"):
                Broker().submit({"action":"save", "tab_id":1, "ready_timeout":value})
        client=Mock()
        client.request.side_effect=lambda path, data=None: {"connected":True} if path=="/status" else {"id":"job"}
        client.wait.return_value={"result":{"ok":True}}
        save_batch(client,["https://example.org/paper"],target="L4",ready_timeout=45)
        request=next(c.args[1] for c in client.request.call_args_list if c.args[0]=="/jobs")
        self.assertEqual(request["ready_timeout"], 45)


if __name__ == "__main__":
    unittest.main()


class BrowserLaunchTests(unittest.TestCase):
    def write(self, folder, data):
        path = Path(folder) / "launch.json"
        path.write_text(json.dumps(data))
        return str(path)

    def test_settings_are_validated(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(BridgeError):
                load_config(str(Path(folder) / "missing.json"))
            for data in [{"browser": "edge"}, {"browser": "edge", "user_data_dir": "d", "args": "--x"},
                         {"browser": "edge", "user_data_dir": "d", "args": ["--remote-debugging-port=9222"]},
                         {"browser": "edge", "user_data_dir": "d", "args": ["--profile-directory=Other"]},
                         {"browser": "edge", "user_data_dir": "d", "windows": "yes"}]:
                with self.assertRaises(BridgeError, msg=data):
                    load_config(self.write(folder, data))
            config = load_config(self.write(folder, {"browser": "C:\\Edge\\msedge.exe", "user_data_dir": "%LOCALAPPDATA%\\agent"}))
            self.assertTrue(config["windows"])
            self.assertFalse(load_config(self.write(folder, {"browser": "/usr/bin/chromium", "user_data_dir": "~/p"}))["windows"])

    def test_debugging_and_profile_switches_are_refused_in_any_form(self):
        with tempfile.TemporaryDirectory() as folder:
            for arg in ["-remote-debugging-port=9222", "/remote-debugging-pipe", "--Remote-Debugging-Address=0",
                        "-user-data-dir=x", "/PROFILE-DIRECTORY=y"]:
                with self.assertRaises(BridgeError, msg=arg):
                    load_config(self.write(folder, {"browser": "edge", "user_data_dir": "d", "args": [arg]}))

    def test_windows_script_quotes_each_argument(self):
        script = windows_script({"browser": "C:\\Program Files\\Edge\\msedge.exe", "user_data_dir": "%LOCALAPPDATA%\\it's [x]\u2019s",
                                 "profile_directory": "Profile 1", "args": ["--no-first-run", "--lang=en US"], "windows": True})
        self.assertIn("'%LOCALAPPDATA%\\it''s [x]\u2019\u2019s'", script)
        self.assertIn("""-ArgumentList @(('--user-data-dir="' + $d + '"'), ('--profile-directory="' + $p + '"'), '--no-first-run', '"--lang=en US"')""", script)
        self.assertIn("IndexOf($d, [StringComparison]::OrdinalIgnoreCase)", script)
        self.assertNotIn("-like", script)
        self.assertIn("Test-Path -LiteralPath $b -PathType Leaf", script)

    def test_windows_start_reports_a_running_profile(self):
        calls = []
        def run(command, **_):
            calls.append(command)
            return subprocess.CompletedProcess(command, 0, stdout="running\r\n", stderr="")
        config = {"browser": "C:\\msedge.exe", "user_data_dir": "D", "profile_directory": None, "args": [], "windows": True}
        self.assertFalse(start(config, run=run))
        self.assertEqual(calls[0][:4], ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"])
        self.assertIn("Start-Process", base64.b64decode(calls[0][4]).decode("utf-16-le"))
        for stdout, code in [("", 1), ("missing\r\n", 0)]:
            outcome = lambda command, **_: subprocess.CompletedProcess(command, code, stdout=stdout, stderr="")
            with self.assertRaises(BridgeError):
                start(config, run=outcome)

    def fake_browser(self, folder):
        path = Path(folder) / "chromium"
        path.write_text("#!/bin/sh\n")
        path.chmod(0o755)
        return str(path)

    def test_native_start_skips_a_running_profile(self):
        with tempfile.TemporaryDirectory() as proc, tempfile.TemporaryDirectory() as bin_dir:
            started = []
            browser = self.fake_browser(bin_dir)
            config = {"browser": browser, "user_data_dir": "~/agent-profile", "profile_directory": "Default",
                      "args": ["--no-first-run"], "windows": False}
            self.assertTrue(start(config, popen=lambda command, **_: started.append(command), proc=Path(proc)))
            home_profile = str(Path("~/agent-profile").expanduser())
            self.assertEqual(started[0], [browser, f"--user-data-dir={home_profile}", "--profile-directory=Default", "--no-first-run"])
            (Path(proc) / "42").mkdir()
            (Path(proc) / "42" / "cmdline").write_bytes(f"{browser}\0--user-data-dir={home_profile}\0".encode())
            self.assertFalse(start(config, popen=lambda *a, **k: self.fail("started twice"), proc=Path(proc)))
            # Chromium on Linux rewrites its command line into one string joined by spaces.
            joined = Path(proc) / "42" / "cmdline"
            for title, running in [(f"{browser} --password-store=basic --user-data-dir={home_profile} --no-first-run\0", True),
                                   (f"{browser} --user-data-dir={home_profile}\0", True),
                                   (f"{browser} --user-data-dir={home_profile} 2 --no-first-run\0", False),
                                   (f"{browser} --user-data-dir={home_profile}-old --no-first-run\0", False),
                                   (f"{browser} --flag=x--user-data-dir={home_profile} --no-first-run\0", False)]:
                joined.write_bytes(title.encode())
                opened = []
                self.assertEqual(start(config, popen=lambda command, **_: opened.append(command), proc=Path(proc)), not running, title)
                self.assertEqual(len(opened), 0 if running else 1)
            for missing in [str(Path(bin_dir) / "nothing"), "no-such-browser-on-path"]:
                with self.assertRaises(BridgeError):
                    start({**config, "browser": missing}, popen=lambda *a, **k: self.fail("started"), proc=Path("/nonexistent"))

    def test_launch_waits_for_the_connector(self):
        server = make_server("t" * 40, 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        with tempfile.TemporaryDirectory() as bin_dir:
            config = {"browser": self.fake_browser(bin_dir), "user_data_dir": "d", "profile_directory": None, "args": [], "windows": False}
            try:
                client = BridgeClient("t" * 40, server.server_port)
                result = launch(config, client, 0, popen=lambda *a, **k: None, proc=Path("/nonexistent"))
                self.assertEqual((result["started"], result["connected"]), (True, False))
                client.request("/poll", {"client": "extension-one"})
                result = launch(config, client, 0, foreground=True, popen=lambda *a, **k: None, proc=Path("/nonexistent"))
                self.assertEqual(result, {"started": True, "connected": True})
            finally:
                server.shutdown()
                server.server_close()
            down = launch(config, BridgeClient("t" * 40, server.server_port), 0, popen=lambda *a, **k: None, proc=Path("/nonexistent"))
            self.assertIsNone(down["connected"])

    def test_launch_minimizes_only_a_profile_it_started(self):
        class Client:
            def __init__(self, outcome):
                self.outcome, self.jobs = outcome, []

            def request(self, path, data=None):
                return {"connected": True}

            def run(self, request, timeout=120):
                self.jobs.append(request)
                if isinstance(self.outcome, BridgeError):
                    raise self.outcome
                return {"state": "done", "result": self.outcome}

        with tempfile.TemporaryDirectory() as bin_dir:
            config = {"browser": self.fake_browser(bin_dir), "user_data_dir": "d", "profile_directory": None, "args": [], "windows": False}
            started = {"popen": lambda *a, **k: None, "proc": Path("/nonexistent")}
            client = Client({"ok": True, "windows": 1})
            self.assertEqual(launch(config, client, 0, **started), {"started": True, "connected": True, "minimized": True})
            self.assertEqual(client.jobs, [{"action": "minimize"}])
            client = Client({"ok": True, "windows": 1})
            self.assertEqual(launch(config, client, 0, foreground=True, **started), {"started": True, "connected": True})
            self.assertEqual(client.jobs, [])
            with tempfile.TemporaryDirectory() as proc:
                running = Path(proc) / "1"
                running.mkdir()
                (running / "cmdline").write_bytes(f"{config['browser']}\0--user-data-dir=d\0".encode())
                client = Client({"ok": True, "windows": 1})
                self.assertEqual(launch(config, client, 0, popen=lambda *a, **k: self.fail("started"), proc=Path(proc)),
                                 {"started": False, "connected": True})
                self.assertEqual(client.jobs, [])
            for outcome, error in [({"ok": False, "error": "Connector could not minimize 1 of 2 windows"}, "Connector could not minimize 1 of 2 windows"),
                                   (BridgeError("Browser job x is queued"), "Browser job x is queued")]:
                result = launch(config, Client(outcome), 0, **started)
                self.assertEqual((result["connected"], result["minimized"], result["minimizeError"]), (True, False, error))
