# Working with pages and tabs

This reference covers the commands that work with publication pages and their tabs, for agents and developers.
It covers opening, showing, hiding and closing tabs and windows, and reading, searching and fetching from a page.
`read`, `find`, `hide` and `close` need a Connector from the same commit; an older one answers them with a generic "Browser save failed" error, although nothing was saved.

## Opening, showing and hiding tabs

`zotero-browser open URL` and `zotero-browser save --url URL` create an inactive tab without focusing its window.
`--foreground` opens the URL in the active tab instead, and `focus` brings a tab and its window to the front later.
`--background` is still accepted and changes nothing, since it names the default.
This uses a running browser with its existing session; it is not headless execution and does not launch a browser process.

Use `zotero-browser focus --tab-id ID` explicitly when a retained tab needs user interaction, then resume saving with `--tab-id ID`.
`zotero-browser hide --tab-id ID` minimizes the window holding that tab, for a browser kept out of sight between such interactions.
Minimizing leaves the tab open, but the browser may later freeze it or discard its contents.
The result reports the window's `windowState`, and `ok: false` if the window did not minimize.
Browsers can slow timers and rendering in minimized windows, which may delay detection on slow pages.

## Unresponsive tabs

A frozen or discarded tab can prevent a page script from running.
If the browser reports either condition or a script fails to respond within five seconds, the command fails.
The job result under `data.result` reports `state: loading` and `waitingFor: tab`.
The Connector leaves the tab in place and continues serving other jobs.

