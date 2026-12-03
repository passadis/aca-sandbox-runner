# Changelog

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
