# Browser CLI

This fork adds an opt-in local bridge that lets the `zotero-browser` command invoke the Connector's toolbar save in an open browser tab.
The browser runs its translators and attachment download code with its own session, cookies, proxy handling and access prompts, and the command receives a save receipt.
The command does not copy browser credentials or independently download the publisher PDF.
Files it receives with `fetch` are downloaded by the browser and handed over through the broker.
The extension changes live in this repository's sources, and the command, its broker and the agent skill live in [`agent/`](../agent/README.md).
Agents follow the [zotero-browser skill](../agent/skills/zotero-browser/SKILL.md), which covers duplicate checks, retries and verification around these commands.

[Design of the agent connection](design.md) explains the reasons behind this arrangement and its limits.

## Documents

The Browser CLI's documents divide by the reader's task:

- [Setting up the Browser CLI](browser-cli/setup.md): PLANNED SUMMARY setup.
- [Saving through the Browser CLI](browser-cli/saving.md): PLANNED SUMMARY saving.
- [Working with pages and tabs](browser-cli/pages.md): PLANNED SUMMARY pages.
- [Browser CLI transport and protocol](browser-cli/protocol.md): PLANNED SUMMARY protocol.

## Responsibilities

The Connector owns tab execution and conservative cleanup; the CLI/broker owns transport, job IDs and receipt recovery.
The caller owns duplicate checks, paper verification, retry limits and deciding when to notify the user or focus a tab.
