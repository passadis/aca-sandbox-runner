# ACA Sandbox Runner — notes for Claude Code

VS Code extension that runs the current selection/file (and AI-generated code via a Copilot
language model tool) inside an **Azure Container Apps Sandbox**.

## Commands

- `npm install` — install deps (Node 22+ required by the sandbox SDK)
- `npm run check` — TypeScript type-check (no emit)
- `npm test` — unit tests (node:test + tsx), no Azure needed
- `npm run build` / `npm run watch` — esbuild bundle to `dist/extension.js`
- `F5` — launch Extension Development Host (runs `npm: build` first)
- `npm run package` — build a `.vsix` with `vsce`

Always run `npm run check && npm test` after changes.

## Git workflow (enforced by repository rulesets)

- `master` is protected: no direct pushes, force-pushes or deletion. Work on a branch, open a PR
  (`gh pr create`), and squash-merge once the CI check `build` passes. Merged branches are auto-deleted.
- `v*` tags are admin-only and trigger `.github/workflows/publish.yml`, so never create or push one
  unless the user explicitly asks to release.
- Secret scanning push protection is on: pushes containing credentials are rejected.

## Architecture

| File | Role | Imports `vscode`? |
| --- | --- | --- |
| `src/extension.ts` | activate(), commands, progress/cancellation, status bar, error mapping, run queue | yes |
| `src/lmTool.ts` | `aca-sandbox_run_code` LanguageModelTool (confirmation + JSON result) | yes |
| `src/config.ts` | reads `acaSandbox.*` settings | yes |
| `src/client.ts` | credential (Azure CLI/azd chain, or VS Code session) + `SandboxGroupClient` | yes |
| `src/sandboxService.ts` | **core logic**: get-or-create/resume sandbox, wait for Running, upload, exec (streamed or buffered), kill on cancel/timeout, ephemeral cleanup | no |
| `src/execStream.ts` | `ExecSession` over the `/exec/stream` WebSocket (`ws`): streamed runs and tty terminals | no |
| `src/azureResources.ts` | ARM client: list subscriptions/sandbox groups, grant the Data Owner role | no |
| `src/portForward.ts` | local TCP listener, one SDK `startPortForward` tunnel per connection | no |
| `src/groupCommands.ts` | Select/create group, grant access, manual entry | yes |
| `src/terminal.ts` | `Pseudoterminal` bridged to a tty `ExecSession` | yes |
| `src/sandboxFs.ts` | file system core: stat/list/read/write/mkdir/delete over the file API, rename/copy via `exec`, symlink typing, resume-and-retry, error mapping | no |
| `src/sandboxFsProvider.ts` | `acasandbox:` `FileSystemProvider` (thin adapter: `vscode.FileSystemError`, change events, refresh) | yes |
| `scripts/live-files.mts` | live test of `SandboxFileSystem` (same env vars as live-smoke); creates, stops and deletes a sandbox | no |
| `scripts/live-smoke.mts` | live test against a real group (env `ACA_SUBSCRIPTION/ACA_RESOURCE_GROUP/ACA_GROUP/ACA_REGION`; `--buffered`, `--keep`); creates and deletes a sandbox | no |
| `src/cleanup.ts` | "Clean Up Sandboxes": classify a group's sandboxes (ours = `SANDBOX_LABELS`, this workspace, used by another workspace), what to pre-select, warning text | no |
| `src/runners.ts`, `src/format.ts` | pure helpers | no |

Keep the core logic free of `vscode` imports so it stays unit-testable with the fake API in
`test/sandboxService.test.ts`. `SandboxApi` is a `Pick<>` of the SDK's `SandboxesOperations`.

## SDK facts (verified against @azure/containerapps-sandbox 2.0.0-beta.1)

- **Data-plane only.** It does NOT create sandbox groups or assign RBAC. The public quickstart at
  sandboxes.azure.com still shows `ContainerAppsSandboxManagementClient` and `beginCreate().pollUntilDone()`
  — those were **removed** in this version. Read `node_modules/@azure/containerapps-sandbox/BREAKING-CHANGES.md`
  and the `.d.ts` files rather than trusting older docs.
