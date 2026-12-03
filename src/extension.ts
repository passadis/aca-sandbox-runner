import * as vscode from "vscode";
import type { Sandbox, SandboxGroupClient } from "@azure/containerapps-sandbox";
import { type CleanupCandidate, cleanupCandidates, deletionWarning, type KnownSandbox } from "./cleanup";
import { createGroupConnection, type GroupConnection } from "./client";
import {
  configTarget,
  type GroupSettings,
  missingGroupSettings,
  readGroupSettings,
  readRunnerSettings,
  readTerminalShell,
  SECTION,
} from "./config";
import { formatForOutputPanel } from "./format";
import {
  createGroupCommand,
  enterGroupManuallyCommand,
  grantAccessCommand,
  type GroupCommandDeps,
  selectGroupCommand,
} from "./groupCommands";
import { RunCodeTool, TOOL_NAME } from "./lmTool";
import { PortForwarder } from "./portForward";
import { SNIPPET_DIR } from "./runners";
import { SandboxFileSystem } from "./sandboxFs";
import { SANDBOX_SCHEME, SandboxFileSystemProvider, sandboxUri } from "./sandboxFsProvider";
import { errorMessage, isNotFound, type RunOutcome, SandboxRunner } from "./sandboxService";
import { SandboxPseudoterminal } from "./terminal";

let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
let cachedConnection: { key: string; connection: GroupConnection } | undefined;
/** Runs are serialized so two quick runs don't each create a "reused" sandbox. */
let queue: Promise<unknown> = Promise.resolve();
/** Active port forwards, keyed by sandbox port. */
const forwards = new Map<number, { forwarder: PortForwarder; sandboxId: string; url: string }>();
/** The `acasandbox:` file system shown in the Explorer. */
let sandboxFiles: SandboxFileSystemProvider;

class ConfigurationMissingError extends Error {}

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("ACA Sandbox");
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusItem.command = "acaSandbox.menu";
  context.subscriptions.push(output, statusItem);

  const runCode = (languageId: string, code: string, token?: vscode.CancellationToken) =>
    enqueue(() => runInSandbox(context, languageId, code, token));
  sandboxFiles = new SandboxFileSystemProvider(
    new SandboxFileSystem({
      api: () => getClient(requireGroupSettings()).sandboxes,
      // The remembered ID is used as is; a stopped or deleted sandbox is handled by wakeSandbox.
      currentSandbox: async () =>
        context.workspaceState.get<string>(storeKey(requireGroupSettings())) ?? wakeSandboxForFiles(context),
      wakeSandbox: () => wakeSandboxForFiles(context),
    }),
  );
  const groupDeps: GroupCommandDeps = {
    log,
    reportError,
    checkAccess: async (settings) => {
      for await (const _ of getClient(settings).sandboxes.list()) break;
    },
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("acaSandbox.runSelection", () => runSelectionCommand(runCode)),
    vscode.commands.registerCommand("acaSandbox.configure", () => selectGroupCommand(groupDeps)),
    vscode.commands.registerCommand("acaSandbox.enterGroupManually", enterGroupManuallyCommand),
    vscode.commands.registerCommand("acaSandbox.createGroup", () => createGroupCommand(groupDeps)),
    vscode.commands.registerCommand("acaSandbox.grantAccess", () => grantAccessCommand(groupDeps)),
    vscode.commands.registerCommand("acaSandbox.openTerminal", () => openTerminalCommand(context)),
    vscode.commands.registerCommand("acaSandbox.forwardPort", () => forwardPortCommand(context)),
    vscode.workspace.registerFileSystemProvider(SANDBOX_SCHEME, sandboxFiles, { isCaseSensitive: true }),
    sandboxFiles,
    vscode.commands.registerCommand("acaSandbox.openFiles", openFilesCommand),
    vscode.commands.registerCommand("acaSandbox.refreshFiles", () => sandboxFiles.refresh()),
    vscode.window.onDidCloseTerminal((t) => {
      // Commands typed in a sandbox terminal may have changed files.
      if (t.name === SANDBOX_TERMINAL_NAME) sandboxFiles.refresh();
    }),
    vscode.commands.registerCommand("acaSandbox.stopPortForward", stopPortForwardCommand),
    vscode.commands.registerCommand("acaSandbox.menu", menuCommand),
    vscode.window.registerTerminalProfileProvider("acaSandbox.terminal", {
      provideTerminalProfile: () => new vscode.TerminalProfile(sandboxTerminalOptions(context)),
    }),
    vscode.commands.registerCommand("acaSandbox.pickDiskImage", pickDiskImageCommand),
    vscode.commands.registerCommand("acaSandbox.resetSandbox", () => resetCommand(context)),
    vscode.commands.registerCommand("acaSandbox.cleanUp", () => cleanUpCommand(context)),
    vscode.commands.registerCommand("acaSandbox.showOutput", () => output.show(true)),
    vscode.lm.registerTool(TOOL_NAME, new RunCodeTool(runCode)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) {
        cachedConnection = undefined;
        void updateContextKeys();
        updateStatus(context);
        sandboxFiles.refresh();
        void registerCurrentSandbox(context);
      }
    }),
  );

  void updateContextKeys();
  updateStatus(context);
  void migrateKnownSandboxes(context).then(() => registerCurrentSandbox(context));
}

