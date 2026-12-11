# Setting up the Browser CLI

This document is the procedure for preparing the browser and the `zotero-browser` command for agents.
It covers the first setup and pairing, installing, updating and reverting a development build, and launching the agents' browser profile.

## First setup

A first setup builds and loads the extension, installs the command and pairs the two:

1. Build the extension with `./build.sh -d` after the steps in the [build instructions](../../README.md#building).
1. Start Zotero desktop and select the library or collection to save into.
1. Load `build/manifestv3` as an unpacked extension in Chrome or Edge, or `build/firefox/manifest.json` in Firefox, in the browser profile that agents will use.
   If that profile has the official Connector, disable it first, as [Installing, updating and reverting](#installing-updating-and-reverting) describes.
   Complete its first-use prompt.
   Ordinary released Connectors do not implement this protocol.
1. Install the command from this checkout with `uv tool install ./agent`.
   It needs Python 3.10 or later and no third-party dependencies.
1. Run `zotero-browser serve` in a separate terminal.
   It listens only on `127.0.0.1:23120` and creates `~/.config/zotero-browser/bridge.token` if absent.
   Keep it running there or as a service, outside any agent session, as [the design](../design.md#division-of-responsibilities) explains.
1. Open Connector preferences &rarr; Advanced &rarr; Browser CLI.
   Enter the port and the contents of the token file, enable Browser CLI, and click Apply.
1. Open a publication page in the paired browser and run the commands below, which save into the selected library or collection.
   The first, `status`, must report `data.connected: true`.
   If it does not, check that Browser CLI is enabled with the broker's port and token, and see the rules below on reaching the broker.

```sh
zotero-browser --json status
zotero-browser --json tabs
zotero-browser --json targets
zotero-browser --json save --url https://doi.org/10.1063/1.4982698 --target L4
zotero-browser --json inspect --tab-id 42
zotero-browser --json save --tab-id 42 --target L4
```

Use the tab ID and target ID returned by the commands; `42` and `L4` are examples.

To run this checkout without installing it, use `uv run --project agent zotero-browser` or `PYTHONPATH=agent/src python3 -m zotero_browser` in place of `zotero-browser`.
The extension and the command share the bridge protocol, so update and reload them together.

These rules cover how the browser and the command reach the broker:

- The broker must be reachable as the same localhost port from both the browser and CLI.
- For Windows browsers with WSL, verify `zotero-browser status` first; if localhost forwarding is unavailable, run the broker and CLI on Windows.
- Do not expose the broker on a LAN interface.
- A second browser/profile uses a separate port and token file via `--port` and `--token-file` on each command.

## Installing, updating and reverting

A development install replaces the browser's Connector and adds a command, so it needs more care than the steps in [First setup](#first-setup).
These requirements apply to it:

- **Build tools**: `build.sh` runs under Bash and uses `rsync`, `jq`, Perl and `rsvg-convert` (`librsvg2-bin` on Debian and Ubuntu, `librsvg` on Homebrew).
  The Puppeteer test dependency asks for Node.js 22.12 or later, and `npm ci` warns on an older Node.js.
  When you will not run the integration check, which alone needs Puppeteer's browser, set `PUPPETEER_SKIP_DOWNLOAD=true`.
- **One host**: Zotero desktop, the browser and `zotero-browser` must share `127.0.0.1`.
  A Windows browser and a command in WSL share it only through WSL's localhost forwarding, as [First setup](#first-setup) describes.
  When the command runs in a container, over SSH or on another host, its loopback differs and this setup does not apply.
- **Browser profile**: Load the extension in a profile that can access the publications agents work with.
  Set up its sign-ins, proxy or network access there.
  A profile set aside for agents is recommended, with people keeping the official Connector in their own profiles, as [the design](../design.md#a-dedicated-profile-for-agents) explains.
  A profile shares no logins with other profiles, so its failures say nothing about another profile's access.

The development extension and the official Connector have the same name and must not run in the same profile:

- **Chrome and Edge**: If the agents' profile already has the official Connector, disable it rather than removing it.
  Tell the two apart by the loaded path and the Browser CLI preference.

  `./build.sh -d` gives the Chromium build a fixed key, so the extension has the ID `iglbjbeabopebgeagfmhjfllmohoifdd` wherever it is loaded from and keeps its storage and pairing.
  A build without `-d` has no key, and its ID follows its load path, so loading it from another path starts with empty storage.
  Pair such a build again and restart the broker, which accepts only the first extension client that polls it.
  Debug builds before this key had path-based IDs, so the first keyed build loads as a new extension: resolve unfinished saves first, then set its preferences and pairing again.
- **Firefox**: The build keeps the official add-on ID `zotero@chnm.gmu.edu`, so it replaces the official Connector in its profile rather than running beside it.
  A temporary add-on is removed when Firefox restarts.
  A permanent install in release Firefox needs a separately signed build with its own add-on ID, which this repository does not provide.

To update, keep the extension and the command at the same commit:

1. Resolve unfinished saves with `zotero-browser result` first, because restarting the broker discards its results.
   Their job IDs come from the timeout errors and batch reports, since the broker does not list them.
1. Pull the branch.
1. Run `git submodule update --init`, `npm ci` and `./build.sh -d`.
1. Reinstall the command with `uv tool install --force --reinstall ./agent`.
1. Restart the broker by stopping `zotero-browser serve` and starting it again.
1. Reload the extension.
   Once a build with `reload` is loaded, `zotero-browser reload` reloads the next build; `targets` then lists the new capabilities.
   `zotero-browser reload` makes the Connector reload itself after reporting, which loads a rebuilt extension; restarting the browser can keep the old background code.
1. Reload open publication tabs.

To revert to the official Connector:

1. Resolve unfinished saves.
1. Stop the broker.
1. Disable Browser CLI and the development extension.
1. Enable the official Connector again.

`uv tool uninstall zotero-browser` removes the command.
Reverting the software leaves the items and files already saved in Zotero as they are.

## Launching the browser profile

`zotero-browser launch` starts the browser profile that holds the paired Connector, then waits until the Connector polls the broker.
A profile that is already running is left alone, because starting Chromium again with the same data directory would only open another window.
The result reports `started` and `connected`, and the command exits with status 1 when the Connector did not connect within `--wait` seconds (default 60).
It needs the broker running and the Connector paired, as in [First setup](#first-setup).

A profile that `launch` starts is minimized once its Connector connects, and the result then reports `minimized`.
`--foreground` leaves its windows as they open, and a profile that was already running is left as it is.
When the Connector could not minimize every window, `minimizeError` says why, and the command still succeeds, since the browser is usable.
A Connector older than the command answers with such an error, so update the two together.

The profile's location is read from `~/.config/zotero-browser/launch.json`, or the file given with `--config`, because it differs per user and machine:

```json
{
  "browser": "/usr/bin/chromium",
  "user_data_dir": "~/.local/share/zotero-agent-browser",
  "profile_directory": "Default",
  "args": ["--no-first-run"]
}
```

The fields name the browser and its profile:

- **`browser`** and **`user_data_dir`**: The browser executable and the profile's data directory, both required.
  A separate data directory keeps the profile apart from the browser's usual one.
- **`profile_directory`**: The profile folder inside the data directory, if it is not the default.
- **`args`**: Further browser switches.
  The profile switches and remote-debugging switches are refused, since a debugging port would let any local process drive the logged-in browser.
- **`windows`**: Whether the browser is a Windows program started through PowerShell, which is assumed for a path such as `C:\...`.
  This covers a Windows browser driven from WSL, and environment variables such as `%LOCALAPPDATA%` are expanded on the Windows side.

A running profile is recognized by its data directory in a process's command line: through `/proc` on Linux, and through PowerShell for a Windows browser.
On other systems the command cannot see a running profile and starts the browser each time.

`zotero-browser launch` starts a configured profile but does not manage it afterwards, and headless operation is not provided.
