# Publisher notes

Publishers place supplementary files and PDFs differently, and `zotero-browser` treats every publisher the same way.
Publisher notes keep what an agent learned about one publisher's pages, in a fixed form, in a store outside the repository.
The tools never read the notes, so the notes change no command's behavior.
This document covers using and recording a note, the note form, promotion, and the store's location and write mode.

## Using a note

Read the note for a publisher's host as a hint before working on its pages, from the store that [Store location and mode](#store-location-and-mode) selects.
A note never replaces `read`, `find` or the page itself, because pages change and a note may be wrong.
When the page contradicts the note, trust the page and correct the note.

A failure that a note records is an observation of its date, not a limit of the tool or the site.
Try that step once anyway, because either may have changed, and correct the note when the result differs.

## What to record

Add or update a note when work on a publisher's page taught something the next agent would otherwise rediscover.
Examples include where its supplementary files sit, a candidate that `read` missed or listed wrongly, and a step that `fetch` needed.
Record only what you observed on real pages, and mark anything you inferred.
Record a failure as what happened, with the command, the error message and the date.
Do not conclude from it that a file cannot be fetched or that a step never works.
The next reader would skip what may work by then.

Leave these out of every note:

- **Query strings and tokens**: Keep URLs to origin and path, as the tools return them.
- **Local details**: No file paths, user names, machine names or account names.
- **Page text**: Short phrases that identify a link are enough; do not copy paragraphs.

## Note form

A note has the host name as its title, one sentence saying what it covers, and these items:

```markdown
# www.example.org

Supplementary files and PDFs on Example Press article pages.

- **Publisher and translator**: Example Press; translator "Example Journals".
- **Supplementary files**: Where they sit, such as a path pattern, a collapsed panel, a separate page or an outside repository.
- **What `read` gives**: Whether the files appear as candidates, and any wrong candidates, such as author manuscripts.
- **Steps that worked**: The commands and choices that got the files, including `fetch` results.
- **Steps that failed**: The commands that failed, each with its error message or HTTP status and the date, stated as observations.
- **Evidence**: The DOIs checked, the dates, and whether the network was inside the institution.
- **Status**: `kept`, `promoted` with where it went, or `contributed` with the translator change.
```

When a later visit contradicts a note, correct it and keep the earlier observation with its date.

## Promotion

The user decides whether a note leaves the store, in one of two ways:

- **Repository documents**: Knowledge that helps every user of this tool moves into the repository's documentation, without the local details in [What to record](#what-to-record).
- **Translator contribution**: Knowledge a translator could act on, such as supplementary links, goes to the matching translator in Zotero's translators repository.

Mark the note's status once it has moved, and keep the note for the hosts that still need it.

## Store location and mode

The store is a folder that the user chooses, and the repository holds no notes.
A local configuration file selects the folder and how far an agent may write to it.
Read the configuration before working on a publisher's pages.

### Configuration

The configuration is `~/.config/zotero-browser/publisher-notes.json` under the home of the environment where the agent runs.
Windows and WSL have different homes, and each needs its own file.
Read the file directly, because no command reports it.

```json
{
  "root": "/absolute/path/to/publisher-notes",
  "mode": "automatic"
}
```

Both keys are optional, with these defaults:

- **`root`**: `$XDG_DATA_HOME/zotero-browser/publisher-notes`, or `~/.local/share/zotero-browser/publisher-notes` when `XDG_DATA_HOME` is unset.
  A configured `root` is an absolute path valid in the current environment; do not expand variables in it or guess a replacement.
- **`mode`**: `proposals`, so nothing is written to the store until the configuration or the user allows it.

An explicit instruction from the user takes precedence over the configuration.
A file that is not valid JSON, or a `mode` other than the three in [Modes](#modes), is a configuration error: report it and work without the notes.

### Modes

The mode decides what an agent does with the store:

| Mode | Reading | New or corrected notes |
| --- | --- | --- |
| `automatic` | Read the host's note | Write them to the store |
| `proposals` | Read the host's note | Give them in the response for the user to record |
| `disabled` | Do not read | Leave them out |

When `root` does not exist, read nothing and give new notes in the response in either of the first two modes.
Report the missing folder, and do not create it or fall back to another location.
Inside an existing `root`, `automatic` covers creating the `hosts/` folder and new note files.

### Layout

The store holds one file per host, `hosts/<host>.md`, named by the host as it appears in the URL, such as `hosts/www.example.org.md`.
A `README.md` in `root` may introduce the store to people browsing it.
The store may sit on storage that several machines or sessions share.
Reread a note just before changing it, and change only that host's file.
