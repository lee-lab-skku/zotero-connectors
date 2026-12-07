# zotero-browser

`zotero-browser` is the command line and local broker for this Connector fork's Browser CLI bridge.
It sends save jobs to a paired Connector, which runs the toolbar save in its browser profile, and returns the save receipts.
This directory also holds the agent skill that teaches the commands.

## Contents

The package and its supporting files are laid out as follows:

- **`src/zotero_browser/`**: The broker (`bridge.py`) and the command line (`cli.py`), using only the Python standard library.
- **`skills/zotero-browser/`**: The agent skill that teaches the commands.
- **`tests/`**: Broker and command tests that need no browser or Zotero library.

## Use

Install the command with Python 3.10 or later, for example with `uv tool install ./agent` from the repository root.
Setup, pairing, commands and their safety rules are described in [Browser CLI](../docs/browser-cli.md).
To give an agent the skill, install `skills/zotero-browser/` as a skill directory with the agent's usual mechanism.

## Development

Run the tests from the repository root:

```sh
PYTHONPATH=agent/src python3 -m unittest discover -s agent/tests
```

When a command, option or result field changes, update the skill and [Browser CLI](../docs/browser-cli.md) in the same change.
Keep the command and the extension's bridge in step, since both implement protocol version 2.

The package was developed with AI assistance; maintainers remain responsible for its behavior and review.
