"""Command line for the paired Connector's Browser CLI bridge.

Every JSON response is one object on stdout with ``ok``, ``command`` and
``schema``; successes carry ``data`` and failures carry ``error``. A failed
save keeps its partial receipt under ``data`` as well, because metadata may
already exist in Zotero. A failed move keeps the download receipt so the
caller can locate the broker's copy.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

from zotero_browser.bridge import (
    DEFAULT_FILE_DIR,
    DEFAULT_PORT,
    BridgeClient,
    BridgeError,
    make_server,
    read_token,
    save_batch,
)
from zotero_browser.launch import DEFAULT_LAUNCH_FILE, launch, load_config

COMMAND = "browser"
SCHEMA_VERSION = 1
DEFAULT_TOKEN_FILE = "~/.config/zotero-browser/bridge.token"
ACTIONS = ("serve", "launch", "status", "tabs", "targets", "reload", "open", "inspect", "read", "find", "fetch", "focus",
           "hide", "close", "save", "batch", "result")


def envelope(data=None, *, ok=True, error=None, code=None):
    out = {"ok": ok, "command": COMMAND, "schema": SCHEMA_VERSION}
    if ok:
        out["data"] = data if data is not None else {}
    else:
        out["error"] = {"message": error or "unknown error", "code": code or "error"}
    return out


def _emit(payload):
    print(json.dumps(payload, ensure_ascii=False, default=str))


def _json_mode(args) -> bool:
    return bool(getattr(args, "json_out", False))


def _fail(args, result, message, code):
    """Report a failure while keeping the broker's receipt."""
    if _json_mode(args):
        payload = envelope(ok=False, error=message, code=code)
        payload["data"] = result
        _emit(payload)
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2), file=sys.stderr)
    sys.exit(1)


def _out(args, result):
    if _json_mode(args):
        _emit(envelope(result))
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))


def _move(source, folder):
    """Move a fetched file into the caller's folder without replacing a file there."""
    folder = Path(folder).expanduser()
    if not folder.is_dir():
        raise BridgeError("--out must be an existing folder")
    name = Path(source).name.split("-", 1)[-1]
    target = folder / name
    stem, suffix, n = target.stem, target.suffix, 1
    while True:
        try:
            os.link(source, target)
        except FileExistsError:
            target, n = folder / f"{stem}-{n}{suffix}", n + 1
            continue
        except OSError:
            # Cross-device move or a filesystem without links. Exclusive
            # creation also protects dangling symlinks and concurrent writers.
            try:
                output = open(target, "xb", opener=lambda p, flags: os.open(p, flags, 0o600))
            except FileExistsError:
                target, n = folder / f"{stem}-{n}{suffix}", n + 1
                continue
            try:
                with output, open(source, "rb") as src:
                    shutil.copyfileobj(src, output, 1024 * 1024)
            except BaseException:
                target.unlink(missing_ok=True)
                raise
        break
    Path(source).unlink()
    return str(target)


