# Design of the agent connection

This document explains how this fork connects agents to the Zotero Connector and why it works as it does.
It is for contributors who change the extension's bridge, the `zotero-browser` command or its skill.
It covers what the fork adds, the reuse of the Connector, packaging, the division of responsibilities, and reading pages through the browser.
It also covers the browser environment that agents use and how saves keep uncertain outcomes recoverable.
[Browser CLI](browser-cli.md) describes the resulting commands and results, and [contributing](../CONTRIBUTING.md) the rules for changing them.

## What the fork adds

The Connector already interprets publication pages: its translators turn a page into Zotero items, and it downloads attachments with the browser's session.
The fork connects agents to that work through these parts:

- **Bridge**: The extension polls a broker on the loopback interface for jobs, runs them in the browser, and reports their results.
- **Broker**: It accepts jobs and returns results to any client that signs its requests with the pairing token.
- **Command**: `zotero-browser` is the client that agents use, and its skill teaches agents to use it.

Jobs include saving a page to Zotero, reading its citation data, searching its text, downloading its linked files, and showing, hiding or closing its tab.
The Connector does the interpreting, and agents receive its results rather than reimplementing it.
Library searches, duplicate checks and edits stay with a separate library tool.

## Reusing the Connector's save

A save through the bridge is the same save as a click on the Connector's toolbar button.
This keeps the parts that are hard to reproduce outside a browser inside it:

- **Publisher pages**: Metadata and PDF links often appear only after the page's scripts run, and translators run on that rendered page.
- **Access**: Institutional sign-ins, proxies and publisher cookies stay in the browser, so the command never handles credentials.
- **Downloads**: The Connector downloads attachments with the browser's session, as it does for a person.
  A translator run outside the browser makes its own requests.
  A [forum report](https://forums.zotero.org/discussion/101998/cookies-does-not-seem-to-be-used-for-requestdocument-in-scaffold) describes such requests that lacked the needed cookies and reached a login page.
- **Maintenance**: Translators and the save protocol stay upstream's, so the fork adds a connection rather than a second Connector.

A browser of its own was not an alternative, because it would still need a complete web engine for the same reasons.
Forking Chromium or Firefox would mean tracking their security releases, and embedded shells such as Electron support only part of the extension APIs.

The reuse has costs.
A save needs a running browser and Zotero desktop, and Zotero's connector server returns no item keys for what it saved.
The receipt therefore reports the Connector's own view, with session-local IDs, and callers find the item in the library afterwards.

## Packaging and compatibility

The command, its broker and the skill live in this repository, in [`agent/`](../agent/README.md), so the broker and the extension come from the same commit.
They were earlier part of a fork of `zotero-mcp` that pinned this repository as a submodule, which did not ensure that the installed copies matched.
The following choices keep separately installed copies working together:

- **Protocol and capabilities**: The command and the extension share a protocol version, and the Connector lists its features as capabilities.
  The command checks them before `--destination` and a non-default `--ready-timeout`, which an older Connector may silently ignore.
- **Standard library only**: The command has no third-party dependencies, so it installs wherever Python 3.10 runs.
  That includes Windows, where the broker and command run when WSL cannot reach the browser's loopback port.
- **One reference**: `--help` and [Browser CLI](browser-cli.md) are the command reference, with no generated copy, and a change updates them with the skill.

## Division of responsibilities

[The Browser CLI's responsibilities](browser-cli.md#responsibilities) state what the Connector, the broker and the caller each own.
The division follows where the information each task needs lives:

- **Connector**: Translator detection, save sessions and receipts exist only inside the extension.
  Opening, saving and handling tabs therefore stay in the Connector.
- **Caller**: Duplicate checks, verification and retry limits need the library and the caller's policy.
  The command therefore never queries the library.

The broker belongs to neither: it is part of the machine's setup, which a person runs in a terminal or as a service.
It keeps job results only while it runs, and every agent session on the machine uses the same one.
A broker started by an agent lasts only with that agent's session, and it can keep an unattended session from ending.
An agent that finds no broker therefore reports a setup blocker, while starting the paired browser with `launch` is its own step.

An earlier proposal left opening, focusing and closing tabs to an agent's own browser tools, keeping only the save in the fork.
It was set aside for these reasons:

- **Same profile**: The agent's tools would have to drive the very profile that holds the Connector and its sign-ins.
  Tools that start a browser of their own lack both.
- **Tab identity**: Their tab IDs need not match the extension's, so a save could reach the wrong tab.
- **Rules in prose**: Rules such as closing only tabs a request created would move from code into instructions that each agent follows differently.
- **Unattended batches**: Without such a tool, a person would have to open every tab.

The risk that motivated the proposal, reading a person's other tabs, is met instead by [a dedicated profile](#a-dedicated-profile-for-agents).

## Reading pages through the browser

The bridge offers a fixed list of operations and never runs a caller's script or returns cookies, storage or form values.
A process holding the pairing token, or an agent steered by page content, could otherwise reach any tab in the profile.
Each operation keeps what it returns narrow:

- **`read`**: Citation meta tags and links that look like supplementary files, in a fixed format.
  URLs lose their query strings, which can carry publisher access tokens.
- **`find`**: Text only around the caller's phrase, enough to check whether a page mentions an item such as "Movie S1".
- **`fetch`** downloads the selected link from `read` or `find`, or the citation PDF, with the browser's session.
  The caller checks that the publisher identifies the file as a supplement, even when another host serves it.
  Research data, code and videos vary too widely for a format list, and publishers often omit or mislabel the media type.
  The Connector checks for pages, errors and native executables and leaves the downloaded bytes inert.
  Deciding whether to attach a file remains a separate step.

Large supplements travel in bounded, signed chunks so the browser and broker need no whole-file buffer or fixed file size limit.
The broker checks disk space and the next byte offset and acknowledges each chunk with the running SHA-256.
Only a signed success receipt confirming the final length and digest turns the private partial file into a download.
A progress timeout bounds stalls while allowing long transfers.
To prevent repeat downloads, the broker and command preserve the receipt if removing the temporary name or moving the file fails.

A background tab can freeze while a bridge script waits to read its page.
The Connector handles one job at a time, so an unanswered script can stop polling long enough for the browser to terminate the worker.
The Connector checks for frozen or discarded tabs and waits at most five seconds for each read-only script.
The bridge ignores late results and can resume polling before the broker marks the connection idle.
Only the caller decides whether to bring a tab to the front.

What an unanswered script means depends on where the tab came from:

- **Existing tabs**: A tab that stays silent has probably been frozen without the browser reporting it, so the job fails at the first unanswered script.
- **Tabs the job opened**: The job is still waiting for such a page to become ready.
  A loading page can be too busy to answer, or can navigate on before it does.
  The readiness wait holds polling for its whole budget in any case.
  An unanswered script therefore counts as a page that is not ready yet, and the job fails only when the budget ends.

The Connector cannot attach a file to an existing item.
Zotero's connector server lets attachment requests reach only items of the same save session, so a library tool attaches what `fetch` downloads.
Clicks and same-site navigation are on hold, because the pages examined so far held their supplementary links in the page even behind collapsed panels.

`read` finds supplementary candidates with one pattern for all publishers, while publishers place their files differently.
Knowledge of one publisher's pages goes into publisher notes that the skill keeps outside the repository, as [its reference](../agent/skills/zotero-browser/references/publisher-notes.md) describes.
The tools never read the notes, so every publisher gets the same operations and the bridge does not grow into a second set of translators.
Some translators attach supplementary files themselves when the hidden preference `translators.attachSupplementary` is set.
The fork does not rely on it for now, because supplementary handling would then differ by translator.

## Browser environment

Agents drive a browser profile that a person still visits for sign-ins and human verification.
These parts explain which profile agents use, how it stays out of sight, and what happens at a challenge.

### A dedicated profile for agents

The profile that holds the fork must be able to access the publications agents work with, through its own sign-ins, proxy or network.
A profile shares no logins with other profiles, so that access is set up in it, and its failures say nothing about another profile's access.

A profile set aside for agents is the recommended way to meet this, while people keep the official Connector in their usual profiles.
The separation has these reasons:

- **Personal tabs**: The bridge reads, searches and closes tabs by ID.
  In a profile without mail, banking or other personal tabs, a wrong tab ID exposes nothing personal.
- **Unattended work**: Agents open, save and close tabs there without disturbing a person's browsing.
- **No competition**: The development extension and the official Connector must not run together in one profile, so each profile holds only one of them.

Such a profile uses a data directory of its own, which [`zotero-browser launch`](browser-cli/setup.md#launching-the-browser-profile) starts, and pairs with its own broker port and token.

### A minimized window rather than headless

The profile runs in an ordinary window that `hide` minimizes and `focus` restores, rather than headless:

- **Extensions**: Headless Chromium loads extensions only in some builds, and `chrome-headless-shell` not at all.
- **Detection**: Bot protection detects headless browsers more easily, and a headless test browser has met a Cloudflare challenge on a publisher page.
- **People**: Challenges and expired sign-ins need a window.
  One data directory opens in one browser instance only, so a headless browser would restart with a window and lose the page.
- **Little gain**: Saves still go to a running Zotero desktop.

Minimizing leaves the tab open, though a browser can later freeze or discard a background page.

`launch` minimizes a profile that it starts as soon as its Connector connects, so the agents' browser does not cover a person's work.
A fresh window holds no publication tab yet, so the Connector minimizes every window of the profile rather than the window of one tab.
A profile that was already running stays as it is, since a person may be at a challenge in one of its windows.
The window can still show briefly, because the browser opens it before its Connector connects.

### Human verification

The Connector holds a save when it detects a challenge, and a person completes the challenge in the same tab before the save resumes.
The fork does not solve CAPTCHAs.
Publisher challenges exist to stop automated bulk downloading, and institutional licences generally forbid systematic downloading.
Current challenges also score the browser and its behaviour rather than a puzzle, so automatic solvers are unlikely to pass.

Detection by title and known widgets can miss a challenge drawn some other way.
The bridge therefore never takes a missing detection as clearance, and resuming needs confirmation from the page or a person.

## Saves and their outcomes

A save can partly succeed, outlast its caller or end in another library than the one selected.
These parts explain how the bridge keeps such outcomes recoverable and a person's work intact.

### Uncertain outcomes

A save that may have reached Zotero is never repeated automatically, because a repeat can create a second item:

- **Timeouts**: A caller's timeout does not cancel the job, and the broker keeps its result for retrieval.
- **No replay**: The broker hands each job out once, and a restarted extension does not replay a click whose outcome it lost.
- **Batches**: A batch stops at a timeout, an unknown outcome or a refused translator, because a shared cause would repeat for every paper.
  Holds found before a save starts, such as a challenge or a page still loading, are deferred and handled together after the pass.

### PDFs from Zotero's resolvers

When the browser stores no main PDF, the Connector asks Zotero to find one through its open-access and custom resolvers, as a toolbar save does.
That PDF can be the publisher's version or a manuscript, and either may be all that the reader needs.
The receipt marks each attachment that came this way, so that the reader knows which one is at hand before citing or annotating it.

- **Route, not version**: Zotero passes the Connector only the attachment's title.
  It gives the same title to a published version and to one whose version is unknown, and the title follows Zotero's language.
  A title can also be wrong: a repository's copy of a publisher's PDF has arrived as "Submitted Version".
  The Connector therefore reports how the PDF arrived and leaves its version to the caller, who can read the file.
- **Still a success**: The PDF is stored and may be the publisher's own, so the save keeps `ok: true`.
  A failure would invite a repeat, which can create a second item.
- **Set apart**: The tab stays open, because it can still give the publisher's PDF after a sign-in.
  A batch lists the paper under `from_resolver` rather than `completed`, so that its version is checked.
  A tab that a person also used reports that use instead, so that a caller closing resolver tabs leaves it alone.

### Tab cleanup

A save closes a tab automatically only when asked, with `--close-on-success` or in a batch.
It then closes only a background tab that the request created, and only after a confirmed save.
A save whose PDF came from [Zotero's resolvers](#pdfs-from-zoteros-resolvers) keeps its tab as well.
Other tabs stay, because they can hold a failed save to inspect, a challenge in progress, or a person's work.
`close` closes a tab on request, once its outcome is settled.

### Save destination

Zotero's connector server takes the initial target from the collection selected in its window, and a request cannot name another.
`--target` therefore only checks that selection.

`--destination` moves the finished save session with `updateSession`, as the Connector's popup does.
The move waits until attachments finish, so the two do not race.
A search for the item followed by a separate move is not used, because the receipt carries no item key to find it by.
A target independent of Zotero's selection would need a change in Zotero itself.