export async function deactivate(): Promise<void> {
  // Reused sandboxes are intentionally left running (they auto-suspend per the group's policy).
  await Promise.allSettled([...forwards.values()].map((f) => f.forwarder.stop()));
  forwards.clear();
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
        `New sandboxes will use "${picked.label}". Run "ACA Sandbox: Delete This Workspace's Sandbox" to apply it to the reused sandbox.`,
      );
    }
  } catch (err) {
    await reportError(err);
  }
}

async function resetCommand(context: vscode.ExtensionContext): Promise<void> {
  try {
    const settings = requireGroupSettings();
    const id = context.workspaceState.get<string>(storeKey(settings));
    if (!id) {
      void vscode.window.showInformationMessage("This workspace has no sandbox to delete.");
      return;
    }
    // Asked outside the run queue, so an open dialog doesn't hold up runs.
    const confirm = "Delete Sandbox";
    const choice = await vscode.window.showWarningMessage(
      `Delete this workspace's sandbox ${id.slice(0, 8)}?`,
      {
        modal: true,
        detail:
          "Its files, installed packages and running processes are deleted. This cannot be undone.\n\n" +
          `Only this one sandbox is deleted: the sandbox group ${settings.sandboxGroup} and its other ` +
          "sandboxes are not affected. The next run creates a new sandbox.",
      },
      confirm,
    );
    if (choice !== confirm) return;
    // Only the confirmed sandbox: a run may have replaced it while the dialog was open.
    const deleted = await enqueue(() => createRunner(context, settings).resetReusable(id));
    if (!deleted) {
      const now = context.workspaceState.get<string>(storeKey(settings));
      void vscode.window.showWarningMessage(
        now
          ? `Nothing was deleted: this workspace switched to sandbox ${now.slice(0, 8)} while you were confirming. Run the command again to delete that one.`
          : "Nothing was deleted: this workspace no longer has a sandbox.",
      );
      return;
    }
    await afterSandboxesDeleted(context, [deleted]);
    void vscode.window.showInformationMessage(`Deleted sandbox ${deleted}.`);
  } catch (err) {
    await reportError(err);
  }
}

// ── Cleaning up the group ───────────────────────────────────────────────────

