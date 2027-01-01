# Saving through the Browser CLI

This reference covers saving publications through the Browser CLI, for agents and developers who call `zotero-browser save` and `batch`.
It covers where a save goes, the checks before a save and the waits it uses, and the results, receipts and retries that follow.
It also covers the tabs a save closes and batches of several papers.

## Save target and destination

A save goes to the library or collection selected in Zotero, and two options act on it:

- **`--target`**: A guard that requires that target to be selected in Zotero before starting the save.
  It does not silently change Zotero's destination, and omitting it uses the currently selected target, like clicking the toolbar button.
- **`--destination`**: A move of the finished save session to another library or collection.
  It uses the Connector popup's native `updateSession` operation after saving and attachment processing finish.

Both take Connector `L`/`C` IDs, which `zotero-browser targets` lists.
They are desktop tree IDs, not web API group IDs, library IDs or item keys.
Group saves use the same selected-target path as manual saves; no personal-library search is used to infer success.

With `--destination`, the initial selected library must also allow file saving: the item is initially created there, then the same save session is moved to the requested library or collection, including its attachments.
Zotero's visible selection changes.
This is not an atomic save directly to the destination.

In a batch, the papers that `--target` guards depend on `--destination`:

- **With batch `--destination`**: `--target` guards only the first paper, since the move changes the selection itself.
- **Without `--destination`**: `--target` guards every paper.

A batch requires at least one of `--target` and `--destination`.

Update zotero-browser, restart its broker and update the Connector together, then reload the extension.
The CLI checks destination support before submitting a save.
A confirmed result contains `destinationApplied: true` and `target` matching the requested destination.

These rules apply around the move:

- **Failed or uncertain move**: Movement failure/uncertainty preserves the session receipt and tab and stops the batch; inspect Zotero before retrying.
- **Reused page session**: A reused page session cannot be moved to a different destination by this command.
  The retained page popup may still show its original destination; inspect Zotero and the returned receipt instead of using that popup to retry or move it.
- **Running save**: Avoid editing the save popup while the automatic save/move is running.
- **PDF validation**: PDF validation still applies after movement; inspect the actual final-library item and PDF for correct content.

The move uses native session identifiers, not a library search followed by a separate item move.

## Login and publisher checks

