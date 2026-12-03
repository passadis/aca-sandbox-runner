import * as vscode from "vscode";
import type { RunnerSettings } from "./sandboxService";

export const SECTION = "acaSandbox";

export interface GroupSettings {
  subscriptionId: string;
  resourceGroup: string;
  sandboxGroup: string;
  region: string;
  auth: "azureCli" | "vscode";
  tenantId: string;
}

export function readGroupSettings(): GroupSettings {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    subscriptionId: c.get<string>("subscriptionId", "").trim(),
    resourceGroup: c.get<string>("resourceGroup", "").trim(),
    sandboxGroup: c.get<string>("sandboxGroup", "").trim(),
    region: c.get<string>("region", "").trim(),
    auth: c.get<"azureCli" | "vscode">("auth", "azureCli"),
    tenantId: c.get<string>("tenantId", "").trim(),
  };
}

export function missingGroupSettings(s: GroupSettings): string[] {
  const required: Array<keyof GroupSettings> = ["subscriptionId", "resourceGroup", "sandboxGroup", "region"];
  return required.filter((key) => !s[key]);
}

export function readRunnerSettings(): RunnerSettings {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    diskImage: c.get<string>("diskImage", "ubuntu"),
    cpu: c.get<string>("cpu", "1000m"),
    memory: c.get<string>("memory", "2048Mi"),
    mode: c.get<"reuse" | "ephemeral">("sandboxMode", "reuse"),
    readyTimeoutMs: c.get<number>("readyTimeoutSeconds", 180) * 1000,
    execTimeoutMs: c.get<number>("execTimeoutSeconds", 120) * 1000,
    runners: c.get<Record<string, string>>("runners", {}),
    streamOutput: c.get<boolean>("streamOutput", true),
  };
}

/** Workspace settings when a folder is open (sandbox groups are often per-project), otherwise user settings. */
export function configTarget(): vscode.ConfigurationTarget {
  return vscode.workspace.workspaceFolders?.length
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
}

/** Executable for "Open Terminal in Sandbox" (one path: the service does no argument parsing). */
export function readTerminalShell(): string {
  return vscode.workspace.getConfiguration(SECTION).get<string>("terminalShell", "/bin/bash").trim() || "/bin/bash";
}
