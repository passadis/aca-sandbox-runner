# ACA Sandbox Runner

Run code — your own snippets or code written by an AI agent — in an isolated **Azure Container Apps Sandbox** instead of on your machine.

> **Preview.** Built on `@azure/containerapps-sandbox` 2.0.0-beta.1 (API version `2026-09-01-preview`). APIs may change.

## Features

- **Run Selection or File in Sandbox** — select code (or nothing, to run the whole file) and press `Ctrl+Alt+Shift+R` (`Cmd+Alt+Shift+R` on macOS), use the editor context menu, or the Run button in the editor title bar. Output streams live into the **ACA Sandbox** output panel as your code produces it, followed by the exit code and timing.
- **Cancel or time out cleanly** — cancelling a run (or hitting `acaSandbox.execTimeoutSeconds`) stops the process and everything it started inside the sandbox.
- **Copilot agent tool** — `#acaSandbox` lets Copilot (agent mode) run code it wrote in your sandbox. Every run asks for confirmation first.
- **Reuse or ephemeral** — keep one warm sandbox per workspace (fast, keeps installed packages), or create and delete a fresh one for every run.
- **Stopped sandboxes resume automatically**, and a deleted sandbox is replaced transparently.
- **Choose Public Disk Image** — pick from the images available in your sandbox group.

## Requirements

1. An existing **sandbox group** (`Microsoft.App/sandboxGroups`). Create one in the [Sandboxes portal](https://sandboxes.azure.com), with Bicep/Terraform, or with the official Azure Container Apps extension (**Create Sandbox Group…**).
2. The **Container Apps SandboxGroup Data Owner** role on that group for your account:

   ```bash
   az role assignment create \
     --role "Container Apps SandboxGroup Data Owner" \
     --assignee-object-id "$(az ad signed-in-user show --query id -o tsv)" \
     --assignee-principal-type User \
     --scope "/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.App/sandboxGroups/<group>"
   ```

3. Sign in with `az login` (or `azd auth login`).

Then run **ACA Sandbox: Configure Sandbox Group** from the Command Palette.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `acaSandbox.subscriptionId`, `resourceGroup`, `sandboxGroup`, `region` | — | Which sandbox group to use. |
| `acaSandbox.auth` | `azureCli` | `azureCli` (Azure CLI / azd) or `vscode` (experimental). |
| `acaSandbox.diskImage` | `ubuntu` | Public disk image for new sandboxes. Must include your interpreters. |
| `acaSandbox.sandboxMode` | `reuse` | `reuse` or `ephemeral`. |
| `acaSandbox.runners` | python, node, bash… | Command per language ID; `{file}` is the uploaded snippet path. The `ubuntu` image ships `python3` and `bash` but not `node`. |
| `acaSandbox.streamOutput` | `true` | Stream output live. Falls back to showing output at the end if the stream can't be opened. |
| `acaSandbox.cpu` / `memory` | `1000m` / `2048Mi` | Resources for new sandboxes. |
| `acaSandbox.readyTimeoutSeconds` / `execTimeoutSeconds` | 180 / 120 | Timeouts. |

## Cost and safety

Sandboxes are billable Azure resources in your subscription. In `reuse` mode the sandbox is left in place between runs; use **ACA Sandbox: Delete Reused Sandbox** when you're done. Sandboxes don't see your local files — only the code you send.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, test and build instructions, and pull request expectations.

## Security

Please report security vulnerabilities responsibly as described in [SECURITY.md](SECURITY.md).

## License

This project is licensed under the [MIT License](LICENSE).
