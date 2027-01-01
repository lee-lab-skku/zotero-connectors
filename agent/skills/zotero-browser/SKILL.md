---
name: zotero-browser
description: Save publications into Zotero through a browser profile with a paired Zotero Connector fork and the `zotero-browser` command - open or reuse a publication tab, run the Connector's toolbar save with the browser's logins, translators and PDF download, batch new papers, move saves to a library or collection, and recover job results. Also reads a tab's citation metadata and supplementary-file links, downloads listed files, searches its text, and launches, hides or closes the browser profile's windows and tabs. Use when a paper or its PDF should be saved through the browser rather than fetched directly, or when `zotero-browser` reports bridge, pairing, CAPTCHA or receipt states.
---

# Saving to Zotero through the browser Connector

This skill covers `zotero-browser`, which runs the paired Connector's toolbar save in its browser profile and reports what was stored.
It explains the bridge prerequisites, single and batch saves, page readiness and human verification, and save destinations.
Searching the library, checking duplicates, reading attachments and editing items need a separate Zotero library tool, such as `zotero-cli`.
For every option of a command, run `zotero-browser COMMAND --help`.

Use the library tool around each save as follows:

- **Duplicates**: A browser save behaves like a toolbar click, so a reload or another tab can create a second item.
  Search the intended library first, and for an existing item inspect its attachments instead of saving it again.
- **Verification**: A save receipt shows only that the Connector stored something.
  Find the saved item, compare its DOI and title, and check that the main-text PDF is the requested paper.
- **Identifiers**: Session IDs, `connectorItemID` and `connectorAttachmentID` in a receipt are not Zotero item keys.

`zotero-browser` sends jobs through a local broker to a Connector that runs the save in its browser profile, with that profile's sign-ins.
The CLI never sees the browser's cookies and does not download the PDF itself.
The Connector opens tabs and closes them conservatively, and the broker carries jobs and keeps their results.
You own duplicate checks, verification, retry limits, and deciding when to involve the user.

## Checking the bridge

Confirm these prerequisites before dispatching any browser work:

- **Support**: `zotero-browser --help` must work, and the browser needs a Connector build with Browser CLI.
  Ordinary released Connectors do not implement it.
  After the Connector is rebuilt, `zotero-browser --json reload` loads the new build; restarting the browser may not.
- **Broker**: One `zotero-browser serve` process must be running.
  It belongs to the setup, which the user runs in a terminal or as a service, outside any agent session.
  When none is running, report that as a setup blocker, and start one only when the user asks.
  A broker started from an agent's session lasts only with that session's process, and a headless session may not end while it runs.
  Reuse the running broker rather than starting a competing one, and do not restart it while a save is unresolved.
- **Pairing**: The Connector is paired in its preferences under Advanced, Browser CLI, with the broker's port and token file contents.
  Never print the token.
- **Connection**: `zotero-browser --json status` must report `data.connected: true`.
  Check `data.lastPollAgeSeconds` and `data.runningJob` when available.
  If a job is running, recover it with `result` using its `id` before starting more work.
  Only its Connector can settle a running job, so if `result` leaves it running and `lastPollAgeSeconds` keeps growing, the browser may have exited.
  `launch` then starts an exited profile and leaves a running one alone, and the job settles once its Connector connects.
- **Launch** when disconnected with no outstanding work.
  Run `zotero-browser --json launch` to start the profile in `~/.config/zotero-browser/launch.json` and wait for its Connector.
  It minimizes a newly started window unless given `--foreground`.
  `launch` is the agent's own step for a running broker without its browser and does not start a broker.
- **Loopback**: Broker and browser must reach the same loopback port.
  From WSL with a Windows browser, check this first, and run the broker and CLI on Windows if it fails.
- **Options**: A non-default `--port` or `--token-file` must be passed to every related command.

A missing command or connection is a setup blocker, not evidence that a paper is unavailable.
Use the paired profile with the sign-ins the work needs, because a fresh profile has none.
`--url` opens a tab in the running browser but does not launch a browser; only `launch` does.

## Saving one paper

A typical single save checks the bridge, then saves in a background tab:

```bash
zotero-browser --json status
zotero-browser --json targets
zotero-browser --json save --url https://doi.org/10.1038/s41586-021-03819-2 --target L4 --close-on-success
zotero-browser --json inspect --tab-id 42
zotero-browser --json focus --tab-id 42
zotero-browser --json save --tab-id 42 --target L4
zotero-browser --json result JOB_ID --timeout 180
```

Use the IDs the commands return; `L4` and `42` are examples.
The flags and results behave as follows:

- **Target guard**: `--target` requires that target to be selected in Zotero already; it does not select it, and omitting it saves to the current selection.
  `L` and `C` IDs come from `zotero-browser targets` and are Connector desktop IDs, not web API library IDs or item keys.
- **Library queries**: The Connector's selection does not change the library that a library tool queries.
  Make sure duplicate checks and verification query the intended library.
- **Tab cleanup**: `--close-on-success` closes only the background tab that this request created, after a confirmed save.
  Failures, uncertain outcomes, tabs the user touched, and tabs saved with `--tab-id` stay open; `tab.closed` and `tab.closeReason` say which.
- **Retained tabs**: After a failure that saved nothing, inspect the retained tab, `focus` it only when the user must act, and resume with `--tab-id`.
  Do not open another copy of the URL.
- **PDF requirement**: A save fails unless a stored PDF is confirmed for each returned item; `--allow-no-pdf` permits an intended metadata-only save.
  A failed save can still have created metadata, and its receipt stays under `data`.
  Saving the same tab again only reopens that session (`sessionReused: true`) and saves nothing new.
  To retry, delete that item with the library tool, `close` the tab, and save the URL again with `--url`, which starts a new session.
- **PDFs from resolvers**: `fromResolver: true` on an attachment means that the browser stored no main PDF and Zotero fetched this one from an open-access or custom source.
  The save is complete, and the file can be the publisher's version or a manuscript that serves as well.
  Read its first pages to tell which, because the title can be wrong or leave the version unknown.
  Unless it is clearly the publisher's version, say which version it is and let the user decide whether it suffices.
  The tab stays open, so `fetch --pdf` can download the publisher's PDF if it is wanted and access is restored there.
  A receipt without the field comes from an older Connector and leaves the route unknown.
- **Reused sessions**: `sessionReused: true` means the Connector reopened this page's earlier save session, as a second toolbar click does.
  Nothing new was saved, and the receipt is that earlier session's.
- **Translators**: `translator` names the translator that produced the items.
  `translatorFallback: true` means an earlier translator failed first, so check the item's metadata closely.
- **Timeouts**: A CLI timeout does not cancel the job.
  Recover its outcome with `zotero-browser result JOB_ID` and never submit a second save for it.
  A translator request refused with HTTP 429 is retried with backoff for up to several minutes, which commonly outlasts `--timeout`.
  The broker keeps results only while it runs.
- **Serialized jobs**: The broker runs one job at a time, so other commands wait behind a running save.
  Once that save has run about 15 seconds, `status` reports `connected: false` and new commands are refused until it ends.
  Ask the user to visit that tab directly meanwhile.
  For saves, the Connector gives up waiting after 10 minutes and reports `outcome_unknown`, though the save may still finish.

`open URL` and `save --url` open their tab in the background, without focusing the window.
`--foreground` opens it in the active tab instead; to show a tab to the user later, use `focus`.
`--close-on-success` needs a Connector build that supports it; older builds ignore it.

## Waiting for pages and human verification

Each save first waits for the page and its translator, up to `--ready-timeout` seconds (default 30, range 0.5 to 120).
A PDF save waits for an actual translator or PDF and proceeds as soon as one is ready.
`--timeout` (default 120) is the CLI's wait for the whole job, so set it above the readiness budget with time left for the download.
For example, `--ready-timeout 60 --timeout 180` suits slow publishers; both apply only to that invocation.

These states create no item:

- **`state: loading`**: The page was not ready in time, which may mean a slow or unsupported page.
  `waitingFor: translator` marks a loaded page without a detected translator, and `tab.url: null` a page that had not loaded at all.
  It is not evidence of a CAPTCHA or of a need for user action; inspect the same tab later.
