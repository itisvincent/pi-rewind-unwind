# Pi Rewind Unwind

Undo recent changes made through Pi’s write and edit tools, and restore those
files when you jump with `/tree`.

This package is based on [`@firstpick/pi-extension-reverse-last`](https://www.npmjs.com/package/@firstpick/pi-extension-reverse-last) and adds
session-tree checkout for captured files.

## What it does

Pi’s built-in `/rewind` and `/tree` only move **conversation** history. They do
**not** restore files on disk. This package fills that gap:

- Tracks successful `write` and `edit` tool changes.
- `/tree` restores captured files to match the node you jump to.
- `/undo` lets you preview and undo the latest change, or several steps.
- Restores previous file contents, or deletes a file that did not exist before.
- Keeps undo limited to changes it captured itself.

The slash command is `/undo`. The model-facing tool is `undo_files`. Undo state
stays in `~/.pi/agent/state/rewind-unwind`. Existing files in
`~/.pi/agent/state/reverse-last` are still read.

## Difference from the original

|                       | `@firstpick/pi-extension-reverse-last`          | `pi-rewind-unwind`                                             |
| --------------------- | ----------------------------------------------- | -------------------------------------------------------------- |
| Command               | `/reverse-last`                                 | `/undo`                                                        |
| What it undoes        | Pi `write` / `edit` file changes                | Same                                                           |
| `/tree`               | Conversation only                               | Conversation **and** captured files                            |
| Switching branches    | History from other branches stays in the picker | Files and undo history follow the active `/tree` branch        |
| Returning to a branch | N/A                                             | Restores that branch’s files and undo history                  |
| State directory       | `~/.pi/agent/state/reverse-last`                | `~/.pi/agent/state/rewind-unwind` (still reads the old folder) |

Source: [github.com/itisvincent/pi-rewind-unwind](https://github.com/itisvincent/pi-rewind-unwind)

## Install

```bash
pi install npm:pi-rewind-unwind
```

Or from a local checkout:

```bash
pi install ./pi-rewind-unwind
```

Restart Pi if the package does not appear in your current session. Do not
install this package and `@firstpick/pi-extension-reverse-last` at the same
time — both capture write/edit changes.

## How to use it

**Jump in the session tree**

`/tree` moves the conversation **and** writes captured files back to the state
they had at that node. Later edits on the branch you left are reverted. Jumping
back to that later node reapplies them.

It only knows about `write` / `edit` captures. If a file on disk no longer
matches either captured snapshot — for example after an editor or bash edit —
`/tree` asks before overwriting it. Shell-only changes are not restored.

**Manual undo**

- `/undo` — preview and undo captured file changes on the active branch
- `/undo [count]` — undo that many recent captured steps

## Before you start

No setup is required. Undo history is kept only for the current Pi session unless you configure another state directory.

The optional `PI_REWIND_UNWIND_STATE_DIR` setting overrides the state folder.
`PI_REVERSE_LAST_STATE_DIR` from the original extension is still accepted.

## Technical details

Undo state is stored under `~/.pi/agent/state/rewind-unwind` by default. Each
capture stores the file’s before and after text plus the session-tree entry ID.
On `session_tree`, captures that belong to the new branch are replayed onto
disk, and captures that no longer belong are reverted.