async function cleanUpCommand(context: vscode.ExtensionContext): Promise<void> {
  try {
    const settings = requireGroupSettings();
    const client = getClient(settings);
    const sandboxes = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Listing sandboxes in ${settings.sandboxGroup}…` },
      async () => {
        const all: Sandbox[] = [];
        for await (const sandbox of client.sandboxes.list()) all.push(sandbox);
        return all;
      },
    );
    if (!sandboxes.length) {
      void vscode.window.showInformationMessage(`There are no sandboxes in ${settings.sandboxGroup}.`);
      return;
    }

    const currentKey = storeKey(settings);
    const candidates = cleanupCandidates(sandboxes, {
      currentId: context.workspaceState.get<string>(currentKey),
      known: knownSandboxes(context),
      now: Date.now(),
    });
    type Item = vscode.QuickPickItem & { candidate?: CleanupCandidate };
    const toItem = (c: CleanupCandidate): Item => ({
      label: c.label,
      description: c.description,
      detail: c.detail,
      picked: c.suggested,
      candidate: c,
    });
    const ours = candidates.filter((c) => c.ours);
    const others = candidates.filter((c) => !c.ours);
    const items: Item[] = [
      ...(ours.length ? [{ label: "Created by ACA Sandbox Runner", kind: vscode.QuickPickItemKind.Separator }] : []),
      ...ours.map(toItem),
      ...(others.length
        ? [{ label: "Not created by this extension (may belong to other apps or people)", kind: vscode.QuickPickItemKind.Separator }]
        : []),
      ...others.map(toItem),
    ];
    const suggested = candidates.filter((c) => c.suggested).length;
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      matchOnDescription: true,
      matchOnDetail: true,
      title: `Delete sandboxes in ${settings.sandboxGroup} (${sandboxes.length} in total)`,
      placeHolder: suggested
        ? `${suggested} pre-selected: stopped, created by this extension, not used by any workspace on this machine`
        : "Nothing is pre-selected. Pick the sandboxes to delete.",
    });
    const chosen = (picked ?? []).flatMap((item) => (item.candidate ? [item.candidate] : []));
    if (!chosen.length) return;

    const { message, detail } = deletionWarning(chosen);
    const confirm = chosen.length === 1 ? "Delete Sandbox" : `Delete ${chosen.length} Sandboxes`;
    if ((await vscode.window.showWarningMessage(message, { modal: true, detail }, confirm)) !== confirm) return;

    const results = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Deleting ${chosen.length} sandbox${chosen.length === 1 ? "" : "es"}…` },
      // Queued, so this workspace's sandbox isn't deleted in the middle of a run.
      () =>
        enqueue(() =>
          Promise.all(
            chosen.map(async (c) => {
              try {
                await client.sandboxes.delete(c.id);
              } catch (err) {
                if (!isNotFound(err)) return { id: c.id, error: errorMessage(err) };
              }
              return { id: c.id, error: undefined };
            }),
          ),
        ),
    );
    const deleted = results.filter((r) => !r.error).map((r) => r.id);
    const failed = results.filter((r) => r.error);
    if (deleted.includes(context.workspaceState.get<string>(currentKey) ?? "")) {
      await context.workspaceState.update(currentKey, undefined);
    }
    deleted.forEach((id) => log(`Deleted sandbox ${id}.`));
    failed.forEach((r) => log(`Could not delete sandbox ${r.id}: ${r.error}`));
    await afterSandboxesDeleted(context, deleted);

    if (failed.length) {
      const choice = await vscode.window.showErrorMessage(
        `Deleted ${deleted.length} of ${chosen.length} sandboxes. ${failed.length} could not be deleted: ${failed[0].error}`,
        "Show Output",
      );
      if (choice) output.show(true);
    } else {
      void vscode.window.showInformationMessage(`Deleted ${deleted.length} sandbox${deleted.length === 1 ? "" : "es"}.`);
    }
  } catch (err) {
    await reportError(err);
  }
}

/** Stops port forwards to deleted sandboxes and forgets them. */
async function afterSandboxesDeleted(context: vscode.ExtensionContext, ids: readonly string[]): Promise<void> {
  const gone = new Set(ids);
  for (const [port, forward] of [...forwards]) {
    if (gone.has(forward.sandboxId)) await stopForward(port);
  }
  await forgetSandboxes(context, ids);
  updateStatus(context);
  sandboxFiles.refresh();
}

// ── Which workspace on this machine reuses which sandbox ────────────────────
// Kept in global state so cleanup can tell sandboxes other workspaces still use from forgotten ones.
// One key per sandbox: windows share global state, and a single shared map written back whole by
// each window let one window's stale copy erase another's entries.

const KNOWN_SANDBOX_PREFIX = "acaSandbox.knownSandbox:";
/** 0.4.0 kept everything in one map under this key; migrated on activation. */
const LEGACY_KNOWN_SANDBOXES_KEY = "acaSandbox.knownSandboxes";

function knownSandboxes(context: vscode.ExtensionContext): Record<string, KnownSandbox> {
  const known: Record<string, KnownSandbox> = {};
  for (const key of context.globalState.keys()) {
    const entry = key.startsWith(KNOWN_SANDBOX_PREFIX) ? context.globalState.get<KnownSandbox>(key) : undefined;
    if (entry) known[key.slice(KNOWN_SANDBOX_PREFIX.length)] = entry;
  }
  return known;
}

