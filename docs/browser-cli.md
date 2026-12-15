# Browser CLI

The Browser CLI is the opt-in connection through which agents use the fork's Connector.
The `zotero-browser` command sends jobs through a local broker to the extension.
The extension runs them in its browser profile and returns their results, such as a save receipt.
The browser runs its translators and downloads with its own session, cookies, proxy handling and access prompts.
The command therefore never copies browser credentials or independently downloads the publisher PDF, and files that `fetch` returns come from the browser through the broker.

The extension changes live in this repository's sources, and the command, its broker and the agent skill live in [`agent/`](../agent/README.md).
Agents follow the [zotero-browser skill](../agent/skills/zotero-browser/SKILL.md), which covers duplicate checks, retries and verification around these commands.
[Design of the agent connection](design.md) explains the reasons behind this arrangement and its limits.

## Documents

The Browser CLI's documents divide by the reader's task:

- [Setting up the Browser CLI](browser-cli/setup.md): The first setup and pairing, installing, updating and reverting a development build, and launching the agents' browser profile.
- [Saving through the Browser CLI](browser-cli/saving.md): Where a save goes, the checks and waits before it, its results and retries, the tabs it closes, and batches.
- [Working with pages and tabs](browser-cli/pages.md): Opening, showing, hiding and closing tabs and windows, and reading, searching and streaming listed files from a page.
- [Browser CLI transport and protocol](browser-cli/protocol.md): What the transport allows, how its requests and responses are signed, and what each test suite covers.

## Checking the connection

`zotero-browser --json status` reports `data.connected: true` when a Connector has polled within the last 15 seconds.
A busy Connector can miss that interval.
Use these fields under `data` to decide what to check next:

- **`lastPollAgeSeconds`** gives the whole seconds since the last poll, or `null` before the first poll.
- **`runningJob`** gives the claimed job's `id` and `action` until the broker settles it, or `null` when none is running.
  Use [result recovery](browser-cli/saving.md#results-and-retries) for that ID before retrying a save.

Older brokers omit these fields.
For a tab that stops responding, see [unresponsive tabs](browser-cli/pages.md#unresponsive-tabs).

## Responsibilities

The Connector owns tab execution and conservative cleanup; the CLI/broker owns transport, job IDs and receipt recovery.
The caller owns duplicate checks, paper verification, retry limits and deciding when to notify the user or focus a tab.
