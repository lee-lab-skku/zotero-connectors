"""Start the browser profile that holds the paired Connector.

Where that profile lives differs per user and machine, so it comes from a JSON
file beside the bridge token rather than from this package. A profile that is
already running is left alone: starting Chromium again with the same data
directory would only open another window in it.
"""
from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import time
from pathlib import Path

from zotero_browser.bridge import BridgeError

DEFAULT_LAUNCH_FILE = "~/.config/zotero-browser/launch.json"
WINDOWS_PATH = re.compile(r"^[A-Za-z]:\\")


def load_config(path: str) -> dict:
    file = Path(path).expanduser()
    try:
        data = json.loads(file.read_text())
    except FileNotFoundError:
        raise BridgeError(f"No launch settings in {path}; see the Browser CLI docs for its fields") from None
    except ValueError as error:
        raise BridgeError(f"Launch settings are not valid JSON: {error}") from None
    if not isinstance(data, dict):
        raise BridgeError("Launch settings must be a JSON object")
    for field in ("browser", "user_data_dir"):
        if not isinstance(data.get(field), str) or not data[field].strip():
            raise BridgeError(f"Launch settings need {field} as a non-empty string")
    if "profile_directory" in data and not isinstance(data["profile_directory"], str):
        raise BridgeError("profile_directory must be a string")
    args = data.get("args", [])
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise BridgeError("args must be a list of strings")
    for arg in args:
        # The profile is chosen by its own fields, and a debugging port would
        # let any local process drive the logged-in browser.
        if arg.split("=", 1)[0] in ("--user-data-dir", "--profile-directory") or arg.startswith("--remote-debugging"):
            raise BridgeError(f"args must not contain {arg.split('=', 1)[0]}")
    windows = data.get("windows", bool(WINDOWS_PATH.match(data["browser"])))
    if type(windows) is not bool:
        raise BridgeError("windows must be true or false")
    return {"browser": data["browser"], "user_data_dir": data["user_data_dir"],
            "profile_directory": data.get("profile_directory"), "args": args, "windows": windows}


def browser_args(config: dict) -> list[str]:
    args = [f"--user-data-dir={config['user_data_dir']}"]
    if config["profile_directory"]:
        args.append(f"--profile-directory={config['profile_directory']}")
    return args + config["args"]


def _ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def windows_script(config: dict) -> str:
    """PowerShell that starts a Windows browser unless its profile is running.

    Start-Process joins -ArgumentList with spaces, so each argument carries its
    own double quotes; otherwise "Profile 1" reaches the browser as two words.
    """
    expand = "[Environment]::ExpandEnvironmentVariables"
    args = ['--user-data-dir=`"$d`"']
    if config["profile_directory"]:
        args.append('--profile-directory=`"$p`"')
    for arg in config["args"]:
        escaped = arg.replace("`", "``").replace('"', '`"').replace("$", "`$")
        args.append('`"' + escaped + '`"' if " " in arg else escaped)
    arg_list = ", ".join('"' + a + '"' for a in args)
    return "\n".join([
        f"$b = {expand}({_ps_quote(config['browser'])})",
        f"$d = {expand}({_ps_quote(config['user_data_dir'])})",
        f"$p = {_ps_quote(config['profile_directory'] or '')}",
        "$name = Split-Path -Leaf $b",
        "$running = @(Get-CimInstance Win32_Process -Filter \"Name='$name'\" |"
        " Where-Object { $_.CommandLine -like \"*$d*\" }).Count",
        "if ($running -gt 0) { 'running' } else {",
        f"  Start-Process -FilePath $b -ArgumentList @({arg_list})",
        "  'started'",
        "}",
    ])


def _native_running(config: dict, proc: Path) -> bool:
    wanted = f"--user-data-dir={os.path.expanduser(config['user_data_dir'])}".encode()
    for cmdline in proc.glob("[0-9]*/cmdline"):
        try:
            if wanted in cmdline.read_bytes().split(b"\0"):
                return True
        except OSError:
            continue
    return False


def start(config: dict, *, run=subprocess.run, popen=subprocess.Popen, proc=Path("/proc")) -> bool:
    """Start the profile; return False when it was already running."""
    if config["windows"]:
        script = base64.b64encode(windows_script(config).encode("utf-16-le")).decode()
        try:
            out = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", script],
                      capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise BridgeError(f"Could not run PowerShell to start the browser: {error}") from None
        state = out.stdout.strip().splitlines()[-1:] if out.returncode == 0 else []
        if state not in (["running"], ["started"]):
            raise BridgeError("PowerShell did not start the browser; check the launch settings")
        return state == ["started"]
    if _native_running(config, proc):
        return False
    try:
        popen([os.path.expanduser(config["browser"]), *[os.path.expanduser(a) for a in browser_args(config)]],
              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
              start_new_session=True)
    except OSError as error:
        raise BridgeError(f"Could not start the browser: {error}") from None
    return True


def launch(config: dict, client, wait: float, **start_options) -> dict:
    """Start the profile if needed and wait until its Connector polls the broker."""
    started = start(config, **start_options)
    deadline = time.monotonic() + wait
    while True:
        try:
            connected = bool(client.request("/status")["connected"])
        except BridgeError:
            # The browser can still be useful; the caller sees the broker is down.
            return {"started": started, "connected": None,
                    "error": "Bridge broker is not reachable; start zotero-browser serve"}
        if connected or time.monotonic() >= deadline:
            break
        time.sleep(1)
    result = {"started": started, "connected": connected}
    if not connected:
        result["error"] = ("Connector did not poll the broker in time; check that Browser CLI is enabled"
                           " and paired in this profile")
    return result