async function rememberSandbox(context: vscode.ExtensionContext, id: string): Promise<void> {
  const entry: KnownSandbox = { workspace: workspaceLabel(), since: new Date().toISOString() };
  await context.globalState.update(KNOWN_SANDBOX_PREFIX + id, entry);
}

async function forgetSandboxes(context: vscode.ExtensionContext, ids: readonly string[]): Promise<void> {
  await Promise.all(ids.map((id) => context.globalState.update(KNOWN_SANDBOX_PREFIX + id, undefined)));
}

async function migrateKnownSandboxes(context: vscode.ExtensionContext): Promise<void> {
  const legacy = context.globalState.get<Record<string, KnownSandbox>>(LEGACY_KNOWN_SANDBOXES_KEY);
  if (!legacy) return;
  for (const [id, entry] of Object.entries(legacy)) {
    if (!context.globalState.get(KNOWN_SANDBOX_PREFIX + id)) {
      await context.globalState.update(KNOWN_SANDBOX_PREFIX + id, entry);
    }
  }
  await context.globalState.update(LEGACY_KNOWN_SANDBOXES_KEY, undefined);
}

function workspaceLabel(): string {
  return vscode.workspace.name ?? "a window without a folder";
}

/** Records this workspace's sandbox (also one remembered before the record existed). */
async function registerCurrentSandbox(context: vscode.ExtensionContext): Promise<void> {
  const settings = readGroupSettings();
  if (missingGroupSettings(settings).length) return;
  const id = context.workspaceState.get<string>(storeKey(settings));
  if (id && context.globalState.get<KnownSandbox>(KNOWN_SANDBOX_PREFIX + id)?.workspace !== workspaceLabel()) {
    await rememberSandbox(context, id);
  }
}

// ── Terminal ────────────────────────────────────────────────────────────────

const SANDBOX_TERMINAL_NAME = "ACA Sandbox";

function openTerminalCommand(context: vscode.ExtensionContext): void {
  const terminal = vscode.window.createTerminal(sandboxTerminalOptions(context));
  terminal.show();
}

function sandboxTerminalOptions(context: vscode.ExtensionContext): vscode.ExtensionTerminalOptions {
  const pty = new SandboxPseudoterminal(async ({ width, height, signal, status }) => {
    const settings = requireGroupSettings();
    const runnerSettings = readRunnerSettings();
    status(`Connecting to sandbox group ${settings.sandboxGroup}…`);
    // Serialized with runs so a terminal and a run don't both create the reused sandbox.
    const { sandbox, created } = await enqueue(() =>
      createRunner(context, settings).ensureReusable(runnerSettings, signal),
    );
    updateStatus(context);
    status(`${created ? "Created" : "Using"} sandbox ${sandbox.id}`);
    return getConnection(settings).openSession(sandbox.id, {
      command: readTerminalShell(),
      tty: true,
      width,
      height,
      environment: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      signal,
    });
  });
  return { name: SANDBOX_TERMINAL_NAME, pty, iconPath: new vscode.ThemeIcon("cloud") };
}

// ── Sandbox files in the Explorer ───────────────────────────────────────────

