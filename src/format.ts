// Pure formatting helpers (unit-tested).
import type { RunOutcome } from "./sandboxService";
import { truncate } from "./runners";

const OUTPUT_PANEL_LIMIT = 200_000;
const MODEL_LIMIT = 16_000;

export function formatForOutputPanel(languageId: string, outcome: RunOutcome): string {
  const status = outcome.exitCode === 0 ? "✔" : "✖";
  const lines = [
    `${status} ${languageId} · sandbox ${outcome.sandboxId}${outcome.createdSandbox ? " (new)" : ""} · ` +
      `${outcome.executionTimeMs} ms · exit ${outcome.exitCode}`,
  ];
  if (outcome.streamed) {
    // The output was already written to the panel as it arrived.
    return lines[0];
  }
  if (outcome.stdout) {
    lines.push("── stdout ──", truncate(outcome.stdout.replace(/\n$/, ""), OUTPUT_PANEL_LIMIT));
  }
  if (outcome.stderr) {
    lines.push("── stderr ──", truncate(outcome.stderr.replace(/\n$/, ""), OUTPUT_PANEL_LIMIT));
  }
  if (!outcome.stdout && !outcome.stderr) {
    lines.push("(no output)");
  }
  return lines.join("\n");
}

/** Compact, model-friendly result for the language model tool. */
export function formatForModel(outcome: RunOutcome): string {
  return JSON.stringify(
    {
      exitCode: outcome.exitCode,
      executionTimeMs: outcome.executionTimeMs,
      stdout: truncate(outcome.stdout, MODEL_LIMIT),
      stderr: truncate(outcome.stderr, MODEL_LIMIT),
    },
    null,
    2,
  );
}
