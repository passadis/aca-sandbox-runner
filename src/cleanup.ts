// Which sandboxes in a group are safe to suggest for deletion, and how to describe them.
// Deliberately free of `vscode` imports so it can be unit-tested.

import type { Sandbox } from "@azure/containerapps-sandbox";
import { SANDBOX_LABELS } from "./sandboxService";

/** A sandbox some workspace on this machine reuses (kept in the extension's global state). */
export interface KnownSandbox {
  workspace: string;
  since: string;
}

export interface CleanupContext {
  /** The sandbox this workspace reuses, if any. */
  currentId?: string;
  /** Sandboxes reused by workspaces on this machine, by ID. */
  known: Readonly<Record<string, KnownSandbox>>;
  now: number;
}

export interface CleanupCandidate {
  id: string;
  /** Created by this extension (carries {@link SANDBOX_LABELS}). */
  ours: boolean;
  thisWorkspace: boolean;
  /** Another workspace on this machine reuses it. */
  usedBy?: string;
  /** Pre-selected: stopped, ours, and no workspace on this machine uses it. */
  suggested: boolean;
  label: string;
  description: string;
  detail: string;
}

const STOPPED = new Set(["Stopped", "Idle"]);

export function isOurs(sandbox: Pick<Sandbox, "labels">): boolean {
  return Object.entries(SANDBOX_LABELS).every(([k, v]) => sandbox.labels?.[k] === v);
}

/**
 * Describes every sandbox in the group, ours first. Only stopped sandboxes this extension created
 * that no workspace on this machine uses are suggested; everything else needs a deliberate pick.
 */
export function cleanupCandidates(sandboxes: readonly Sandbox[], context: CleanupContext): CleanupCandidate[] {
  const candidates = sandboxes.map((sandbox): CleanupCandidate & { sortKey: number } => {
    const ours = isOurs(sandbox);
    const thisWorkspace = sandbox.id === context.currentId;
    const usedBy = thisWorkspace ? undefined : context.known[sandbox.id]?.workspace;
    const stopped = STOPPED.has(sandbox.state ?? "");
    const stoppedAt = Date.parse(sandbox.stateDetails?.stoppedAt ?? "");

    const status = stopped
      ? `${sandbox.state}${Number.isFinite(stoppedAt) ? ` ${ago(stoppedAt, context.now)}` : ""}`
      : (sandbox.state ?? "unknown state");
    const use = thisWorkspace ? "this workspace" : usedBy ? `reused by workspace "${usedBy}"` : undefined;

    const facts: string[] = [];
    const created = Date.parse(sandbox.createdAt ?? "");
    if (Number.isFinite(created)) facts.push(`created ${ago(created, context.now)}`);
    if (!ours) facts.push(labelsText(sandbox.labels));
    if (sandbox.ports?.length) facts.push(`${sandbox.ports.length} port${sandbox.ports.length > 1 ? "s" : ""} exposed`);
    if (sandbox.coldStorageSizeInMb) facts.push(`${sandbox.coldStorageSizeInMb} MB stored`);
    const autoDelete = sandbox.lifecycle?.autoDelete;
    if (autoDelete?.enabled && autoDelete.deleteIntervalInDays) {
      facts.push(`auto-deletes after ${autoDelete.deleteIntervalInDays} days idle`);
    }

    return {
      id: sandbox.id,
      ours,
      thisWorkspace,
      usedBy,
      suggested: ours && stopped && !thisWorkspace && !usedBy,
      label: `${stopped ? "$(debug-pause)" : "$(vm-running)"} ${sandbox.id.slice(0, 8)}`,
      description: [status, use].filter(Boolean).join(" · "),
      detail: facts.join(" · "),
      // Longest-stopped first; running sandboxes last.
      sortKey: stopped ? (Number.isFinite(stoppedAt) ? stoppedAt : 0) : Number.MAX_SAFE_INTEGER,
    };
  });
  candidates.sort((a, b) => Number(b.ours) - Number(a.ours) || Number(b.suggested) - Number(a.suggested) || a.sortKey - b.sortKey);
  return candidates.map(({ sortKey: _sortKey, ...candidate }) => candidate);
}

/** The confirmation shown before deleting the picked sandboxes. */
export function deletionWarning(picked: readonly CleanupCandidate[]): { message: string; detail: string } {
  const n = picked.length;
  const notOurs = picked.filter((c) => !c.ours).length;
  const inUse = picked.filter((c) => c.usedBy).length;
  const lines = [
    `Their files, installed packages and running processes are deleted. This cannot be undone.`,
  ];
  if (notOurs) {
    lines.push(
      `⚠ ${notOurs === n ? (n === 1 ? "It was" : "They were") : `${notOurs} of them ${notOurs === 1 ? "was" : "were"}`} not created by ACA Sandbox Runner and may belong to another app or person.`,
    );
  }
  if (inUse) {
    lines.push(`${inUse === 1 ? "One is" : `${inUse} are`} reused by another workspace on this machine, which will get a new sandbox.`);
  }
  if (picked.some((c) => c.thisWorkspace)) {
    lines.push("One is this workspace's sandbox; the next run creates a new one.");
  }
  return { message: `Delete ${n} sandbox${n === 1 ? "" : "es"}?`, detail: lines.join("\n\n") };
}

export function ago(timestamp: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - timestamp) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function labelsText(labels: Record<string, string> | undefined): string {
  const entries = Object.entries(labels ?? {});
  return entries.length ? `labels ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}` : "no labels";
}