async function openFilesCommand(): Promise<void> {
  try {
    const settings = requireGroupSettings();
    const items: Array<vscode.QuickPickItem & { path?: string }> = [
      {
        label: SNIPPET_DIR,
        description: "your runs",
        detail: "Snippets you run, and files your code writes with relative paths (runs start here)",
        path: SNIPPET_DIR,
      },
      { label: "/root", description: "home folder", detail: "Mostly hidden shell config files", path: "/root" },
      { label: "/", description: "the whole file system", path: "/" },
      { label: "Other folder…" },
    ];
    const picked = await vscode.window.showQuickPick(items, { title: "Sandbox folder to show in the Explorer" });
    if (!picked) return;
    const path =
      picked.path ??
      (await vscode.window.showInputBox({
        title: "Sandbox folder to show in the Explorer",
        prompt: "Absolute path inside the sandbox",
        value: "/",
        validateInput: (v) => (v.trim().startsWith("/") ? undefined : "Enter an absolute path, e.g. /home"),
      }))?.trim();
    if (!path) return;

    const uri = sandboxUri(path);
    const existing = vscode.workspace.workspaceFolders?.find((f) => f.uri.toString() === uri.toString());
    if (existing) {
      await vscode.commands.executeCommand("workbench.view.explorer");
      return;
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Connecting to the sandbox…" },
      async () => {
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if (!(stat.type & vscode.FileType.Directory)) {
            throw new Error(`${path} in the sandbox is not a folder.`);
          }
        } catch (err) {
          if (path !== SNIPPET_DIR || !(err instanceof vscode.FileSystemError) || err.code !== "FileNotFound") throw err;
          await vscode.workspace.fs.createDirectory(uri); // not created until the first run
        }
      },
    );

    const name = `Sandbox (${settings.sandboxGroup}) ${path}`;
    const index = vscode.workspace.workspaceFolders?.length ?? 0;
    // Adding a second folder turns a single-folder window into a multi-root workspace, which
    // restarts extensions; the provider is registered on activation, so the folder keeps working.
    if (!vscode.workspace.updateWorkspaceFolders(index, 0, { uri, name })) {
      throw new Error("VS Code did not accept the new workspace folder.");
    }
    log(`Added sandbox folder ${path} to the workspace as "${name}".`);
    await vscode.commands.executeCommand("workbench.view.explorer");
  } catch (err) {
    await reportError(err);
  }
}

/** Resumes the reused sandbox (or creates one) for the file system and returns its ID. */
async function wakeSandboxForFiles(context: vscode.ExtensionContext): Promise<string> {
  const settings = requireGroupSettings();
  const { sandbox, created } = await enqueue(() =>
    createRunner(context, settings).ensureReusable(readRunnerSettings()),
  );
  updateStatus(context);
  if (created) {
    log(`Sandbox files: using new sandbox ${sandbox.id}.`);
    setTimeout(() => sandboxFiles.refresh(), 0); // everything listed so far came from the old one
  }
  return sandbox.id;
}

// ── Port forwarding ─────────────────────────────────────────────────────────

async function forwardPortCommand(context: vscode.ExtensionContext): Promise<void> {
  const input = await vscode.window.showInputBox({
    title: "Open Sandbox Port in Browser",
    prompt: "Port your app listens on inside the sandbox (it must listen on 0.0.0.0 or localhost)",
    value: "8000",
    validateInput: (v) => (/^\d+$/.test(v.trim()) && +v >= 1 && +v <= 65535 ? undefined : "Enter a port between 1 and 65535"),
  });
  if (!input) return;
  const port = Number(input.trim());

  const existing = forwards.get(port);
  if (existing) {
    await vscode.env.openExternal(vscode.Uri.parse(existing.url));
    return;
  }

  try {
    const settings = requireGroupSettings();
    const runnerSettings = readRunnerSettings();
    const runner = createRunner(context, settings);
    const { sandbox } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Preparing the sandbox…" },
      () => enqueue(() => runner.ensureReusable(runnerSettings)),
    );
    updateStatus(context);
    const client = getClient(settings);
    const forwarder = new PortForwarder(async () => {
      try {
        return await client.sandboxes.startPortForward(sandbox.id, port);
      } catch (err) {
        // The sandbox may have auto-suspended since forwarding started: resume it and retry once.
        log(`Port forward: ${errorMessage(err)}; making sure the sandbox is running.`);
        await enqueue(() => runner.ensureReusable(runnerSettings));
        return client.sandboxes.startPortForward(sandbox.id, port);
      }
    }, log);
    const localPort = await forwarder.listen(port);
    const external = await vscode.env.asExternalUri(vscode.Uri.parse(`http://localhost:${localPort}`));
    forwards.set(port, { forwarder, sandboxId: sandbox.id, url: external.toString(true) });
    updateStatus(context);
    log(`Forwarding sandbox port ${port} → http://localhost:${localPort}`);
    await vscode.env.openExternal(external);

    const stop = "Stop Forwarding";
    void vscode.window
      .showInformationMessage(
        `Sandbox port ${port} is open at http://localhost:${localPort}. Each new connection takes about a second to set up.`,
        stop,
      )
      .then(async (choice) => {
        if (choice === stop) await stopForward(port);
      });
  } catch (err) {
    await reportError(err);
  }
}

