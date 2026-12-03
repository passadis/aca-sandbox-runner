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

## Architecture

| File | Role | Imports `vscode`? |
| --- | --- | --- |
| `src/extension.ts` | activate(), commands, progress/cancellation, status bar, error mapping, run queue | yes |
| `src/lmTool.ts` | `aca-sandbox_run_code` LanguageModelTool (confirmation + JSON result) | yes |
| `src/config.ts` | reads `acaSandbox.*` settings | yes |
| `src/client.ts` | credential (Azure CLI/azd chain, or VS Code session) + `SandboxGroupClient` | yes |
| `src/sandboxService.ts` | **core logic**: get-or-create/resume sandbox, wait for Running, upload, exec, ephemeral cleanup | no |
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
- Also available for the roadmap: `getExecStream` (interactive WebSocket exec), `getLogStream`,
  `startPortForward(id, port)` (Node-only TCP tunnel), `createSnapshot`, `stop`, `setLifecyclePolicy`,
  `diskImages.listPublic()`.
- Package is ESM+CJS; esbuild bundles to CJS. `bufferutil`/`utf-8-validate` are marked external (optional `ws` add-ons).

## Not yet verified against a live Azure environment

The code type-checks against the SDK and the core flow is unit-tested with a fake, but no call has
been made to a real sandbox group yet. First things to confirm with F5:
1. `azureCli` auth works for the data-plane scope; whether `vscode` auth is granted at all.
2. The `ubuntu` public image contains `python3`/`node` (if not, switch `acaSandbox.diskImage`, e.g. `python3.12`).
3. `writeFile` with `createDirs: true` creates `/tmp/aca-sandbox-runner`.
4. Whether `Idle` needs `resume()` (we currently resume on `Stopped` and `Idle`).

## Roadmap ideas

1. Stream output live via `getExecStream` instead of waiting for `exec` to finish.
2. Sandbox file explorer: a `FileSystemProvider` (`acasandbox://<id>/path`) over list/read/write/deleteFile.
3. Pseudoterminal attached to `getExecStream` ("Open Terminal in Sandbox").
4. Port forwarding with `startPortForward` → local TCP server, then `vscode.env.asExternalUri`.
5. Set an auto-suspend lifecycle policy on the reused sandbox (`setLifecyclePolicy`).
6. Upload the whole workspace folder (respecting .gitignore) and run tests in the sandbox.
7. Interop with the official Azure Container Apps extension's tree (list groups via ARM instead of manual settings).

## Publishing checklist

- Replace `publisher` and `repository.url` in package.json; add a 128×128 PNG `icon`.
- `npx vsce login <publisher>` with an Azure DevOps PAT (Marketplace → Manage scope), then `npm run publish`.
- Also publish to Open VSX (`npx ovsx publish`) for Cursor/VSCodium users.