- **`state: needs_user_action`**: The title is a challenge page's own, such as "Just a moment...", or the page shows a Cloudflare interstitial.
  Challenge words inside a longer title and visible CAPTCHA widgets count only where no translator or PDF was detected.
  `tab.challengeMarkers` names the widgets; this is a heuristic, not a diagnosis of access rights.
- **`state: no_items`**: The save started, but the translator returned no items, so nothing reached Zotero.
  The page may not have finished filling in; `inspect` the same tab and save it again with `--tab-id` once it has settled.
- **`state: not_started`**: The Connector never received the job, for example because a reply was lost, so it did nothing.
  Submitting the same request again is safe.
- **`state: translator_failed`**: The translator failed, and a PDF save does not fall back to a webpage item, so nothing reached Zotero.
  With `httpStatus` 403 or 429 the publisher refused the request, often for the next papers too.
  Stop saving from that publisher, check access or wait, then retry the same tab with `--tab-id`.

`state: outcome_unknown` is different: an exception followed the opening of the tab, or the job passed the 10-minute deadline, so whether anything was saved is not known.
Inspect the retained tab and the library before any retry.
`cause` gives the exception's message as a hint, also beside a "Browser save failed" error on an existing tab.

If a CAPTCHA is visibly in progress or reported as active, defer that tab and do not save it or include it in a batch.
A helper starting work, an enabled save button, a detected translator, or `inspect` reporting `ready` does not show that the challenge cleared.
Confirm clearance from the page itself or from the user, then inspect and resume the same tab; a fixed delay is not confirmation.
The tool does not solve CAPTCHAs, and CAPTCHA extensions are optional parts of the browser environment.

## Showing, hiding and closing tabs

Handle the browser's windows and tabs with these commands:

- **Showing**: `focus --tab-id ID` brings a tab and its window to the front, for the user to act on.
- **Hiding**: `hide --tab-id ID` minimizes the window again once the user is done.
- **Unresponsive tabs**: `waitingFor: tab` means the tab was frozen, discarded or slow to answer a page check.
  No save started for that request.
  Continue with other tabs, then use `focus` when appropriate and inspect the same tab before retrying.
- **Closing**: `close --tab-id ID` closes a tab, and `--window` closes the whole window holding it.
  Close only tabs this work opened or the user asked to close, after their outcome is settled, because closing discards the page.
  Closing the last window quits the browser after the result arrives with `browserClosing: true`; `launch` starts it again.

## Reading a publication page

`zotero-browser --json read --tab-id ID` reports what an open tab's top frame says about the paper, with the browser's session:

- **Bibliographic fields**: `citation` holds the `citation_*` meta values by name, and `doi` and `pdf` are taken from them.
- **Supplementary candidates**: `supplementary` lists links to other documents whose text or path looks like a supplementary file, with their text.
- **Challenge widgets**: `challengeMarkers` names Cloudflare, reCAPTCHA or hCaptcha widgets present in the page.

Returned URLs lose their query strings, and `hasQuery: true` marks one that did, so it cannot be fetched as returned.
Use `read` where direct requests to the publisher are refused, and keep its limits in mind:

- **Candidates only**: A link can match by its words alone, and a collapsed panel that loads on demand yields none.
  Do not conclude that a paper has no supplementary files from an empty list; check the page or ask the user.
- **No waiting**: `read` reads the page as it is; if `tab.state` is `loading`, read it again later.
- **Correction notices**: A page can link a correction or republication notice of the article.
  The files on that notice's own page are not supplementary files of the article.
- **Nothing else**: It returns no body text and does not click, download or attach anything.

`zotero-browser --json find --tab-id ID TEXT` counts a phrase in the tab's text, including collapsed panels, and returns up to ten short excerpts.
Use it to look for mentions such as "Movie S1" before judging that a supplementary item is missing.
Its `links` are the page's links whose text or path holds the phrase, which reaches files that `read` did not list.
It matches substrings in the top frame only, and unlike `read` it returns page text, so use it on publication tabs only.

To download a file, use the paired browser with an updated broker and reloaded Connector.
Check the publisher's description against `data.result.page.supplementary` or the links from `find`.
The index is resolved again at download time, so verify the returned source and file before a separate attachment step.