def run(args):
    token = read_token(args.token_file, create=args.action == "serve")
    if args.action == "serve":
        with make_server(token, args.port, args.file_dir) as server:
            print(f"Browser bridge listening on 127.0.0.1:{server.server_port}; "
                  f"pair the Connector using {args.token_file}", file=sys.stderr)
            server.serve_forever()
        return
    client = BridgeClient(token, args.port)
    if args.action == "launch":
        result = launch(load_config(args.config), client, args.wait, foreground=args.foreground)
        if not result["connected"]:
            _fail(args, result, result["error"], "browser_not_connected")
        _out(args, result)
        return
    if getattr(args, "destination", None) or getattr(args, "ready_timeout", 30) != 30:
        capabilities = client.run({"action": "targets"}, args.timeout)["result"]
        required = {"destination"} if getattr(args, "destination", None) else set()
        if getattr(args, "ready_timeout", 30) != 30:
            required.add("ready_timeout")
        if not capabilities.get("ok"):
            raise BridgeError(capabilities.get("error") or "Connector could not list targets; no save was started")
        if not required.issubset(capabilities.get("capabilities", [])):
            raise BridgeError("Connector does not support the requested save options; update and reload it before saving")
    if args.action == "batch":
        result = save_batch(client, args.urls, args.target, args.interval, args.timeout,
                            args.destination, args.ready_timeout)
        if not result["ok"]:
            if _json_mode(args):
                payload = envelope(ok=False, error="Batch has deferred, failed or unattempted papers",
                                   code="browser_batch_incomplete")
                payload["data"] = result
                _emit(payload)
            else:
                print(json.dumps(result, ensure_ascii=False, indent=2))
            sys.exit(1)
        _out(args, result)
        return
    if args.action == "status":
        result = client.request("/status")
    elif args.action == "result":
        result = client.wait(args.job_id, args.timeout)
    else:
        request = {"action": args.action}
        if args.action == "save":
            request.update(tab_id=args.tab_id, url=args.url, target=args.target,
                           destination=args.destination, require_pdf=not args.allow_no_pdf)
        elif args.action == "open":
            request["url"] = args.url
        elif args.action in ("inspect", "read", "find", "fetch", "focus", "hide", "close"):
            request["tab_id"] = args.tab_id
        if args.action == "fetch":
            request.update({"pdf": True} if args.pdf else {"candidate": args.candidate})
            if args.find is not None:
                if args.pdf:
                    raise BridgeError("--find selects a candidate; it does not apply to --pdf")
                request["text"] = args.find
        if args.action == "find":
            request["text"] = args.text
        if args.action == "close":
            request["window"] = args.window
        if args.action in ("open", "save") and request.get("url"):
            request["background"] = not args.foreground
        elif args.action == "save" and args.foreground:
            raise BridgeError("--foreground applies to a URL; use focus for an open tab")
        if args.action == "save":
            request["close_on_success"] = args.close_on_success
            request["ready_timeout"] = args.ready_timeout
        result = client.run(request, args.timeout)
        if args.action == "fetch" and args.out and result["result"].get("ok") and result["result"].get("file"):
            file = result["result"]["file"]
            try:
                file["path"] = _move(file["path"], args.out)
            except (OSError, RuntimeError) as exc:
                message = (f"Download succeeded but the move to --out failed ({exc}). "
                           f"Check the broker file at {file['path']}")
                if not _json_mode(args):
                    raise BridgeError(message) from exc
                _fail(args, result, message, "browser_output_failed")
    if result.get("result", {}).get("ok") is False:
        _fail(args, result, result["result"].get("error", "Browser save failed"), "browser_save_failed")
    _out(args, result)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="zotero-browser",
        description="Save through the paired browser Zotero Connector")
    parser.add_argument("--json", action="store_true", dest="json_out",
                        help="Print one JSON envelope on stdout")
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ACTIONS:
        bp = sub.add_parser(action)
        bp.add_argument("--json", action="store_true", dest="json_out", default=argparse.SUPPRESS)
        bp.add_argument("--port", type=int, default=DEFAULT_PORT)
        bp.add_argument("--token-file", default=DEFAULT_TOKEN_FILE)
        if action not in ("serve", "status", "launch"):
            bp.add_argument("--timeout", type=float, default=120)
        if action == "status":
            bp.description = "Show connection status, seconds since the last poll and the running job's ID and action."
        if action == "serve":
            bp.add_argument("--file-dir", default=DEFAULT_FILE_DIR, help="Private folder for files that fetch downloads")
        if action == "launch":
            bp.add_argument("--config", default=DEFAULT_LAUNCH_FILE, help="JSON file naming the browser and its profile")
            bp.add_argument("--wait", type=float, default=60, help="Seconds to wait for the Connector to poll the broker (default 60)")
            bp.add_argument("--foreground", action="store_true", help="Leave a newly started browser's windows as they open; by default they are minimized once the Connector connects")
        if action == "batch":
            bp.add_argument("urls", nargs="+", help="Distinct new-publication URLs, after caller duplicate checks")
            bp.add_argument("--target", help="Require this initial selection; without destination, guard every save")
            bp.add_argument("--interval", type=float, default=2.0, help="Seconds between papers (0.5–60; default 2)")
        if action in ("save", "batch"):
            bp.add_argument("--ready-timeout", type=float, default=30, help="Page/translator readiness budget in seconds (0.5–120; default 30), separate from batch interval and job timeout")
            bp.add_argument("--destination", help="Move the new save session to this Connector L/C target, like the popup")
        if action in ("open", "save"):
            bp.add_argument("--foreground", action="store_true", help="Open the URL in the active tab; by default it opens in an inactive tab")
            bp.add_argument("--background", action="store_true", help=argparse.SUPPRESS)
        if action == "save":
            bp.add_argument("--close-on-success", action="store_true", help="Close this request's background URL tab after confirmed save; preserve failures, user-touched tabs and PDFs from Zotero's resolvers")
            selection = bp.add_mutually_exclusive_group(required=True)
            selection.add_argument("--tab-id", type=int, help="Open browser tab from zotero-browser tabs")
            selection.add_argument("--url", help="Open this publication URL in the paired browser and save it")
            bp.add_argument("--target", help="Require this currently selected Connector target (L/C ID)")
            bp.add_argument("--allow-no-pdf", action="store_true", help="Allow a metadata-only save")
        if action == "open":
            bp.add_argument("url", help="HTTP(S) publication URL to open in the paired browser")
        if action in ("inspect", "read", "find", "fetch", "focus", "hide", "close"):
            bp.add_argument("--tab-id", type=int, required=True)
        if action == "fetch":
            bp.description = ("Stream a listed file through the paired browser without opening or attaching it. "
                              "For large files increase --timeout or recover the job with result.")
            which = bp.add_mutually_exclusive_group(required=True)
            which.add_argument("--candidate", type=int, help="Index into read's supplementary list, or with --find into find's links, from 0")
            which.add_argument("--pdf", action="store_true", help="The page's citation_pdf_url")
            bp.add_argument("--find", metavar="TEXT", help="Count --candidate in the links that find TEXT gives on this tab")
            bp.add_argument("--out", help="Existing folder to move the file into; otherwise it stays in the broker's folder")
        if action == "find":
            bp.add_argument("text", help="Phrase to count in the page text (2-100 characters); returns short excerpts and the links that hold it")
        if action == "close":
            bp.add_argument("--window", action="store_true", help="Close the whole window holding the tab")
        if action == "result":
            bp.add_argument("job_id")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        run(args)
    except KeyboardInterrupt:
        if _json_mode(args):
            _emit(envelope(ok=False, error="Interrupted", code="interrupted"))
        else:
            print("\nInterrupted.", file=sys.stderr)
        sys.exit(130)
    except Exception as error:
        # The same shape as a success, so a caller reading stdout sees the failure.
        if _json_mode(args):
            _emit(envelope(ok=False, error=str(error),
                           code=getattr(error, "code", None) or type(error).__name__))
        else:
            print(f"Error: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
