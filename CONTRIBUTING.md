# Contributing

This guide is for people and agents who change this fork's connection between agents and the Zotero Connector.
It covers development setup, the checks to run, and the rules that a change to the bridge, the `zotero-browser` command or its skill follows.
Changes to the Connector that do not concern that connection are not made here; they arrive through upstream merges.

## Development setup

Development starts from a build of the extension and an installed command.
[Building](README.md#building) and [Installing, updating and reverting](docs/browser-cli/setup.md#installing-updating-and-reverting) describe both, with the tools they need.
The command needs Python 3.10 or later, and the integration check needs Puppeteer, which asks for Node.js 22.12 or later.
These tasks come up while developing:

- **Rebuilding on change**: After `npm install` and `./build.sh -d`, run `gulp watch` from the repository root to rebuild as files change.
  Reload the extension in the browser by hand, or with `zotero-browser reload` once a build that supports it is loaded.
- **SingleFile Core**: The generated bundles in `lib/SingleFile` are committed and copied into builds without rebuilding them.
  To regenerate them, run `npm run update-single-file -- <version>`, and omit `<version>` for the latest published version.

## Checks

Run these checks from the repository root before committing a change:

```sh
node --test test/browserBridge.unit.cjs
PYTHONPATH=agent/src python3 -m unittest discover -s agent/tests
./build.sh -d
PYTHON=python3 node test/browserBridge.integration.mjs
```

They are the contract tests, the broker and command tests, the build, and the integration check in headless Chromium.
[Protocol and tests](docs/browser-cli/protocol.md#protocol-and-tests) says what each covers and what none of them exercises, such as the Firefox build.
The CI workflow runs them on every push, followed by upstream's browser suite.
None of them writes to a Zotero library.
When a change needs a save into a real library, write to a collection set aside for trials rather than to a shared library.

## Rules for changes

A change to the connection follows these rules:

- **Design**: A change that rests on a new decision records its reason in [Design of the agent connection](docs/design.md), in the same change.
- **Documents and skill**: A change to a command, option or result field updates [Browser CLI](docs/browser-cli.md) and the [skill](agent/skills/zotero-browser/SKILL.md) in the same change.
  There is no generated command reference, so `--help` and those documents are the reference.
- **Protocol**: The command and the extension implement the same protocol version, so change both in one commit.
  The Connector lists its features in the capabilities that `targets` returns, and the command checks them before `--destination` and a non-default `--ready-timeout`.
  Add a new feature to that list, and check it in the command where an older Connector would otherwise fail with a generic error.
- **Boundaries**: The bridge offers only fixed operations, never runs a caller's script, and returns no cookies, storage or form values.
  Returned URLs lose their query strings, the broker listens only on loopback, and pairing tokens stay out of output and diagnostics.
  The command uses only the Python standard library and never queries the Zotero library.
  [Design of the agent connection](docs/design.md#reading-pages-through-the-browser) explains these limits.
- **Saves without the CLI**: The integration check asserts that toolbar clicks keep upstream's behavior in the cases it covers.
  A change that alters what people see from the toolbar or the context menu says so in the design document.
- **Upstream**: Upstream changes enter by merging a released upstream version, never upstream's unreleased commits.
  The fork changes how a save runs in `src/browserExt/saveWithoutProgressWindow.js` and `src/common/inject/pageSaving.js`, so expect conflicts there.
  Run every check after a merge.