```bash
zotero-browser --json read --tab-id 42
zotero-browser --json fetch --tab-id 42 --candidate 0
```

The steps come with these conditions:

- **Choosing**: `--candidate N` is the index in `read`'s `supplementary` list, from 0; `--pdf` takes the page's PDF.
  For a file that only `find` shows, `--find TEXT --candidate N` takes entry `N` of the `links` that `find TEXT` returned.
  Pass `--out DIR` to put the file into a folder of your own.
- **Index document**: The main supplementary document often lists the other materials, such as the videos with their captions.
  Fetch it and compare its list with the candidates before judging the list complete, also when that document will not be attached.
  Check first that the item lacks this file, and that the candidate is supplementary material rather than, say, an author manuscript.
- **Formats** include archives, videos, source code and unfamiliar data even without a reliable media type.
  The Connector rejects recognizable pages and common executables, but a successful transfer alone cannot establish safety.
  Never execute or automatically unpack downloaded files.
- **Large files** stream without a fixed size limit.
  Check disk space and raise `--timeout` for slow transfers.
  After a timeout use `result JOB_ID` to recover the broker's file, even if the original command specified `--out`.
  If `--out` fails with `browser_output_failed`, check `data.result.file.path` and the destination for a complete copy before downloading again.
- **Attachment** depends on the request and the library's policy.
  Leave unrequested videos alone and follow the library's procedure for requested ones.
  For a verified document, use `zotero-cli attach ITEM_KEY --file PATH` with `data.result.file.path`.
  Use `file.sha256` to compare contents and delete the local copy when finished.

What you learn about one publisher's pages goes into publisher notes, kept in a store outside the repository that the tools never read.
Read a host's note as a hint before working on its pages, and record what the next agent would otherwise rediscover, as [Publisher notes](references/publisher-notes.md) describes.

## Saving a batch

For several new publications, check each against the intended library first, then save the remaining URLs in one batch:

```bash
zotero-browser --json batch URL1 URL2 URL3 --target L4 --interval 5 --ready-timeout 60 --timeout 180
```

A batch needs `--target` or `--destination` and distinct URLs.
It does not query the library or repair existing items.
It saves one paper at a time in background tabs with close-on-success, and never focuses a tab.
`--interval` sets the gap after each result before the next submission (default 2 seconds, range 0.5 to 60).
Separate `save` calls have no gap, so pace them yourself.

The report under `data` replaces the single-job `data.result` with these lists:

- **`completed`**: Confirmed saves.
- **`from_resolver`**: Confirmed saves whose PDF Zotero's resolvers supplied; check each version as for a single save, then `close` its tab.
  Leave a tab whose `tab.closeReason` is `tab_changed_or_activated` open, because the user touched it.
- **`deferred`**: Tabs left loading, needing user action or with no translated items, and jobs never started; handle them together after the pass, using `focus` only when the user must act.
- **`failed`**: Errors, including partial saves that need inspection before any retry.
- **`unattempted`**: URLs not submitted because the pass stopped.

A timeout, a lost connection, a failed destination or target check, or a failure with no confirmed desktop save sets `stopped` and ends the pass.
Any incomplete batch returns `ok: false` with exit code 1 and keeps every outcome.
A prompt inside an already running save can still stop a batch, because deferral happens only before a save starts.
Do not start another batch on the same broker while one is unresolved, and do not close successful tabs the user touched.

## Moving saves to a destination

`--destination` on `save` or `batch` moves the finished save session to an `L` or `C` target, as the Connector popup does.
The item is first created in the currently selected library, which must allow file saving, and then moved with its attachments.
The move is not atomic, and it changes Zotero's visible selection.
With batch `--destination`, `--target` guards only the first paper; without it, `--target` guards every paper.

A confirmed move returns `destinationApplied: true` and a `target` equal to the destination; anything else is reported as a failure.
A failed or uncertain move keeps the receipt and tab and stops a batch, so inspect Zotero before retrying.
A reused page session cannot be moved to a different destination, and its popup may still show the original one.
Do not retry or move from that popup, and do not edit the popup while a save is moving.
Destinations and non-default `--ready-timeout` values need an updated Connector, which the CLI checks before saving.
