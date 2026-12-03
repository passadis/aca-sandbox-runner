import * as vscode from "vscode";
import type { SandboxGroupClient } from "@azure/containerapps-sandbox";
import { createGroupConnection, type GroupConnection } from "./client";
import {
  configTarget,
  type GroupSettings,
  missingGroupSettings,
  readGroupSettings,
  readRunnerSettings,
  SECTION,
} from "./config";
import { formatForOutputPanel } from "./format";
import { RunCodeTool, TOOL_NAME } from "./lmTool";
import { errorMessage, type RunOutcome, SandboxRunner } from "./sandboxService";

let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
let cachedConnection: { key: string; connection: GroupConnection } | undefined;
/** Runs are serialized so two quick runs don't each create a "reused" sandbox. */
let queue: Promise<unknown> = Promise.resolve();

class ConfigurationMissingError extends Error {}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("ACA Sandbox");
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusItem.command = "acaSandbox.showOutput";
  context.subscriptions.push(output, statusItem);

  const runCode = (languageId: string, code: string, token?: vscode.CancellationToken) =>
    enqueue(() => runInSandbox(context, languageId, code, token));

  context.subscriptions.push(
    vscode.commands.registerCommand("acaSandbox.runSelection", () => runSelectionCommand(runCode)),
    vscode.commands.registerCommand("acaSandbox.configure", configureCommand),
    vscode.commands.registerCommand("acaSandbox.pickDiskImage", pickDiskImageCommand),
    vscode.commands.registerCommand("acaSandbox.resetSandbox", () => enqueue(() => resetCommand(context))),
    vscode.commands.registerCommand("acaSandbox.showOutput", () => output.show(true)),
    vscode.lm.registerTool(TOOL_NAME, new RunCodeTool(runCode)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) {
        cachedConnection = undefined;
        void updateContextKeys();
        updateStatus(context);
      }
    }),
  );

  void updateContextKeys();
  updateStatus(context);
}

export function deactivate(): void {
  // Reused sandboxes are intentionally left running (they auto-suspend per the group's policy).
}

// ── Commands ────────────────────────────────────────────────────────────────

async function runSelectionCommand(
  runCode: (languageId: string, code: string) => Promise<RunOutcome>,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showWarningMessage("Open a file or select some code to run in the sandbox.");
    return;
  }
  const selection = editor.selection;
  const code = selection.isEmpty ? editor.document.getText() : editor.document.getText(selection);
  if (!code.trim()) {
    void vscode.window.showWarningMessage("There is no code to run.");
    return;
  }

  let languageId = editor.document.languageId;
  const runners = readRunnerSettings().runners;
  if (!runners[languageId]) {
    const picked = await vscode.window.showQuickPick(Object.keys(runners).sort(), {
      title: `No sandbox runner for "${languageId}". Run it as:`,
    });
    if (!picked) {
      return;
    }
    languageId = picked;
  }

  try {
    await runCode(languageId, code);
  } catch {
    // runInSandbox already reported the error.
  }
}

async function configureCommand(): Promise<void> {
  const current = readGroupSettings();
  const ask = (prompt: string, value: string, placeHolder: string) =>
    vscode.window.showInputBox({ title: "Configure ACA Sandbox group", prompt, value, placeHolder, ignoreFocusOut: true });

  const subscriptionId = await ask("Azure subscription ID", current.subscriptionId, "00000000-0000-0000-0000-000000000000");
  if (subscriptionId === undefined) return;
  const resourceGroup = await ask("Resource group", current.resourceGroup, "my-sandbox-rg");
  if (resourceGroup === undefined) return;
  const sandboxGroup = await ask("Sandbox group name (must already exist)", current.sandboxGroup, "my-sandbox-group");
  if (sandboxGroup === undefined) return;
  const region = await ask("Region of the sandbox group", current.region, "eastus2");
  if (region === undefined) return;

  const config = vscode.workspace.getConfiguration(SECTION);
  const target = configTarget();
  await config.update("subscriptionId", subscriptionId.trim(), target);
  await config.update("resourceGroup", resourceGroup.trim(), target);
  await config.update("sandboxGroup", sandboxGroup.trim(), target);
  await config.update("region", region.trim().toLowerCase(), target);
  void vscode.window.showInformationMessage(
    `ACA Sandbox configured for group "${sandboxGroup}". Select some code and run "ACA Sandbox: Run Selection or File in Sandbox".`,
  );
}

async function pickDiskImageCommand(): Promise<void> {
  try {
    const client = getClient(requireGroupSettings());
    const items = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Loading public disk images…" },
      async () => {
        const result: vscode.QuickPickItem[] = [];
        for await (const image of client.diskImages.listPublic()) {
          result.push({ label: image.name, description: image.status?.state });
        }
        return result.sort((a, b) => a.label.localeCompare(b.label));
      },
    );
    const picked = await vscode.window.showQuickPick(items, { title: "Public disk image for new sandboxes" });
    if (picked) {
      await vscode.workspace.getConfiguration(SECTION).update("diskImage", picked.label, configTarget());
      void vscode.window.showInformationMessage(
        `New sandboxes will use "${picked.label}". Run "ACA Sandbox: Delete Reused Sandbox" to apply it to the reused sandbox.`,
      );
    }
  } catch (err) {
    await reportError(err);
  }
}

async function resetCommand(context: vscode.ExtensionContext): Promise<void> {
  try {
    const settings = requireGroupSettings();
    const runner = createRunner(context, settings);
    const deleted = await runner.resetReusable();
    updateStatus(context);
    void vscode.window.showInformationMessage(
      deleted ? `Deleted sandbox ${deleted}.` : "There is no reused sandbox for this workspace.",
    );
  } catch (err) {
    await reportError(err);
  }
}

