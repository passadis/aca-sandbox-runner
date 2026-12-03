# Contributing

Thank you for helping improve ACA Sandbox Runner.

## Development setup

Requirements:

- Node.js 22 or later
- npm
- VS Code 1.101 or later
- Azure CLI or an Azure account for integration testing

```bash
npm ci
npm run check
npm test
npm run build
```

Launch the extension with VS Code's **Run and Debug** view by selecting **Run Extension**.

## Before opening a pull request

- Create a focused branch and keep the change small.
- Add or update tests for behavior changes.
- Run `npm run check`, `npm test`, and `npm run build`.
- Update the README or settings documentation when user-facing behavior changes.
- Do not commit Azure credentials, subscription IDs, secrets, or local workspace configuration.

## Reporting issues

Use the issue templates to report bugs or request features. Include reproducible steps, expected behavior, actual behavior, VS Code and extension versions, and relevant logs while removing secrets and private data.

## Pull requests

Describe the problem, summarize the implementation, and list the commands you ran. Link related issues with `Fixes #123` when applicable.

By contributing, you agree that your contributions will be licensed under the project's MIT License.
