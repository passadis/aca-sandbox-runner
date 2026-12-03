// Choosing, creating and getting access to a sandbox group.
import * as vscode from "vscode";
import { createArmClient } from "./client";
import { ArmError, sandboxGroupResourceId, type SandboxGroupInfo, type SubscriptionInfo } from "./azureResources";
import { configTarget, type GroupSettings, readGroupSettings, SECTION } from "./config";
import { errorMessage } from "./sandboxService";

export interface GroupCommandDeps {
  log(message: string): void;
  reportError(err: unknown): Promise<void>;
  /** Makes a cheap data-plane call to the configured group; throws (e.g. 403) when it fails. */
  checkAccess(settings: GroupSettings): Promise<void>;
}

const OFFICIAL_EXTENSION_ID = "ms-azuretools.vscode-azurecontainerapps";
const OFFICIAL_CREATE_COMMAND = "containerApps.sandboxes.createGroup";
const PORTAL_URL = "https://containerapps.azure.com/sandbox-groups";

type GroupPick = vscode.QuickPickItem & { group?: SandboxGroupInfo; action?: "create" | "manual" };

/** "ACA Sandbox: Select Sandbox Group…" — subscription → group, with create/manual escape hatches. */
export async function selectGroupCommand(deps: GroupCommandDeps): Promise<void> {
  try {
    const current = readGroupSettings();
    const arm = createArmClient(current);

    const subscriptions = await withProgress("Loading your Azure subscriptions…", (signal) =>
      arm.listSubscriptions(signal),
    );
    if (!subscriptions.length) {
      const choice = await vscode.window.showWarningMessage(
        "No Azure subscriptions were found for the signed-in account. Sign in with `az login`, or enter the group details manually.",
        "Enter Manually",
      );
      if (choice) await enterGroupManuallyCommand();
      return;
    }
    const subscription = await pickSubscription(subscriptions, current.subscriptionId);
    if (!subscription) return;

    const groups = await withProgress(`Loading sandbox groups in ${subscription.name}…`, (signal) =>
      arm.listSandboxGroups(subscription.subscriptionId, signal),
    );
    const picked = await vscode.window.showQuickPick<GroupPick>(groupItems(groups, current), {
      title: `Sandbox groups in ${subscription.name}`,
      placeHolder: groups.length ? "Choose the sandbox group to run code in" : "This subscription has no sandbox groups yet",
      matchOnDescription: true,
      ignoreFocusOut: true,
    });
    if (!picked) return;
    if (picked.action === "create") return createGroupCommand(deps);
    if (picked.action === "manual") return enterGroupManuallyCommand();
    if (picked.group) await useGroup(picked.group, deps);
  } catch (err) {
    await deps.reportError(err);
  }
}

/** "ACA Sandbox: Create Sandbox Group…" — delegates to the official Azure Container Apps extension. */
export async function createGroupCommand(deps: GroupCommandDeps): Promise<void> {
  if (!vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID)) {
    const install = "Install Azure Container Apps Extension";
    const portal = "Open Azure Portal";
    const choice = await vscode.window.showInformationMessage(
      "Sandbox groups are created with Microsoft's Azure Container Apps extension (or in the Azure portal). " +
        "Install the extension to create one without leaving VS Code?",
      { modal: true },
      install,
      portal,
    );
    if (choice === portal) {
      await vscode.env.openExternal(vscode.Uri.parse(PORTAL_URL));
      return;
    }
    if (choice !== install) return;
    try {
      await vscode.commands.executeCommand("workbench.extensions.installExtension", OFFICIAL_EXTENSION_ID);
    } catch (err) {
      await deps.reportError(err);
      return;
    }
  }

  deps.log("Opening the Azure Container Apps extension's \"Create Sandbox Group\" wizard.");
  try {
    await vscode.commands.executeCommand(OFFICIAL_CREATE_COMMAND);
  } catch (err) {
    deps.log(`Create Sandbox Group did not complete: ${errorMessage(err)}`);
    return;
  }
  // The wizard doesn't return the new group, so let the user pick it (the picker then checks access).
  const choice = await vscode.window.showInformationMessage(
    "If you created a sandbox group, select it now to start running code in it.",
    "Select Sandbox Group",
  );
  if (choice) await selectGroupCommand(deps);
}