`open URL` and `save --url` wait longer on the tab they have just opened, whose page can be too busy to answer while it loads or navigates on.
An unanswered script there counts as a page that is not ready yet.
The command then fails this way only when the readiness wait ends, which is 30 seconds unless a save sets [`--ready-timeout`](saving.md#timing-controls).
A tab that the browser reports as frozen or discarded still fails at once.

When appropriate, use `focus` on the returned tab ID, then inspect the page again.
A discarded tab may reload, so verify its contents before selecting a file or saving.

## Closing tabs and windows

`zotero-browser close --tab-id ID` closes that tab, and `--window` closes the whole window holding it, reporting how many tabs it had.
Closing discards the page, including a challenge in progress, so close a retained tab only once its outcome is settled.
Closing the browser's last window, or the last tab in it, quits the browser; the result arrives first with `browserClosing: true`, and the window closes after it.
The broker then reports `connected: false`, and `zotero-browser launch` starts the profile again.

The Connector does not automatically focus failed tabs, solve CAPTCHAs, or control third-party challenge extensions.
Such extensions are optional browser-environment components; page readiness determines whether saving proceeds.

```sh
zotero-browser --json save --url https://doi.org/10.1002/pola.11083 --target L4 --close-on-success
zotero-browser --json focus --tab-id 42
zotero-browser --json save --tab-id 42 --target L4
zotero-browser --json hide --tab-id 42
zotero-browser --json close --tab-id 42
```

Use the actual target and tab IDs returned in your environment.
Update the Connector and zotero-browser together to use `--foreground`, `--close-on-success`, `focus`, `hide` and `close`; older Connectors may ignore unsupported request fields.

## Reading publication pages

`zotero-browser read --tab-id ID` reports bibliographic fields of an open tab's top frame, read from its DOM with the browser's session:

- **`citation`**: Values of `citation_*`, `dc.identifier*` and `prism.doi` meta tags, by lower-case name.
- **`doi`**: The first DOI found in `citation_doi`, `prism.doi` or `dc.identifier*`, or `null`.
- **`pdf`**: The `citation_pdf_url`, or `null`.
- **`supplementary`**: Links to other documents whose text or path uses words publishers give supplementary files, such as "Supporting Information", `-sup-0001-`, `suppl_file`, `suppdata` or `mmc1`.
  Springer Nature's `_MOESM1_` file names, PLOS file DOIs ending in `.s001`, and MDPI's article path plus `/s1` also match, whatever the link text.
  MDPI's path takes the volume form `/2073-4360/12/4/875/s1` or the DOI form `/article/10.3390/polym14132708/s1`.
- **`challengeMarkers`**: Names of visible challenge widgets in the page, or of a Cloudflare interstitial: `cloudflare`, which also names a Turnstile widget, `recaptcha` or `hcaptcha`.

Each returned URL keeps only its origin and path, as tab listings do, because query strings can carry publisher access tokens.
`hasQuery: true` marks a URL that was shortened, which can then no longer be fetched as returned.
A name keeps at most 50 values, the report at most 400 meta values and 50 links, and each text at most 300 characters; `truncated: true` says a limit was reached.

The collector returns nothing else from the page: no body text, form values, storage or cookies.
So a wrong tab ID, even of a mail or banking tab, exposes at most such meta tags and matching links.

Supplementary candidates are a pattern match, not a verdict: a collapsed panel that loads its links on demand yields none.
An unrelated link can also match, such as an author manuscript stored under the publisher's supplement path.
Compare them with the page itself before concluding that a paper has no supplementary files.

`read` works within these limits:

- **Page state**: `read` neither waits for the page nor clicks anything; its `tab.state` says whether the page was still loading.
- **Protected pages**: A browser PDF viewer or a page the browser protects from extensions fails with an error.

## Searching page text

`zotero-browser find --tab-id ID TEXT` counts a phrase in an open tab's text and returns short excerpts around it.
It helps check whether a page mentions a supplementary item, such as "Movie S1", before concluding that the item is missing.
It also returns the page's links whose text or path holds the phrase, which `fetch --find` can download.
Its matching, scope, results and links are as follows:

- **Matching**: The phrase is 2 to 100 characters, matched without regard to case or runs of whitespace, as a substring rather than a word.
- **Scope**: The top frame's text, including collapsed panels and other hidden elements, but not scripts, styles, frames or shadow DOM.
- **Result**: `count` up to 1000, and at most ten `excerpts` of about 80 characters on each side of a match; `truncated: true` says not every match has an excerpt.
- **Links**: `links` holds at most ten links to other documents whose text or path holds the phrase.
  Each has its text and its URL without the query string.
  `linksTruncated: true` says the page has more, so a narrower phrase is needed to reach them.

Unlike `read`, `find` returns page text, limited to the neighbourhood of the caller's phrase, and any link that holds the phrase.
Use it on publication tabs; in a profile that also holds personal tabs, a wrong tab ID could reveal text around the phrase and such links.

## Fetching supplementary files

`zotero-browser fetch --tab-id ID --candidate N` downloads the file behind entry `N`, counted from 0, of the tab's `read` supplementary list.
`--pdf` downloads the page's `citation_pdf_url` instead.
With `--find TEXT`, `--candidate N` counts in the `links` that `find TEXT` returns for the tab, which reaches a file that the pattern of `read` does not know.
The caller supplies an index, never a URL.
Someone with the pairing token can still open a page with arbitrary links, so keep the token private.

`fetch` reads the page again and downloads the full link, so an entry with `hasQuery: true` can still be fetched.
Its index therefore counts in the list as the page holds it when `fetch` runs.

Check the publisher's description before choosing a candidate, including links to other hosts.
The browser sends its own cookies and gives another site only the page's origin as referrer.
It never opens a bot-protection window for this download.
Update the command, broker and extension together for streaming downloads and reload the extension.
The Connector handles responses as follows.

- **Supplementary files** can include videos, archives, source code and unfamiliar formats.
  The server's media type helps identify a file and may be missing or wrong.
  A citation download with `--pdf` must start with `%PDF-`.
- **Refusals** include empty and partial responses, HTTP errors and recognizable HTML, sign-in and error pages.
  The Connector reports the HTTP status when a server refuses the download.
  It also rejects common executable signatures and names associated with executables, installers and shortcuts.
  These checks can miss a misleading response or reject legitimate data.
- **Handling** leaves the bytes untouched.
  The command never runs, extracts or attaches a download.
  Check its content before using a separate library tool to attach it, and follow the library's policy for videos.

The browser streams the file through the broker without a fixed file size limit.
Allow enough free space for the download in the broker's folder and for a copy if `--out` crosses filesystems.
The Connector stops after two minutes without a chunk acknowledgement.
For a slow transfer, increase `--timeout` or use `zotero-browser result JOB_ID` after a CLI timeout.
The broker keeps working after the CLI stops waiting, so a late file stays in its folder even with `--out`.

Once the download succeeds, the receipt identifies the file even if a later move fails.

- **Receipt** fields in `data.result.file` give the path, name, size in bytes, SHA-256 and content type.
  `data.result.source` omits the query and fragment.
- **Storage** defaults to a private file under `~/.cache/zotero-browser/files` or `serve --file-dir`.
  `--out DIR` moves it to an existing directory and adds a number on a name collision.
- **Move failure** makes the command exit with status 1 and report the broker's file path.
  In JSON, `error.code` is `browser_output_failed` and `data` retains the successful download receipt.
  Check both locations before moving the file yourself, since the destination copy may already be complete.

The name comes from a filename in the link text or URL path, sanitized for local storage.
Fallback names include `article.pdf` for the citation PDF and `supplementary.bin` for unknown types.
Delete the file when finished.
[The design](../design.md#reading-pages-through-the-browser) explains the limits of page selection and attachment.