The paired browser must already be running; `--url` opens the tab for you but does not launch the browser process.
`zotero-browser launch` starts a configured profile, as [Launching the browser profile](setup.md#launching-the-browser-profile) describes.
`zotero-browser open URL` opens a page without saving, and `zotero-browser inspect --tab-id ID` reports its current title, detection state and available translators.
The Connector waits up to 30 seconds for page detection.

These pre-save states create no item:

- **`state: needs_user_action`**: A title that is only a challenge page's own, such as "Just a moment..." or "Access Denied", or a Cloudflare interstitial in the page.
  Challenge words within a longer title, such as "CAPTCHA" or "security check", count only where no translator or PDF was detected.
  A visible Turnstile, reCAPTCHA or hCaptcha widget likewise counts only where no translator or PDF was detected, so an article about CAPTCHAs saves normally.
  `tab.challengeMarkers` names the visible widgets, also when one sits beside a translator, as in a login form on an article page.
- **`state: loading`** means page detection did not finish within the wait or a page check could not complete.
  With `waitingFor: tab`, the [tab was unresponsive](pages.md#unresponsive-tabs) and the save stopped before the toolbar action.
  A tab whose first page had not loaded at all reports `url: null`.

They are observations based on page state, not a diagnosis of subscription rights or the challenge provider.

These rules apply to human verification, sign-ins and publisher challenges:

- **Active CAPTCHA**: If a CAPTCHA is visibly in progress or reported as active, defer that tab instead of starting or resubmitting a save.
  A helper beginning verification, an enabled save button, a detected translator or `inspect` reporting `ready` is insufficient to establish clearance: detection by title and known widgets can miss a challenge drawn some other way.
  Confirm that verification has finished from the page or the user, then inspect and resume the same tab.
- **Login or verification prompt**: Complete any login or human-verification prompt in the paired browser, then retry `zotero-browser save --tab-id ID` on that same tab.
  The tool does not solve CAPTCHAs and does not import another browser profile's login session.
- **Challenge after metadata**: A publisher can also challenge a PDF request after metadata is created; those results may contain a partial save receipt and require inspecting the Connector's visible prompt.
  Saving that tab again reopens its session without saving anything new, so delete the partial item, close the tab and save the URL again.
- **Other profiles**: Do not treat one profile's failure as proof that another profile, with its own sign-ins, cannot download the paper.

## Timing controls

- **`zotero-browser batch --interval SECONDS`**: Controls the gap after one paper's result and before the next submission.
  Default: 2 seconds; range: 0.5&ndash;60.
  It does not control page loading or translator detection.
  Individual `save` calls have no batch gap; callers pacing separate saves own their interval.
- **`zotero-browser save|batch --ready-timeout SECONDS`**: Controls page readiness polling.
  Default: 30 seconds; range: 0.5&ndash;120.
  A PDF save waits for an actual translator or PDF even after an empty detection callback.
  It proceeds immediately when ready.
  `open` and `save --allow-no-pdf` do not require a publication translator.
- **`--timeout SECONDS`**: Controls the CLI's wait for each job (default: 120).
  Choose a value larger than the readiness budget with enough time for PDF downloads.
  A client timeout does not cancel a running save; recover its job with `zotero-browser result`.

For example: `zotero-browser --json batch URL1 URL2 --destination TARGET_ID --interval 5 --ready-timeout 60 --timeout 180`.
These are per-invocation options, not persistent profile settings.
Update the Connector and zotero-browser, then reload the Connector, for readiness waiting.

If detection expires with no translator, the result is `state: loading`, `waitingFor: translator`, and no write starts.
This may indicate slow detection or an unsupported page; it is not proof of a CAPTCHA or a need for human intervention.
After the automatic pass, inspect retained tabs.
Then resume the same tab once only if a concrete condition has changed, such as a newly detected translator.

## Results and retries

A save waits for the Connector's translator and attachment-saving operations.
By default it fails if a stored PDF was not confirmed for each returned item.
Use `--allow-no-pdf` when a metadata-only or webpage save is intentional.
Metadata can already have been created when PDF acquisition fails; failures retain the save receipt under `data` in JSON output.

Receipts include the save `sessionID`, selected target/library, translated item titles and attachment completion states.
These parts of a receipt need care when reading it:

- **`translator`**: `translator` names the translator that produced the items, and `translatorFallback: true` means an earlier translator failed before it.
  With `--allow-no-pdf`, a failed translator can fall back to a webpage item, and `translator` then still names the failed translator, so check the item type.
  A later translator, such as Embedded Metadata after a site translator, can save different metadata, so verify the item.
- **Item and attachment IDs**: `connectorItemID` and `connectorAttachmentID` are session-local IDs, **not Zotero item keys**.
- **Stored PDF**: A stored PDF receipt confirms the Connector's storage operation, not that the file is the complete publisher version.
- **`fromResolver`**: `true` on an attachment means that the browser stored no main PDF and Zotero fetched this file through its open-access or custom resolvers.
  The file can be the publisher's version or a manuscript, and either may serve the purpose, so read it to tell which.
  Its title does not settle that: "Full Text" also covers an unknown version, and a publisher's PDF has arrived as "Submitted Version".
  A receipt without the field comes from an older Connector and leaves the route unknown.

Use the existing library tools to inspect the resulting item and read the correct full-text attachment, especially when supplementary PDFs are present.

`zotero-browser save` preserves toolbar behavior: repeating a save in the same page session reopens its result, while a reload or another tab may create another item.
Receipts state this with `sessionReused`; a reused receipt belongs to the earlier save, and nothing new was saved.
A translation that returns no items is the exception, which the toolbar and a CLI save handle differently:

- **Toolbar**: The toolbar completes it as an empty save and reopens that empty result on the next click.
- **CLI save**: A CLI save instead stops before writing to Zotero and reports `state: no_items`, with no `desktopSaved` receipt.
  It also clears the page session, so `save --tab-id` on the same tab translates again once the page has settled.
  A CLI save on a page whose earlier toolbar save had no items likewise translates again instead of reopening that session.

Check the library for duplicates before a new save.

A translator that fails, for example because the publisher refused its citation request, is reported as `state: translator_failed`.
The result carries `httpStatus` when the refusal had one.
For a PDF save the Connector does not fall back to a webpage item, so nothing reaches Zotero.
The page session of such a save is cleared for a retry on the same tab.
Saves with `--allow-no-pdf` and toolbar clicks keep the upstream fallback to a webpage save.

A refusal with HTTP 403 or 429 usually affects the next papers from that publisher as well, so check access or wait before retrying.
Zotero retries a translator request refused with HTTP 429 up to ten times with growing delays, unless its `Retry-After` exceeds 64 seconds.
Such a save can take several minutes and outlast `--timeout`; recover it with `zotero-browser result`.

An exception after a save opened its tab is reported as `state: outcome_unknown`, and the tab stays open.
Whether anything reached Zotero is then not known, so inspect that tab and the library before retrying.
On an existing tab, an exception outside the bridge's own instructions is reported as "Browser save failed" instead.
Both results carry the exception's name and message as `cause`, with URLs cut to origin and path and at most 300 characters.
It is a hint for diagnosis rather than a stable value, and the whole exception stays in the Connector's error log in the browser.

On timeout the CLI leaves the job running, and its error message names the job ID and the command that recovers it:

```sh
zotero-browser --json result JOB_ID --timeout 180
```

If the job is still running when that wait ends, `result` reports the same error again.
Keep the job ID because [status](../browser-cli.md#checking-the-connection) identifies only the currently claimed job.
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
After a broker restart the extension sets such a receipt aside as `browserBridgeLostReceipt` in its storage, which the command cannot read.
So inspect Zotero for a save that was running at that restart.
A receipt that the broker refuses, such as one for a job it has already closed, is set aside the same way instead of resent.

## Closing tabs after a save

For an unattended save, add `--close-on-success` to a URL save that is not in the foreground.
These rules decide which tabs the option closes:

- Only a tab created by that very request can be closed, after a confirmed successful receipt.
- Existing tabs (including a tab retained from an earlier open or failed save) are never automatically closed.
- Failures, uncertain outcomes and tabs activated, pinned or navigated elsewhere during saving are retained.
- A save whose PDF came from Zotero's resolvers keeps its tab, with `tab.closeReason: pdf_from_resolver`, because the page can still give the publisher's PDF.
  A tab that was also activated, pinned or navigated elsewhere reports `tab_changed_or_activated` instead.

Results expose `tab.createdByRequest`, and when cleanup is requested, `tab.closed` plus a `tab.closeReason` when retained.
A cleanup failure does not invalidate a successful save; do not repeat the save to retry cleanup.
Closing a tab follows storage confirmation, not independent verification of the paper's identity or completeness.

## Batch acquisition

Run `zotero-browser batch URL1 URL2 ... --target TARGET_ID` for new publications after checking the intended library for duplicates.
The caller must omit existing items with missing PDFs when its policy is to report them; the batch command does not query the library or repair existing items.

The command saves sequentially in background tabs, with a default two-second interval between papers (`--interval`, 0.5–60 seconds).
Confirmed saves close eligible request-created tabs using the same conservative cleanup rules as `save`.
It never focuses tabs during the automatic pass.

The JSON envelope's `data` sorts the papers into these lists, and `stopped: true` marks a pass that ended early:

- **`completed`**: Confirmed saves.
- **`from_resolver`**: Confirmed saves whose PDF came from [Zotero's resolvers](#results-and-retries), with their tabs left open.
- **`deferred`**: Completed challenge/loading results, detected multiple-item selectors, translations with no items and jobs the Connector never started.
- **`failed`**: Errors, terminal partial-save failures and `translator_failed` results.
- **`unattempted`**: The URLs that a stopped pass never submitted.

Each entry of every list but `unattempted` gives the paper's URL with its `job_id` and `result`, or the `error` that ended it.
Any incomplete batch returns `ok: false` and exit code 1 while preserving all outcomes.
Papers under `from_resolver` count as saved and do not make a batch incomplete.

After the pass, review the combined report and handle retained tabs together, using `focus` only when interaction is needed:

- **Several items**: A page with several items is deferred with `state: needs_user_action` before any save starts.
  Save it alone with `save --tab-id ID` and `focus` the tab, so that the user picks its items in the Connector within the [job deadline](#results-and-retries).
- **PDFs from resolvers**: Read each PDF under `from_resolver` to tell its version, and close the tab once that is settled.
  Leave a tab whose `tab.closeReason` is `tab_changed_or_activated` open, because a person used it.
  If the publisher's version is wanted instead, restore access in the tab and download it with [`fetch --pdf`](pages.md#fetching-supplementary-files).
  Do not save the paper again, which reopens the same session or creates a second item.
- **Partial saves**: Do not resubmit a partial save before checking its items and attachments.
- **Unattempted papers**: Once the cause of the stop is resolved, check the `unattempted` URLs against the library again and submit them in a new batch.
- **Successful tabs**: User-touched successful tabs remain open; the caller must not close them to force a completely empty success-tab list.

Outcomes that stop the pass include these:

- A timeout or unknown save outcome stops new submissions and retains the original job ID for `zotero-browser result`.
- A shared setup or destination failure stops the pass rather than repeating it for every paper.
- A `translator_failed` result stops the pass; it has no desktop save and often means the publisher is refusing requests.

An unexpected prompt inside an already-running translator/download may therefore stop a batch: this is not cancellation or a guarantee of fully unattended execution.
The broker serializes commands, so a still-running save holds back `focus`/`inspect`, and after about 15 seconds `status` reports `connected: false` and new commands are refused until it ends.
Ask the user to visit that tab directly while recovering the original result.

A save that never settles ends for the bridge at the [job deadline](#results-and-retries) of 10 minutes.
Do not start a second batch on the same broker until every job of the first has a settled result.
A batch defers pages before saving them only with a Connector from the same commit as zotero-browser, so update the two together.
