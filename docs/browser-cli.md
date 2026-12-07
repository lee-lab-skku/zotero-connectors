# Browser CLI

This fork adds an opt-in local bridge that lets the `zotero-browser` command invoke the Connector's toolbar save in an open browser tab.
The browser runs its translators and attachment download code with its own session, cookies, proxy handling and access prompts, and the command receives a save receipt.
The command does not copy browser credentials or independently download the publisher PDF.
Files it receives with `fetch` are downloaded by the browser and handed over through the broker.
The extension changes live in this repository's sources, and the command, its broker and the agent skill live in [`agent/`](../agent/README.md).
Agents follow the [zotero-browser skill](../agent/skills/zotero-browser/SKILL.md), which covers duplicate checks, retries and verification around these commands.

[Design of the agent connection](design.md) explains the reasons behind this arrangement and its limits.

## Setup

Build the extension with `./build.sh -d` after the steps in the [build instructions](../README.md#building).
Load `build/manifestv3` as an unpacked extension in Chrome or Edge, or `build/firefox/manifest.json` in Firefox, and complete the first-use prompt.
Ordinary released Connectors do not implement this protocol.

Install the command from this checkout with Python 3.10 or later; it has no third-party dependencies:

```sh
uv tool install ./agent
```

To run this checkout without installing it, use `uv run --project agent zotero-browser` or `PYTHONPATH=agent/src python3 -m zotero_browser` in place of `zotero-browser` below.
The extension and the command share the bridge protocol, so update and reload them together.

1. Start Zotero desktop and select the library or collection to save into.
1. Load the development Connector in the browser profile that agents will use, in Chrome, Edge or Firefox, and complete its first-use prompt.
1. Run `zotero-browser serve` in a separate terminal.
   It listens only on `127.0.0.1:23120` and creates `~/.config/zotero-browser/bridge.token` if absent.
1. Open Connector preferences → Advanced → Browser CLI.
   Enter the port and the contents of the token file, enable Browser CLI, and click Apply.
1. Open the publication in the paired browser and run the commands below.

```sh
zotero-browser --json status
zotero-browser --json tabs
zotero-browser --json targets
zotero-browser --json save --url https://doi.org/10.1063/1.4982698 --target L4
zotero-browser --json inspect --tab-id 42
zotero-browser --json save --tab-id 42 --target L4
```

Use the tab ID and target ID returned by the commands; `42` and `L4` are examples.
`--target` is a guard: it requires that target to be selected in Zotero before starting the save.
It does not silently change Zotero's destination.
Omitting it uses the currently selected target, like clicking the toolbar button.
Connector `L`/`C` IDs are desktop tree IDs, not web API group IDs or item keys.
Group saves use the same selected-target path as manual saves; no personal-library search is used to infer success.

The broker must be reachable as the same localhost port from both the browser and CLI.
For Windows browsers with WSL, verify `zotero-browser status` first; if localhost forwarding is unavailable, run the broker and CLI on Windows.
Do not expose the broker on a LAN interface.
A second browser/profile uses a separate port and token file via `--port` and `--token-file` on each command.

## Installing, updating and reverting

A development install replaces the browser's Connector and adds a command, so it needs more care than the steps in [Setup](#setup).
These requirements apply to it:

- **Build tools**: `build.sh` runs under Bash and uses `rsync`, `jq`, Perl and `rsvg-convert` (`librsvg2-bin` on Debian and Ubuntu, `librsvg` on Homebrew).
  The Puppeteer test dependency asks for Node.js 22.12 or later, and `npm ci` warns on an older Node.js.
  Set `PUPPETEER_SKIP_DOWNLOAD=true` when you will not run the integration check, which alone needs Puppeteer's browser.
- **One host**: Zotero desktop, the browser and `zotero-browser` must share `127.0.0.1`.
  When the command runs in a container, over SSH or on another host, its loopback differs and this setup does not apply.
- **Browser profile**: Load the extension in a profile that can access the publications agents work with, and set up its sign-ins, proxy or network access there.
  A profile set aside for agents is recommended, with people keeping the official Connector in their own profiles, as [the design](design.md#a-dedicated-profile-for-agents) explains.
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
1. Pull the branch, then run `git submodule update --init`, `npm ci` and `./build.sh -d`.
1. Reinstall the command with `uv tool install --force --reinstall ./agent`.
1. Restart the broker, reload the extension, and reload open publication tabs.
   Once a build with `reload` is loaded, `zotero-browser reload` reloads the next build; `targets` then lists the new capabilities.

To revert to the official Connector, resolve unfinished saves and stop the broker.
Disable Browser CLI and the development extension, then enable the official Connector again.
`uv tool uninstall zotero-browser` removes the command.
Reverting the software leaves the items and files already saved in Zotero as they are.

## Launching the browser profile

`zotero-browser launch` starts the browser profile that holds the paired Connector, then waits until the Connector polls the broker.
A profile that is already running is left alone, because starting Chromium again with the same data directory would only open another window.
The result reports `started` and `connected`, and the command exits with status 1 when the Connector did not connect within `--wait` seconds (default 60).
It needs the broker running and the Connector paired, as in [Setup](#setup).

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

## Login and publisher checks

The paired browser must already be running; `--url` opens the tab for you but does not launch the browser process.
`zotero-browser launch` starts a configured profile, as [Launching the browser profile](#launching-the-browser-profile) describes.
`zotero-browser open URL` opens a page without saving, and `zotero-browser inspect --tab-id ID` reports its current title, detection state and available translators.
The Connector waits up to 30 seconds for page detection.

These pre-save states create no item:

- **`state: needs_user_action`**: A title that is only a challenge page's own, such as "Just a moment..." or "Access Denied", or a Cloudflare interstitial in the page.
  Challenge words within a longer title, such as "CAPTCHA" or "security check", count only where no translator or PDF was detected.
  So does a visible Turnstile, reCAPTCHA or hCaptcha widget, and an article about CAPTCHAs therefore saves normally.
  `tab.challengeMarkers` names the visible widgets, also when one sits beside a translator, as in a login form on an article page.
- **`state: loading`**: Page detection did not finish within the wait.
  A tab whose first page had not loaded at all reports `url: null`.

They are observations based on page state, not a diagnosis of subscription rights or the challenge provider.

If a CAPTCHA is visibly in progress or reported as active, defer that tab instead of starting or resubmitting a save.
A helper beginning verification, an enabled save button, a detected translator or `inspect` reporting `ready` is insufficient to establish clearance: detection by title and known widgets can miss a challenge drawn some other way.
Confirm that verification has finished from the page or the user, then inspect and resume the same tab.
Complete any login or human-verification prompt in the paired browser, then retry `zotero-browser save --tab-id ID` on that same tab.
The tool does not solve CAPTCHAs and does not import another browser profile's login session.
A publisher can also challenge a PDF request after metadata is created; those results may contain a partial save receipt and require inspecting the Connector's visible prompt.
Saving that tab again reopens its session without saving anything new, so delete the partial item, close the tab and save the URL again.
Do not treat one profile's failure as proof that another profile, with its own sign-ins, cannot download the paper.

## Reading publication pages

`zotero-browser read --tab-id ID` reports bibliographic fields of an open tab's top frame, read from its DOM with the browser's session:

- **`citation`**: Values of `citation_*`, `dc.identifier*` and `prism.doi` meta tags, by lower-case name.
- **`doi`**: The first DOI found in `citation_doi`, `prism.doi` or `dc.identifier*`, or `null`.
- **`pdf`**: The `citation_pdf_url`, or `null`.
- **`supplementary`**: Links to other documents whose text or path uses words publishers give supplementary files, such as "Supporting Information", `-sup-0001-`, `suppl_file`, `suppdata` or `mmc1`.
  Springer Nature's `_MOESM1_` file names, PLOS file DOIs ending in `.s001`, and MDPI's article path plus `/s1` also match, whatever the link text.
  MDPI's path takes the volume form `/2073-4360/12/4/875/s1` or the DOI form `/article/10.3390/polym14132708/s1`.
- **`challengeMarkers`**: Names of visible challenge widgets in the page, or of a Cloudflare interstitial: `cloudflare`, `recaptcha` or `hcaptcha`.

Each returned URL keeps only its origin and path, as tab listings do, because query strings can carry publisher access tokens.
`hasQuery: true` marks a URL that was shortened, which can then no longer be fetched as returned.
A name keeps at most 50 values, the report at most 400 meta values and 50 links, and each text at most 300 characters; `truncated: true` says a limit was reached.

The collector returns nothing else from the page: no body text, form values, storage or cookies.
So a wrong tab ID, even of a mail or banking tab, exposes at most such meta tags and matching links.
Supplementary candidates are a pattern match, not a verdict: a collapsed panel that loads its links on demand yields none.
An unrelated link can also match, such as an author manuscript stored under the publisher's supplement path.
Compare them with the page itself before concluding that a paper has no supplementary files.
`read` neither waits for the page nor clicks anything; its `tab.state` says whether the page was still loading.
A browser PDF viewer or a page the browser protects from extensions fails with an error.
`read`, `find`, `fetch`, `hide` and `close` need a Connector from the same commit; an older one answers them with a generic "Browser save failed" error, although nothing was saved.

## Searching page text

`zotero-browser find --tab-id ID TEXT` counts a phrase in an open tab's text and returns short excerpts around it.
It helps check whether a page mentions a supplementary item, such as "Movie S1", before concluding that the item is missing.
It also returns the page's links whose text or path holds the phrase, which `fetch --find` can download.

- **Matching**: The phrase is 2 to 100 characters, matched without regard to case or runs of whitespace, as a substring rather than a word.
- **Scope**: The top frame's text, including collapsed panels and other hidden elements, but not scripts, styles, frames or shadow DOM.
- **Result**: `count` up to 1000, and at most ten `excerpts` of about 80 characters on each side of a match; `truncated: true` says not every match has an excerpt.
- **Links**: `links` holds at most ten links to other documents whose text or path holds the phrase, each with its text and its URL without the query string.
  `linksTruncated: true` says the page has more, so a narrower phrase is needed to reach them.

Unlike `read`, `find` returns page text, limited to the neighbourhood of the caller's phrase, and any link that holds the phrase.
Use it on publication tabs; in a profile that also holds personal tabs, a wrong tab ID could reveal text around the phrase and such links.

## Fetching supplementary files

`zotero-browser fetch --tab-id ID --candidate N` downloads the file behind entry `N`, counted from 0, of the tab's `read` supplementary list.
`--pdf` downloads the page's `citation_pdf_url` instead.
With `--find TEXT`, `--candidate N` counts in the `links` that `find TEXT` returns for the tab, which reaches a file that the pattern of `read` does not know.
The pattern therefore need not name every publisher: a file that `find` shows as a link can be fetched.
The browser downloads it with its own cookies, as the Connector downloads PDFs, and then sends the whole file to the broker.
Another site receives only the page's origin as referrer, as in Connector saves.

- **What is accepted**: PDF, Word, Excel, PowerPoint, CSV, plain text and ZIP files, non-empty and at most 50 MB.
  An HTML page, a video or another type is refused, and nothing is stored.
  A server's `application/octet-stream` is taken as the type that the link's file extension names.
  A download of another or no stated type is taken as a PDF when it starts with the PDF signature.
  A type that a server names its own way, such as `application/word` for a `.docx`, is taken as the type of the link's extension when the file starts with that format's signature.
  A ZIP container behind a link without an extension is kept as a ZIP file.
- **Where it goes**: The broker writes it, readable by the owner only, under `~/.cache/zotero-browser/files`, or `serve --file-dir`.
  `--out DIR` moves it into an existing folder, adding a number instead of replacing a file of the same name.
- **What is reported**: `file` with the path, name, size, SHA-256 and content type, all recorded by the broker, plus the link's `source` without its query string.

The caller names an entry of `read` or of `find` rather than a URL, so `fetch` downloads only what an open page links to.
This narrows a mistake, not a token holder, who can open a page of its own that links anywhere; the token's signatures are what protect the bridge.
Bot-protection fallbacks that open a window are not used; a refused download fails with its HTTP status.

The file name comes from the link text when that is a file name, as on Wiley's download links, else from the URL.
When neither gives one, the file is named `article.pdf` for `--pdf` and `supplementary` with the type's extension otherwise.
The command neither attaches the file nor removes it; attach it with a library tool and delete it afterwards.

## Transport scope

This transport is disabled until paired.
It polls an authenticated loopback broker and only supports opening, inspecting, reading, searching, focusing and closing publication tabs, downloading files they list, minimizing or closing their windows, listing tabs and targets, and invoking save.
It neither exports cookies nor accepts arbitrary JavaScript commands.
Reading, searching and challenge detection run fixed functions in the tab, described in [Reading publication pages](#reading-publication-pages) and [Searching page text](#searching-page-text).
After the final Zotero target lookup, the Connector rechecks the current tab and detection state before invoking save.
A challenge or loading state appearing during that lookup preserves the tab and starts no save.
Tab listings omit URL query strings and fragments.
Use a different port and token for each browser profile.
Safari is not supported by this transport.

While unpaired, the Connector does not poll; it waits for the pairing setting in extension storage to change.
Only a CLI save waits for its receipt, while toolbar clicks and the context menu's save of several tabs start each save as upstream does.

## Results and retries

A save waits for the Connector's translator and attachment-saving operations.
By default it fails if a stored PDF was not confirmed for each returned item.
Use `--allow-no-pdf` when a metadata-only or webpage save is intentional.
Metadata can already have been created when PDF acquisition fails; failures retain the save receipt under `data` in JSON output.

Receipts include the save `sessionID`, selected target/library, translated item titles and attachment completion states.
`translator` names the translator that produced the items, and `translatorFallback: true` means an earlier translator failed before it.
With `--allow-no-pdf`, a failed translator can fall back to a webpage item, and `translator` then still names the failed translator, so check the item type.
A later translator, such as Embedded Metadata after a site translator, can save different metadata, so verify the item.
`connectorItemID` and `connectorAttachmentID` are session-local IDs, **not Zotero item keys**.
A stored PDF receipt confirms the Connector's storage operation, not that the file is the complete publisher version.
Use the existing library tools to inspect the resulting item and read the correct full-text attachment, especially when supplementary PDFs are present.

`zotero-browser save` preserves toolbar behavior: repeating a save in the same page session reopens its result, while a reload or another tab may create another item.
Receipts state this with `sessionReused`; a reused receipt belongs to the earlier save, and nothing new was saved.
A translation that returns no items is the exception.
The toolbar completes it as an empty save and reopens that empty result on the next click.
A CLI save instead stops before writing to Zotero and reports `state: no_items`, with no `desktopSaved` receipt.
It also clears the page session, so `save --tab-id` on the same tab translates again once the page has settled.
A CLI save on a page whose earlier toolbar save had no items likewise translates again instead of reopening that session.
Check the library for duplicates before a new save.

A translator that fails, for example because the publisher refused its citation request, is reported as `state: translator_failed`.
The result carries `httpStatus` when the refusal had one.
For a PDF save the Connector does not fall back to a webpage item, so nothing reaches Zotero, and the page session is cleared for a retry on the same tab.
Saves with `--allow-no-pdf` and toolbar clicks keep the upstream fallback to a webpage save.
A refusal with HTTP 403 or 429 usually affects the next papers from that publisher as well, so check access or wait before retrying.
Zotero retries a translator request refused with HTTP 429 up to ten times with growing delays, unless its `Retry-After` exceeds 64 seconds.
Such a save can take several minutes and outlast `--timeout`; recover it with `zotero-browser result`.

An exception after a save opened its tab is reported as `state: outcome_unknown`, and the tab stays open.
Whether anything reached Zotero is then not known, so inspect that tab and the library before retrying.
On an existing tab, an exception outside the bridge's own instructions is reported as "Browser save failed" instead.
Both results carry the exception's name and message as `cause`, with URLs cut to origin and path and at most 300 characters.
It is a hint for diagnosis rather than a stable value, and the whole exception stays in the Connector's error log in the browser.

On timeout the CLI reports a job ID and leaves that job running:

```sh
zotero-browser --json result JOB_ID --timeout 180
```

Do not submit another save to recover a lost response.
The broker claims jobs once; a disconnected or restarted extension does not replay an uncertain click.

Two safeguards keep one job from holding back every later one:

- **Lost claims**: When the reply that hands a job to the Connector is lost, the Connector never starts it and asks for work again.
  The broker then reports that job as `state: not_started`, and submitting it again is safe.
- **Job deadline**: The Connector waits at most 10 minutes for one job, which leaves room for publisher retries and for the user to pick items.
  A job that has not settled by then is reported as `state: outcome_unknown`, and its tab stays open.
  The save itself is not stopped and may still finish, so inspect the tab and Zotero before retrying.

Results are retained in memory until the broker exits, for the latest 1000 jobs.
Beyond that the broker drops the oldest finished job, first among those whose result a caller has read, and never an unfinished one.
Inspect Zotero before restarting or retrying an unresolved save.
Disable Browser CLI in Connector preferences and stop the broker when finished.

## Save receipts

The bridge calls `onZoteroButtonElementClick` and retains the existing translator fallback and browser attachment pipeline.
It waits for the save result and distinguishes stored attachments, linked attachments and failed downloads.
Group libraries use Zotero's current save destination, as with the toolbar.
An automated save requires desktop Zotero and does not fall back to an online personal library when desktop access fails.

The receipt carries a session ID and session-local item/attachment IDs, titles, MIME types and completion states.
These IDs are not database item keys, and a receipt does not certify the publisher version or completeness of a PDF.
A failure can occur after metadata was saved; inspect that result before retrying.

Claimed jobs are not replayed after a lost response or worker restart.
The extension retains a pending receipt until the same broker acknowledges it; the broker retains results only for its process lifetime.
After a broker restart the extension sets such a receipt aside as `browserBridgeLostReceipt` in its storage, which the command cannot read, so inspect Zotero for a save that was running then.
A receipt that the broker refuses, such as one for a job it has already closed, is set aside the same way instead of resent.

## Background tabs and responsibility boundaries

`zotero-browser open URL` and `zotero-browser save --url URL` create an inactive tab without focusing its window.
`--foreground` opens the URL in the active tab instead, and `focus` brings a tab and its window to the front later.
`--background` is still accepted and changes nothing, since it names the default.
This uses a running browser with its existing session; it is not headless execution and does not launch a browser process.

For an unattended save, add `--close-on-success` to a URL save that is not in the foreground.
Only a tab created by that very request can be closed, after a confirmed successful receipt.
Existing tabs (including a tab retained from an earlier open or failed save) are never automatically closed.
Failures, uncertain outcomes and tabs activated, pinned or navigated elsewhere during saving are retained.
Results expose `tab.createdByRequest`, and when cleanup is requested, `tab.closed` plus a `tab.closeReason` when retained.
A cleanup failure does not invalidate a successful save; do not repeat the save to retry cleanup.
Closing a tab follows storage confirmation, not independent verification of the paper's identity or completeness.

Use `zotero-browser focus --tab-id ID` explicitly when a retained tab needs user interaction, then resume saving with `--tab-id ID`.
`zotero-browser hide --tab-id ID` minimizes the window holding that tab, for a browser kept out of sight between such interactions.
The page stays loaded in the minimized window, so a later `focus` shows it as it was, including a challenge in progress.
The result reports the window's `windowState`, and `ok: false` if the window did not minimize.
Browsers can slow timers and rendering in minimized windows, which may delay detection on slow pages.

`zotero-browser close --tab-id ID` closes that tab, and `--window` closes the whole window holding it, reporting how many tabs it had.
Closing discards the page, including a challenge in progress, so close a retained tab only once its outcome is settled.
Closing the browser's last window, or the last tab in it, quits the browser; the result arrives first with `browserClosing: true`, and the window closes after it.
The broker then reports `connected: false`, and `zotero-browser launch` starts the profile again.
The Connector does not automatically focus failed tabs, solve CAPTCHAs, or control third-party challenge extensions.
Such extensions are optional browser-environment components; page readiness determines whether saving proceeds.

The Connector owns tab execution and conservative cleanup; the CLI/broker owns transport, job IDs and receipt recovery.
The caller owns duplicate checks, paper verification, retry limits and deciding when to notify the user or focus a tab.
`zotero-browser launch` starts a configured profile but does not manage it afterwards, and headless operation is not provided.
`zotero-browser reload` makes the Connector reload itself after reporting, which loads a rebuilt extension; restarting the browser can keep the old background code.

```sh
zotero-browser --json save --url https://doi.org/10.1002/pola.11083 --target L4 --close-on-success
zotero-browser --json focus --tab-id 42
zotero-browser --json save --tab-id 42 --target L4
zotero-browser --json hide --tab-id 42
zotero-browser --json close --tab-id 42
```

Use the actual target and tab IDs returned in your environment.
Update the Connector and zotero-browser together to use these options; older Connectors may ignore unsupported request fields.

## Batch acquisition

Run `zotero-browser batch URL1 URL2 ... --target TARGET_ID` for new publications after checking the intended library for duplicates.
The caller must omit existing items with missing PDFs when its policy is to report them; the batch command does not query the library or repair existing items.
The command saves sequentially in background tabs, with a default two-second interval between papers (`--interval`, 0.5–60 seconds).
Confirmed saves close eligible request-created tabs using the same conservative cleanup rules as `save`.
It never focuses tabs during the automatic pass.

Completed challenge/loading results, detected multiple-item selectors, translations with no items and jobs the Connector never started are collected in `deferred`; terminal partial-save failures are collected in `failed`.
After the pass, review the combined report and handle retained tabs together, using `focus` only when interaction is needed.
Do not resubmit a partial save before checking its items and attachments.
User-touched successful tabs remain open; the caller must not close them to force a completely empty success-tab list.

The JSON envelope's `data` contains `completed`, `deferred`, `failed`, `unattempted` and `stopped`.
Any incomplete batch returns `ok: false` and exit code 1 while preserving all outcomes.
A timeout or unknown save outcome stops new submissions and retains the original job ID for `zotero-browser result`.
A shared setup or destination failure also stops the pass rather than repeating it for every paper.
So does `translator_failed`, which has no desktop save and often means the publisher is refusing requests.
An unexpected prompt inside an already-running translator/download may therefore stop a batch: this is not cancellation or a guarantee of fully unattended execution.
The broker serializes commands, so a still-running save holds back `focus`/`inspect`, and after about 15 seconds `status` reports `connected: false` and new commands are refused until it ends.
Ask the user to visit that tab directly while recovering the original result.

A save that never settles ends for the bridge at the [job deadline](#results-and-retries) of 10 minutes.
Do not combine a second independent batch with an unresolved first batch on the same broker.
Update the Connector and zotero-browser together for batch preflight deferral.

## Explicit save destination

`zotero-browser save --url URL --destination TARGET_ID` and `zotero-browser batch URL1 URL2 --destination TARGET_ID`
use the Connector popup's native `updateSession` operation after saving and attachment processing finish.
Discover `L`/`C` desktop IDs with `zotero-browser targets`; these are not web API library IDs.
The initial selected library must also allow file saving: the item is initially created there,
then the same save session is moved to the requested library or collection, including its attachments.
Zotero's visible selection changes. This is not an atomic save directly to the destination.
`--target` remains an optional initial-selection guard; with batch `--destination`, it guards only
its first paper, since the operation changes selection itself. Without `--destination`, it guards every paper.
A batch requires at least one of these options.

Update zotero-browser, restart its broker and update the Connector together, then reload the extension.
The CLI checks destination support before submitting a save. A confirmed result contains
`destinationApplied: true` and `target` matching the requested destination.
Movement failure/uncertainty preserves the session receipt and tab and stops the batch; inspect Zotero before retrying.
A reused page session cannot be moved to a different destination by this command. The retained page popup
may still show its original destination; inspect Zotero and the returned receipt instead of using that popup to retry or move it.
Avoid editing the save popup while the automatic save/move is running.
PDF validation still applies after movement; inspect the actual final-library item and PDF for correct content.
The move uses native session identifiers, not a library search followed by a separate item move.

## Timing controls

- `zotero-browser batch --interval SECONDS` controls the gap after one paper's result and before the next submission. Default: 2 seconds; range: 0.5–60. It does not control page loading or translator detection. Individual `save` calls have no batch gap; callers pacing separate saves own their interval.
- `zotero-browser save|batch --ready-timeout SECONDS` controls page readiness polling. Default: 30 seconds; range: 0.5–120. A PDF save waits for an actual translator or PDF even after an empty detection callback. It proceeds immediately when ready. `open` and `save --allow-no-pdf` do not require a publication translator.
- `--timeout SECONDS` controls the CLI's wait for each job (default: 120). Choose a value larger than the readiness budget with enough time for PDF downloads. A client timeout does not cancel a running save; recover its job with `zotero-browser result`.

For example: `zotero-browser --json batch URL1 URL2 --destination TARGET_ID --interval 5 --ready-timeout 60 --timeout 180`.
These are per-invocation options, not persistent profile settings. Update the Connector and zotero-browser, then reload the Connector, for readiness waiting.
If detection expires with no translator, the result is `state: loading`, `waitingFor: translator`, and no write starts.
This may indicate slow detection or an unsupported page; it is not proof of a CAPTCHA or a need for human intervention.
After the automatic pass, inspect retained tabs and resume the same tab once only if a concrete condition has changed, such as a newly detected translator.

## Protocol and tests

Protocol version 2 uses signed JSON over `127.0.0.1`.
Each request carries an HMAC-SHA256 under the pairing token of its method, path, time, a fresh nonce and its body's SHA-256, never the token itself.
The broker refuses a bad signature, a time more than two minutes off, or a repeated nonce, and signs each authenticated response over the request's nonce and the response body.
The extension and the command act only on responses with that proof, so a process that takes over the port while the broker is down learns no token and can neither issue jobs nor fake results.
A file upload is accepted only when its content matches the signed digest.
The CLI submits `/jobs`, the extension claims work through `/poll` and acknowledges `/jobs/ID`.
A poll signed after the claiming one closes a running job as never started, since the extension polls only while holding no unreported job.
One broker pairs to one extension profile and serializes jobs.
The extension setting `browserBridge` is stored in local extension storage with `enabled`, `port`, `token` and a stable `client` ID.
Do not put pairing tokens in diagnostics.

Run the lightweight contract tests with `node --test test/browserBridge.unit.cjs`.
They also drive the Connector's polling loop against a fake broker and extension storage.
That covers claiming and reporting a job, resending an unacknowledged result, worker and broker restarts, and replies without the broker's proof.
It also covers a receipt the broker refuses and a job that reaches the deadline.
The normal build and existing browser suite remain available through the repository's build and test commands.

The broker and command tests run without a browser or a user's Zotero library:

```sh
PYTHONPATH=agent/src python3 -m unittest discover -s agent/tests
```

They exercise real loopback HTTP authentication, group-target request forwarding, single dispatch, result recovery, the connected state, token-file creation and batch pacing.
They also check that a later poll closes a claim that never reached the Connector, while a late copy of an older poll does not.
When a command, option or result field changes, update this document and the [zotero-browser skill](../agent/skills/zotero-browser/SKILL.md) in the same change.

For the full browser transport test, build first; `PYTHON` selects the interpreter that runs the broker from `agent/src`:

```sh
PYTHON=/path/to/python3 node test/browserBridge.integration.mjs
```

This starts an isolated Chromium profile, a cookie-protected fixture publisher, a mock Zotero endpoint and the actual broker.
It covers the Chromium build only; the Firefox build shares the bridge code but is not exercised by it.
It runs the real translator and attachment pipeline, checks the uploaded bytes and repeat-save behavior, and verifies a PDF failure after metadata creation.
It also checks empty translations, refused translator requests, translator fallback and the toolbar's unchanged behavior in those cases.
It reports a failed Zotero lookup after a save opened its tab as an unknown outcome with its cause, and saves that tab on retry.
It reads and searches a fixture page, fetches a cookie-bound supplementary file and refuses a landing page, holds a save on a challenge page found in the DOM, closes a tab and a window, and minimizes a window with `hide`.
Headless Chromium does not restore a minimized window on `focus`, so that is not checked, and `launch` is covered only by the command tests.
It does not write to your Zotero library.

The CI workflow runs the contract tests, the broker and command tests and the integration check on every push, before the upstream browser suite.