- Client: `new SandboxGroupClient(credential, endpointForRegion(region), sub, rg, groupName)`.
- Token scope: `DATA_PLANE_SCOPE` = `https://management.azuredevcompute.io/.default`.
- `sandboxes.create()` and `resume()` return **before** the sandbox is Running → we poll `get()`.
- States: `Running | Stopped | Idle | Creating | Stopping | StopFailed`.
- `sandboxes.exec(id, { command, workingDirectory, environment, shell, user })` → `{ exitCode, stdout, stderr, executionTimeMs }`.
- `sandboxes.writeFile(id, path, Uint8Array | stream, { createDirs })`, `listFiles`, `readFile`, `getFileInfo`, `deleteFile`.
- `sandboxes.getExecStream()` / `getLogStream()` / `getProcessesStream()` are **generated HTTP GETs that
  resolve to `void`**: they never return a socket (SDK README, "Stream operations"). For live exec we
  open the WebSocket ourselves in `src/execStream.ts`, as the SDK's handwritten `startPortForward` does.
  `getSandboxGroupConnectionInfo` is `@internal`/not exported, so the streamer takes credential + endpoint itself.
- Also available: `startPortForward(id, port)` (Node-only TCP tunnel), `createSnapshot`, `stop`,
  `setLifecyclePolicy`, `diskImages.listPublic()`.
- Package is ESM+CJS; esbuild bundles to CJS. `ws` is a direct dependency; `bufferutil`/`utf-8-validate` are marked external (optional `ws` add-ons).

## `/exec/stream` protocol (probed live, germanywestcentral, api-version 2026-09-01-preview)

`wss://management.<region>.azuredevcompute.io/subscriptions/{sub}/resourceGroups/{rg}/sandboxGroups/{g}/sandboxes/{id}/exec/stream?api-version=…`
with `Authorization: Bearer <DATA_PLANE_SCOPE token>`. JSON text frames, envelope `{type, data, exitCode, start, resize}`:

- Client first: `{"type":"start","start":{"command":"/bin/sh","tty":false}}`. `command` is **one executable
  path**: no arguments, no shell parsing (`"ls /tmp"` fails after ~5s with "exec runtime failed before
  starting the command"; a JSON array is rejected as invalid JSON). Also has `environment`, `width`, `height`.
- Client: `{"type":"stdin","data":"<base64>"}`; for a PTY, `{"type":"resize","resize":{"width","height"}}` (untested).
- Server: `session_id` (data = uuid), `stdout`/`stderr` (data = base64, arrives in real time),
  `exit_code` (`exitCode` number), then close 1000 "Process exited". `error` frames carry **plain-text** data.
- **No stdin EOF**: `stdin_close` and empty `stdin` are ignored, so we pipe a script into `/bin/sh` and
  run the snippet with `</dev/null`.
- **Closing the socket does not kill the process**, and the server never answers a client close frame
  (~7s then 1006), so we `terminate()` and then kill the snippet's process tree via `exec`
  (`killTreeCommand`: plain `pkill -f` orphaned the snippet's children, observed live).

## Verified live (a sandbox group in germanywestcentral, 2026-12-03)

- `azureCli` auth works for the data-plane scope (both REST and WebSocket). `vscode` auth: still untested.
- The `ubuntu` image (Ubuntu 26.04) has `python3` and `bash`, **no `node`** (JS runs exit 127).
- `writeFile` with `createDirs: true` creates `/tmp/aca-sandbox-runner`.
- `create()` returned a sandbox already `Running` (~2.3s).
- Still unverified: whether `Idle` needs `resume()` (we resume on `Stopped` and `Idle`).
- tty sessions (`start.tty:true`, `width`/`height`, `environment`): output arrives as stdout with CRLF;
  `resize` changes `stty size`; `\x03` on stdin interrupts the foreground process. Sending `\x03exit\r`
  before dropping the socket leaves no shell or child processes behind.
- A suspended sandbox (auto-suspend after idle) rejects the exec WebSocket upgrade with
  **HTTP 409 `SandboxNotRunning`**; always go through `ensureReusable()` first. Suspend/resume keeps
  memory, so a server started in the sandbox survives it.
- `startPortForward`: ~1.1s to open each tunnel; parallel connections work.
- ARM: `Microsoft.App/sandboxGroups` list works per subscription with `api-version=2026-02-01-preview`
  (what `aca` uses); `location` is the short name. Data Owner role ID `c24cf47c-5077-412d-a19c-45202126392c`.
- The official Azure Container Apps extension (`ms-azuretools.vscode-azurecontainerapps`, 0.13.0) has
  `containerApps.sandboxes.createGroup`: it prompts for subscription/name/RG/region, returns nothing, and does
  **not** assign the data-plane role (unlike `aca sandboxgroup create`), hence our "Grant Me Access" step.

## File API facts (probed live, 2026-12-03)

- `getFileInfo`/`listFiles` → `FileInfo {name, path, size, mode, isDirectory, isSymlink, symlinkTarget?, modifiedTime}`.
  `mode` is permission bits only (`0o755` = 493); `modifiedTime` is **seconds**; symlinks are **not followed**
  (`/bin`, `/lib` are links on ubuntu). `getFileInfo("/")` → 400. `listFiles` on a file → 400 "not a directory".
- `readFile` → `{ readableStreamBody }` in Node (collect it); it follows symlinks. Its errors have **no code**:
  400 for a directory, 404 for a missing file *or* a deleted sandbox, 409 for a stopped one.
- Errors with codes: missing path 404 `FileNotFound`; existing path on `createDirectory` 409 `Conflict`;
  stopped sandbox 409 `SandboxNotRunning`; deleted sandbox 404 `SandboxNotFound`. File calls do **not** resume
  a stopped sandbox. `writeFile` without `createDirs` into a missing folder → 404; onto a folder → 400.
  `deleteFile` of a non-empty folder needs `recursive: true` (else 400).
- No rename, copy or change notifications. ~50 ms per call; a 5 MB file round-trips in under a second.
- Sandboxes run as root (`/root` is home).

## Sandbox listing facts (2026-12-03)

- `sandboxes.list()` returns full `Sandbox` objects: `labels`, `state`, `createdAt`, `stateDetails {stoppedReason, stoppedAt}`,
  `lifecycle {autoSuspend, autoDelete {enabled, deleteIntervalInDays}}`, `coldStorageSizeInMb`, `ports`. Our sandboxes carry
  `SANDBOX_LABELS` (`createdBy: aca-sandbox-runner`); other apps' sandboxes may share the group, so never delete by default
  anything without that label.
- Which workspace reuses which sandbox is recorded machine-wide in `globalState`, **one key per sandbox**
  (`acaSandbox.knownSandbox:<id>`): windows share global state, and a single map written back whole let windows
  erase each other's entries (0.4.0's `acaSandbox.knownSandboxes` map is migrated on activation).

## Roadmap ideas

1. Set an auto-suspend lifecycle policy on the reused sandbox (`setLifecyclePolicy`).
2. Upload the whole workspace folder (respecting .gitignore) and run tests in the sandbox.
3. Reuse port-forward tunnels (each new connection costs ~1s today).
4. Sandbox files: "Open Terminal Here" on a sandbox folder; download a file or folder to the local machine.

## Publishing checklist

- Publisher `KonstantinosPassadis` (unverified until the account has ~6 months of Marketplace history), repo github.com/passadis/aca-sandbox-runner, icon `media/icon.png` (256×256; SVGs are excluded from the package).
- Release: bump `version` in package.json and CHANGELOG via PR, then push tag `vX.Y.Z` on master.
  `publish.yml` checks tag = version, runs check/test, packages and runs `vsce publish --oidc`
  (Marketplace Trusted Publishing: policy for this repo + `.github/workflows/publish.yml`, no
  environment). Do not use PATs: global Azure DevOps PATs were retired on 2026-12-01.
- Fallback: upload the `.vsix` by hand at marketplace.visualstudio.com/manage.
- Also publish to Open VSX (`npx ovsx publish`) for Cursor/VSCodium users.
