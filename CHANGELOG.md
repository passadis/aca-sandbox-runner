# Changelog

## 0.4.1 (preview)

- **Delete This Workspace's Sandbox** now deletes only the sandbox you confirmed. If a run replaced
  it while the dialog was open, nothing is deleted and you're told which sandbox the workspace uses now.
- The record of which workspace reuses which sandbox is stored per sandbox, so two VS Code windows
  can no longer overwrite each other's entries (which could make a sandbox in use look unused to
  **Clean Up Sandboxes**). Entries from 0.4.0 are migrated automatically.

## 0.4.0 (preview)

- **Clean Up Sandboxes in Group…**: lists every sandbox in the group (state, stopped since, labels,
  ports, stored size, auto-delete policy) and deletes the ones you pick. Pre-selects only stopped
  sandboxes this extension created that no workspace on this machine uses. Sandboxes from other apps
  or people are listed separately, never pre-selected, and get an extra warning before deletion.
- **Delete This Workspace's Sandbox…** (was "Delete Reused Sandbox") now asks for confirmation and
  says that only this one sandbox is deleted, not the group.
- Deleting a sandbox also stops port forwards to it and refreshes sandbox folders in the Explorer.

## 0.3.0 (preview)

- **Open Sandbox Files in Explorer**: shows a sandbox folder (`acasandbox:/…`) in the Explorer.
  Open, edit and save files in place; create, rename, copy and delete files and folders; drag
  files in to upload them. Symlinks such as `/bin` show as the folders they point to.
- The Explorer refreshes sandbox folders after runs and when a sandbox terminal closes; **Refresh
  Sandbox Files** does it on demand.
- A suspended sandbox is resumed by the first file operation, as for runs and terminals.

## 0.2.0 (preview)

- **Select Sandbox Group…** replaces typing four values: pick your subscription and sandbox group
  from a list. Manual entry is still available.
- **Create a sandbox group** from the picker through Microsoft's Azure Container Apps extension
  (installed on request) or the Azure portal.
- **Grant Me Access**: assigns you the "Container Apps SandboxGroup Data Owner" role when access is
  denied, or copies the command for an admin if you can't assign roles.
- **Open Terminal in Sandbox**: an interactive shell with colors, resizing and Ctrl-C; also an
  **ACA Sandbox** terminal profile. Setting `acaSandbox.terminalShell` (default `/bin/bash`).
- **Open Sandbox Port in Browser**: forwards a port of the sandbox to `localhost` and opens it.
- Clicking the status bar item opens a menu of all sandbox actions.

## 0.1.0 (preview)

- Run selection or file in an Azure Container Apps Sandbox.
- Live output: runs stream stdout/stderr into the output panel as they are produced, over the
  sandbox `/exec/stream` WebSocket. Setting `acaSandbox.streamOutput` (default on); falls back
  to buffered `exec` if the stream can't be opened.
- Cancelling or timing out a run kills the snippet and its child processes in the sandbox.
- Streamed runs get stdin from `/dev/null`, so code that reads stdin finishes instead of hanging.
- Copilot language model tool `#acaSandbox` with per-run confirmation.
- Reuse or ephemeral sandbox modes; automatic resume and replacement.
- Choose public disk image; delete reused sandbox.