// ── Running code ────────────────────────────────────────────────────────────

async function runInSandbox(
  context: vscode.ExtensionContext,
  languageId: string,
  code: string,
  externalToken?: vscode.CancellationToken,
): Promise<RunOutcome> {
  try {
    const settings = requireGroupSettings();
    const runner = createRunner(context, settings);
    const runnerSettings = readRunnerSettings();

    output.appendLine("");
    log(`Run requested: ${languageId}, ${code.length} characters, mode=${runnerSettings.mode}`);
    if (runnerSettings.streamOutput) {
      output.show(true); // so live output is visible while the run is in progress
    }

    // Live output goes straight into the panel as it arrives.
    let streamedAny = false;
    const onOutput = (_stream: "stdout" | "stderr", text: string) => {
      if (!streamedAny) {
        streamedAny = true;
        endPartialLine();
        output.appendLine("── output ──");
      }
      output.append(text);
      outputMidLine = !text.endsWith("\n");
    };

    const outcome = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Running ${languageId} in ACA Sandbox`,
        cancellable: true,
      },
      async (progress, progressToken) => {
        const abort = new AbortController();
        const subs = [progressToken, externalToken]
          .filter((t): t is vscode.CancellationToken => t !== undefined)
          .map((t) => t.onCancellationRequested(() => abort.abort(new Error("Cancelled by user."))));
        try {
          return await runner.run({ languageId, code, signal: abort.signal, onOutput }, runnerSettings);
        } finally {
          subs.forEach((s) => s.dispose());
          progress.report({ increment: 100 });
        }
      },
    );

    endPartialLine();
    output.appendLine(formatForOutputPanel(languageId, outcome));
    output.show(true);
    updateStatus(context);
    return outcome;
  } catch (err) {
    await reportError(err);
    throw err;
  }
}

function createRunner(context: vscode.ExtensionContext, settings: GroupSettings): SandboxRunner {
  const { client, execStream } = getConnection(settings);
  const key = storeKey(settings);
  return new SandboxRunner({
    api: client.sandboxes,
    execStream,
    store: {
      get: () => context.workspaceState.get<string>(key),
      set: (id) => Promise.resolve(context.workspaceState.update(key, id)),
    },
    log,
  });
}

function getConnection(settings: GroupSettings): GroupConnection {
  const key = JSON.stringify(settings);
  if (cachedConnection?.key !== key) {
    cachedConnection = { key, connection: createGroupConnection(settings) };
  }
  return cachedConnection.connection;
}

function getClient(settings: GroupSettings): SandboxGroupClient {
  return getConnection(settings).client;
}

function requireGroupSettings(): GroupSettings {
  const settings = readGroupSettings();
  const missing = missingGroupSettings(settings);
  if (missing.length) {
    throw new ConfigurationMissingError(
      `ACA Sandbox is not configured (missing: ${missing.join(", ")}).`,
    );
  }
  return settings;
}

/** The reused sandbox is remembered per workspace *and* per sandbox group. */
function storeKey(s: GroupSettings): string {
  return `acaSandbox.sandboxId:${s.subscriptionId}/${s.resourceGroup}/${s.sandboxGroup}`;
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

// ── UI helpers ──────────────────────────────────────────────────────────────

/** True while the panel ends in a partial line of streamed program output. */
let outputMidLine = false;

function endPartialLine(): void {
  if (outputMidLine) {
    output.appendLine("");
    outputMidLine = false;
  }
}

function log(message: string): void {
  endPartialLine();
  output.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
}

async function reportError(err: unknown): Promise<void> {
  const message = describeError(err);
  log(`Error: ${message}`);
  const actions = err instanceof ConfigurationMissingError ? ["Configure", "Show Output"] : ["Show Output"];
  const choice = await vscode.window.showErrorMessage(message, ...actions);
  if (choice === "Configure") {
    await vscode.commands.executeCommand("acaSandbox.configure");
  } else if (choice === "Show Output") {
    output.show(true);
  }
}

function describeError(err: unknown): string {
  const name = (err as { name?: string } | undefined)?.name;
  const status = (err as { statusCode?: number } | undefined)?.statusCode;
  if (name === "CredentialUnavailableError" || name === "AggregateAuthenticationError") {
    return "Could not get an Azure token. Run `az login` (or `azd auth login`) in a terminal, or change the acaSandbox.auth setting.";
  }
  if (status === 401 || status === 403) {
    return `Access denied by the sandbox group (HTTP ${status}). Your account needs the "Container Apps SandboxGroup Data Owner" role on the group.`;
  }
  if (status === 404) {
    return `Not found (HTTP 404). Check the subscription, resource group, sandbox group name and region settings. ${errorMessage(err)}`;
  }
  return errorMessage(err);
}

function updateStatus(context: vscode.ExtensionContext): void {
  const settings = readGroupSettings();
  if (missingGroupSettings(settings).length) {
    statusItem.hide();
    return;
  }
  const id = context.workspaceState.get<string>(storeKey(settings));
  statusItem.text = `$(cloud) ${settings.sandboxGroup}${id ? `: ${id.slice(0, 8)}` : ""}`;
  statusItem.tooltip = id
    ? `ACA Sandbox ${id} in ${settings.sandboxGroup} (${settings.region}). Click to show output.`
    : `ACA Sandbox group ${settings.sandboxGroup} (${settings.region}). No sandbox yet.`;
  statusItem.show();
}

async function updateContextKeys(): Promise<void> {
  await vscode.commands.executeCommand(
    "setContext",
    "acaSandbox.supportedLanguages",
    Object.keys(readRunnerSettings().runners),
  );
}
