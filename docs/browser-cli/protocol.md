# Browser CLI transport and protocol

This reference describes the Browser CLI's transport and protocol and what its tests cover, for developers who change the bridge, the command or the extension.
It states what the transport allows, how requests and responses are signed, and which behaviors each test suite exercises.

## Transport scope

This transport is disabled until paired.
It polls an authenticated loopback broker.
It only supports these actions:

- Opening, inspecting, reading, searching, focusing and closing publication tabs
- Downloading files those tabs list
- Minimizing or closing their windows, and minimizing every window of a profile that `launch` started
- Listing tabs and targets
- Invoking save
- Reloading the Connector after a rebuild

The transport neither exports cookies nor accepts arbitrary JavaScript commands.
Reading, searching and challenge detection run fixed functions in the tab, described in [Reading publication pages](pages.md#reading-publication-pages) and [Searching page text](pages.md#searching-page-text).
After the final Zotero target lookup, the Connector rechecks the current tab and detection state before invoking save.
A challenge or loading state appearing during that lookup preserves the tab and starts no save.

Tab listings omit URL query strings and fragments.
Use a different port and token for each browser profile.
Safari is not supported by this transport.

While unpaired, the Connector does not poll; it waits for the pairing setting in extension storage to change.
Only a CLI save waits for its receipt, while toolbar clicks and the context menu's save of several tabs start each save as upstream does.

## Protocol and tests

Protocol version 2 uses signed JSON over `127.0.0.1`.
The broker and the command are in `agent/src/zotero_browser/`, and the extension's side is in `src/browserExt/browserBridge.js`.
[The design](../design.md#packaging-and-compatibility) explains how the protocol version and capabilities keep separately installed copies compatible.
Each request carries an HMAC-SHA256 under the pairing token of its method, path, time, a fresh nonce and its body's SHA-256, never the token itself.
The broker refuses a request with any of these:

- A bad signature
- A time more than two minutes off
- A repeated nonce

The broker signs each authenticated response over the request's nonce and the response body.
The extension and the command act only on responses with that proof.
A process that takes over the port while the broker is down therefore learns no token and can neither issue jobs nor fake results.

Downloads use the following safeguards.

- **Compatibility** depends on the `fetch_stream` capability within version 2.
  The extension advertises it in `targets` and in its signed poll.
  The broker reports it in `status` after such a poll, so the command can check compatibility without a desktop target lookup.
  An incompatible pair refuses downloads and can still handle other jobs.
- **Transfer** uses one signed `PUT /files/ID/OFFSET` at a time, with up to 1 MiB of raw bytes.
  The broker checks the signed digest, client, running job and next byte offset before appending to a private partial file.
  It checks for 16 MiB of remaining disk space and signs the cumulative length and SHA-256 in each reply.
- **Completion** requires the Connector to check the proof and length and include the final values, name and media type in its signed result.
  The broker verifies the receipt and links the completed file into place, or renames it where the folder's filesystem has no hard links, without overwriting another file.
- **Cleanup** removes partial files on failure, orderly broker shutdown or three minutes without an upload.
  If removal fails, the broker retries once and logs the temporary filename if the retry fails.
  A persistent error or an abrupt process kill can leave a private `.part` file.
  Cleanup errors leave the job result unchanged.
  A CLI timeout only ends the caller's wait, as [Fetching supplementary files](pages.md#fetching-supplementary-files) explains.

The CLI submits `/jobs`, the extension claims work through `/poll` and acknowledges `/jobs/ID`.
A poll signed after the claiming one closes a running job as never started, since the extension polls only while holding no unreported job.
One broker pairs to one extension profile and serializes jobs.
The extension setting `browserBridge` is stored in local extension storage with `enabled`, `port`, `token` and a stable `client` ID.
Do not put pairing tokens in diagnostics.

Run the lightweight contract tests:

```sh
node --test test/browserBridge.unit.cjs
```

They also drive the Connector's polling loop against a fake broker and extension storage.
That covers claiming and reporting a job, resending an unacknowledged result, worker and broker restarts, and replies without the broker's proof.
It also covers a receipt the broker refuses and a job that reaches the deadline.
The normal build and existing browser suite remain available through the repository's build and test commands, which [Contributing](../../CONTRIBUTING.md#checks) lists.

The broker and command tests run without a browser or a user's Zotero library:

```sh
PYTHONPATH=agent/src python3 -m unittest discover -s agent/tests
```

They exercise real loopback HTTP authentication, group-target request forwarding, single dispatch, result recovery, the connected state, token-file creation and batch pacing.
They also check that a later poll closes a claim that never reached the Connector, while a late copy of an older poll does not.
When a command, option or result field changes, update the Browser CLI documents and the [zotero-browser skill](../../agent/skills/zotero-browser/SKILL.md) in the same change.

For the full browser transport test, build first; `PYTHON` selects the interpreter that runs the broker from `agent/src`:

```sh
PYTHON=/path/to/python3 node test/browserBridge.integration.mjs
```

This starts an isolated Chromium profile, a cookie-protected fixture publisher, a mock Zotero endpoint and the actual broker.
It covers the Chromium build only; the Firefox build shares the bridge code but is not exercised by it.
It does the following:

- Freezes a background tab and checks that another command succeeds while that tab stays inactive.
- Runs the real translator and attachment pipeline, checks the uploaded bytes and repeat-save behavior, and verifies a PDF failure after metadata creation.
- Lets the mock Zotero supply a PDF through its resolvers after the publisher refuses it.
  The save marks that PDF and keeps its tab, and a batch lists it apart.
- Checks empty translations, refused translator requests, translator fallback and the toolbar's unchanged behavior in those cases.
- Reports a failed Zotero lookup after a save opened its tab as an unknown outcome with its cause, and saves that tab on retry.
- Reads and searches a fixture page, fetches a cookie-bound PDF and refuses a landing page.
- Verifies a streamed video fixture over 50 MiB by SHA-256 and checks that an interrupted response leaves no file.
- Holds a save on a challenge page found in the DOM, closes a tab and a window, and minimizes a window with `hide`.

Headless Chromium does not restore a minimized window on `focus`, so that is not checked, and `launch` is covered only by the command tests.
The test does not write to your Zotero library.

The CI workflow runs the contract tests, the broker and command tests and the integration check on every push, before the upstream browser suite.