/** "ACA Sandbox: Grant Me Access to the Sandbox Group" — assigns the data-plane role to the signed-in user. */
export async function grantAccessCommand(deps: GroupCommandDeps, settingsArg?: GroupSettings): Promise<boolean> {
  const settings = settingsArg ?? readGroupSettings();
  if (!settings.subscriptionId || !settings.resourceGroup || !settings.sandboxGroup) {
    void vscode.window.showWarningMessage("Select a sandbox group first.");
    return false;
  }
  const scope = sandboxGroupResourceId(settings.subscriptionId, settings.resourceGroup, settings.sandboxGroup);
  try {
    const created = await withProgress(`Granting you access to ${settings.sandboxGroup}…`, (signal) =>
      createArmClient(settings).grantSandboxDataOwner(scope, signal),
    );
    deps.log(
      created
        ? `Assigned "Container Apps SandboxGroup Data Owner" on ${settings.sandboxGroup} to you.`
        : `You already have "Container Apps SandboxGroup Data Owner" on ${settings.sandboxGroup}.`,
    );
    void vscode.window.showInformationMessage(
      created
        ? `You now have access to "${settings.sandboxGroup}". Azure can take a few minutes to apply it; if a run is still denied, try again shortly.`
        : `You already have access to "${settings.sandboxGroup}". If runs are still denied, Azure may still be applying it; try again in a few minutes.`,
    );
    return true;
  } catch (err) {
    if (err instanceof ArmError && err.statusCode === 403) {
      const command =
        `az role assignment create --role "Container Apps SandboxGroup Data Owner" ` +
        `--assignee-object-id <your-object-id> --assignee-principal-type User --scope "${scope}"`;
      const copy = "Copy Command for an Admin";
      const choice = await vscode.window.showErrorMessage(
        `You can't assign roles on "${settings.sandboxGroup}" (that needs Owner or User Access Administrator). ` +
          "Ask an administrator to grant you the \"Container Apps SandboxGroup Data Owner\" role.",
        copy,
      );
      if (choice === copy) {
        let objectId = "<your-object-id>";
        try {
          objectId = await createArmClient(settings).signedInPrincipalId();
        } catch {
          // Keep the placeholder.
        }
        await vscode.env.clipboard.writeText(command.replace("<your-object-id>", objectId));
        void vscode.window.showInformationMessage("Copied the role assignment command to the clipboard.");
      }
      return false;
    }
    await deps.reportError(err);
    return false;
  }
}

/** "ACA Sandbox: Enter Sandbox Group Details Manually…" — the original four-prompt flow. */
export async function enterGroupManuallyCommand(): Promise<void> {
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

  await saveGroupSettings(subscriptionId.trim(), resourceGroup.trim(), sandboxGroup.trim(), region.trim().toLowerCase());
  void vscode.window.showInformationMessage(`ACA Sandbox configured for group "${sandboxGroup.trim()}".`);
}

async function useGroup(group: SandboxGroupInfo, deps: GroupCommandDeps): Promise<void> {
  if (group.provisioningState && group.provisioningState !== "Succeeded") {
    void vscode.window.showWarningMessage(
      `Sandbox group "${group.name}" is ${group.provisioningState}. It may not accept sandboxes until provisioning succeeds.`,
    );
  }
  await saveGroupSettings(group.subscriptionId, group.resourceGroup, group.name, group.location);
  deps.log(`Selected sandbox group ${group.name} (${group.resourceGroup}, ${group.location}).`);

  const settings = readGroupSettings();
  try {
    await withProgress(`Checking your access to ${group.name}…`, () => deps.checkAccess(settings));
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 401 || status === 403) {
      const grant = "Grant Me Access";
      const choice = await vscode.window.showWarningMessage(
        `You selected "${group.name}", but you don't have data access to it yet ` +
          `(the "Container Apps SandboxGroup Data Owner" role).`,
        grant,
      );
      if (choice === grant) await grantAccessCommand(deps, settings);
      return;
    }
    await deps.reportError(err);
    return;
  }
  void vscode.window.showInformationMessage(
    `Using sandbox group "${group.name}". Run a file with Ctrl+Alt+Shift+R or open a terminal in the sandbox.`,
  );
}

async function pickSubscription(
  subscriptions: SubscriptionInfo[],
  currentId: string,
): Promise<SubscriptionInfo | undefined> {
  if (subscriptions.length === 1) return subscriptions[0];
  const items = subscriptions
    .map((s) => ({
      label: s.name,
      description: s.subscriptionId === currentId ? `${s.subscriptionId} (current)` : s.subscriptionId,
      subscription: s,
    }))
    .sort((a, b) => Number(b.subscription.subscriptionId === currentId) - Number(a.subscription.subscriptionId === currentId));
  const picked = await vscode.window.showQuickPick(items, {
    title: "Azure subscription with your sandbox group",
    matchOnDescription: true,
    ignoreFocusOut: true,
  });
  return picked?.subscription;
}

function groupItems(groups: SandboxGroupInfo[], current: GroupSettings): GroupPick[] {
  const items: GroupPick[] = groups.map((g) => {
    const isCurrent =
      g.name === current.sandboxGroup &&
      g.resourceGroup.toLowerCase() === current.resourceGroup.toLowerCase() &&
      g.subscriptionId === current.subscriptionId;
    return {
      label: `${isCurrent ? "$(check) " : ""}${g.name}`,
      description: `${g.resourceGroup} · ${g.location}`,
      detail: g.provisioningState && g.provisioningState !== "Succeeded" ? `State: ${g.provisioningState}` : undefined,
      group: g,
    };
  });
  items.push(
    { label: "", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(add) Create a new sandbox group…", action: "create" },
    { label: "$(edit) Enter details manually…", action: "manual" },
  );
  return items;
}

async function saveGroupSettings(subscriptionId: string, resourceGroup: string, sandboxGroup: string, region: string) {
  const config = vscode.workspace.getConfiguration(SECTION);
  const target = configTarget();
  await config.update("subscriptionId", subscriptionId, target);
  await config.update("resourceGroup", resourceGroup, target);
  await config.update("sandboxGroup", sandboxGroup, target);
  await config.update("region", region, target);
}

function withProgress<T>(title: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return Promise.resolve(
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (_p, token) => {
      const abort = new AbortController();
      const sub = token.onCancellationRequested(() => abort.abort(new Error("Cancelled by user.")));
      return task(abort.signal).finally(() => sub.dispose());
    }),
  );
}
