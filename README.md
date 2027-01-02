# Zotero Connector for agents

This repository is a fork of the [Zotero Connector](https://github.com/zotero/zotero-connectors) that connects agents to it.
The Connector interprets publication pages with Zotero's translators and the browser's own sessions.
The fork lets agents ask for that work and receive its results.
Agents reach the Connector through the `zotero-browser` command, which talks to the extension over a local bridge.
The Connector's preferences and these documents call this connection the Browser CLI.

## What agents can do

Through `zotero-browser`, an agent can work with the pages open in its browser profile:

- **Save**: Run the Connector's toolbar save on a page into a running Zotero desktop.
  The receipt says what was stored, including whether the PDF was.
  A batch saves several pages in turn, and a save can move to another library or collection afterwards.
- **Recover results**: Retrieve the result of a save that outlasted the command's wait.
- **Read**: Get a page's citation data and the links that look like supplementary files.
- **Search**: Count a phrase in a page's text and see short excerpts around it.
- **Download**: Fetch a file that a page links to, with the browser's session, for a library tool to attach.
- **Handle tabs**: Open, show and close tabs, and minimize their windows.
- **Start the browser**: Start the configured browser profile and wait for its Connector.

Searching the library, checking for duplicates and editing items need a separate library tool.

## Getting started

Setting up the connection takes these steps, which [First setup](docs/browser-cli/setup.md#first-setup) describes in full:

1. Build the extension as [Building](#building) describes, and load it in a browser profile that can access the publications agents will work with.
   A profile set aside for agents is recommended, as [the design](docs/design.md#a-dedicated-profile-for-agents) explains.
1. Start Zotero desktop, which receives the saves.
1. Install the command with `uv tool install ./agent`, and start its broker with `zotero-browser serve`.
1. Pair the Connector with the broker in its preferences, under Advanced, Browser CLI.
1. Check the connection with `zotero-browser --json status`, which reports `data.connected: true` once the Connector polls the broker.
1. Give the agent the [zotero-browser skill](agent/skills/zotero-browser/SKILL.md), which teaches it the commands and the checks around them.

## Documentation

The fork's documents cover its use, its design and changing it:

- [Browser CLI](docs/browser-cli.md): Setup, commands, results and the bridge protocol.
- [Design of the agent connection](docs/design.md): Why the fork reuses the Connector's save, how far the bridge reaches into the browser, and the environment agents use.
- [zotero-browser](agent/README.md): The command's package, its skill and its tests.
- [Connector architecture](docs/connector-architecture.md): Upstream's overview of the Connector's components and message passing.
- [Contributing](CONTRIBUTING.md): The branches, development setup, the checks to run and the rules for changing the connection.

## Building

The extension is built from a checkout of the branch `feat-agent-cli` with these steps:

1. `git clone -b feat-agent-cli https://github.com/lee-lab-skku/zotero-connectors.git`
1. `cd zotero-connectors`
1. `git submodule update --init`
1. `npm ci`
1. `./build.sh -d`

The connectors are built in `build/`.
The build needs only the top-level submodules, so `git submodule update --init` (without `--recursive`) is enough.
[Installing, updating and reverting](docs/browser-cli/setup.md#installing-updating-and-reverting) lists the build tools and what changes when the development build replaces a Connector.

Each browser loads the build in its own way:

- **Chrome and Edge**: Go to `chrome://extensions/` or `edge://extensions/`, enable Developer Mode, click "Load unpacked" and select the `build/manifestv3` directory.
- **Firefox**: Go to `about:debugging`, click "Load Temporary Add-on" and select the `build/firefox/manifest.json` file.

Safari is not supported.

## AI disclosure

The agent connection, the `zotero-browser` command, its skill and the documents the fork adds were developed with AI assistance.
Maintainers remain responsible for them and their review.

## License

Like upstream, the fork is licensed under the GNU Affero General Public License, version 3, as [COPYING](COPYING) states.