async function stopPortForwardCommand(): Promise<void> {
  if (!forwards.size) {
    void vscode.window.showInformationMessage("No sandbox ports are being forwarded.");
    return;
  }
  const items = [...forwards.entries()].map(([port, f]) => ({ label: `Sandbox port ${port}`, description: f.url, port }));
  const picked = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, { title: "Stop forwarding" });
  if (picked) await stopForward(picked.port);
}

async function stopForward(port: number): Promise<void> {
  const entry = forwards.get(port);
  if (!entry) return;
  forwards.delete(port);
  await entry.forwarder.stop();
  log(`Stopped forwarding sandbox port ${port}.`);
  refreshStatus?.();
}

// ── Status bar menu ─────────────────────────────────────────────────────────

async function menuCommand(): Promise<void> {
  const items: Array<vscode.QuickPickItem & { command: string }> = [
    { label: "$(play) Run Selection or File in Sandbox", command: "acaSandbox.runSelection" },
    { label: "$(terminal) Open Terminal in Sandbox", command: "acaSandbox.openTerminal" },
    { label: "$(folder-opened) Open Sandbox Files in Explorer…", command: "acaSandbox.openFiles" },
    { label: "$(globe) Open Sandbox Port in Browser…", command: "acaSandbox.forwardPort" },
    ...(forwards.size ? [{ label: "$(debug-disconnect) Stop Port Forwarding…", command: "acaSandbox.stopPortForward" }] : []),
    { label: "$(output) Show Output", command: "acaSandbox.showOutput" },
    { label: "$(cloud) Select Sandbox Group…", command: "acaSandbox.configure" },
    { label: "$(trash) Delete This Workspace's Sandbox…", command: "acaSandbox.resetSandbox" },
    { label: "$(clear-all) Clean Up Sandboxes in Group…", command: "acaSandbox.cleanUp" },
  ];
  const picked = await vscode.window.showQuickPick(items, { title: "ACA Sandbox" });
  if (picked) await vscode.commands.executeCommand(picked.command);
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
    sandboxFiles.refresh(); // the code may have written files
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
      set: async (id) => {
        const previous = context.workspaceState.get<string>(key);
        await context.workspaceState.update(key, id);
        if (previous && previous !== id) await forgetSandboxes(context, [previous]);
        if (id) await rememberSandbox(context, id);
      },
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
  const status = (err as { statusCode?: number } | undefined)?.statusCode;
  const actions =
    err instanceof ConfigurationMissingError
      ? ["Select Sandbox Group", "Show Output"]
      : status === 401 || status === 403
        ? ["Grant Me Access", "Show Output"]
        : ["Show Output"];
  const choice = await vscode.window.showErrorMessage(message, ...actions);
  if (choice === "Select Sandbox Group") {
    await vscode.commands.executeCommand("acaSandbox.configure");
  } else if (choice === "Grant Me Access") {
    await vscode.commands.executeCommand("acaSandbox.grantAccess");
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

/** Set on activation so helpers without the extension context can refresh the status bar. */
let refreshStatus: (() => void) | undefined;

function updateStatus(context: vscode.ExtensionContext): void {
  refreshStatus = () => updateStatus(context);
  const settings = readGroupSettings();
  if (missingGroupSettings(settings).length) {
    statusItem.hide();
    return;
  }
  const id = context.workspaceState.get<string>(storeKey(settings));
  const ports = [...forwards.keys()];
  statusItem.text =
    `$(cloud) ${settings.sandboxGroup}${id ? `: ${id.slice(0, 8)}` : ""}` +
    (ports.length ? ` $(globe) ${ports.join(",")}` : "");
  statusItem.tooltip =
    (id
      ? `ACA Sandbox ${id} in ${settings.sandboxGroup} (${settings.region}).`
      : `ACA Sandbox group ${settings.sandboxGroup} (${settings.region}). No sandbox yet.`) +
    (ports.length ? ` Forwarding port${ports.length > 1 ? "s" : ""} ${ports.join(", ")}.` : "") +
    " Click for actions.";
  statusItem.show();
}

async function updateContextKeys(): Promise<void> {
  await vscode.commands.executeCommand(
    "setContext",
    "acaSandbox.supportedLanguages",
    Object.keys(readRunnerSettings().runners),
  );
}
