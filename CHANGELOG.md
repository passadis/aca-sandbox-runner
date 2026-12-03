# Changelog

## Unreleased

- Live output: runs stream stdout/stderr into the output panel as they are produced, over the
  sandbox `/exec/stream` WebSocket. New setting `acaSandbox.streamOutput` (default on); falls back
  to buffered `exec` if the stream can't be opened.
- Cancelling or timing out a run now kills the snippet and its child processes in the sandbox
  (closing the connection alone leaves them running).
- Fix: the editor-title Run button and status bar item now appear without first running a
  command (the extension activates on startup).
- Streamed runs get stdin from `/dev/null`, so code that reads stdin finishes instead of hanging.

## 0.1.0 (preview)

- Run selection or file in an Azure Container Apps Sandbox.
- Copilot language model tool `#acaSandbox` with per-run confirmation.
- Reuse or ephemeral sandbox modes; automatic resume and replacement.
- Choose public disk image; delete reused sandbox.
