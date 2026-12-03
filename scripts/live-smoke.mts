// Live smoke test against a real sandbox group, using the same SandboxRunner the extension uses.
// Not part of `npm test` (it creates a billable sandbox). Usage:
//
//   ACA_SUBSCRIPTION=<sub> ACA_RESOURCE_GROUP=<rg> ACA_GROUP=<group> ACA_REGION=<region> \
//     node --import tsx scripts/live-smoke.mts [--buffered] [--keep]
//
// --buffered  use the request/response `exec` instead of live streaming
// --keep      leave the sandbox running afterwards (its ID is stored in .smoke-sandbox-id)

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { AzureCliCredential } from "@azure/identity";
import { endpointForRegion, SandboxGroupClient } from "@azure/containerapps-sandbox";
import { SandboxRunner, type RunnerSettings } from "../src/sandboxService.ts";
import { createExecStreamer } from "../src/execStream.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing environment variable ${name}`);
    process.exit(2);
  }
  return value;
};

const ID_FILE = ".smoke-sandbox-id";
const args = new Set(process.argv.slice(2));
const conn = {
  credential: new AzureCliCredential(),
  endpoint: endpointForRegion(env("ACA_REGION")),
  subscriptionId: env("ACA_SUBSCRIPTION"),
  resourceGroup: env("ACA_RESOURCE_GROUP"),
  sandboxGroup: env("ACA_GROUP"),
};
const client = new SandboxGroupClient(conn.credential, conn.endpoint, conn.subscriptionId, conn.resourceGroup, conn.sandboxGroup);

const settings: RunnerSettings = {
  diskImage: process.env.ACA_DISK ?? "ubuntu",
  cpu: "1000m",
  memory: "2048Mi",
  mode: "reuse",
  readyTimeoutMs: 180_000,
  execTimeoutMs: 120_000,
  runners: { python: "python3 {file}", javascript: "node {file}", shellscript: "bash {file}" },
  streamOutput: !args.has("--buffered"),
};

const t0 = Date.now();
const log = (m: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const runner = new SandboxRunner({
  api: client.sandboxes,
  store: {
    get: () => (existsSync(ID_FILE) ? readFileSync(ID_FILE, "utf8").trim() || undefined : undefined),
    set: async (id) => (id ? writeFileSync(ID_FILE, id) : rmSync(ID_FILE, { force: true })),
  },
  log,
  execStream: createExecStreamer(conn),
});

const cases: Array<{ languageId: string; code: string; timeoutMs?: number }> = [
  { languageId: "shellscript", code: "uname -sr; command -v python3 node bash; echo \"cwd=$(pwd)\"" },
  {
    languageId: "python",
    code: "import sys, time\nfor i in range(5):\n    print(f'tick {i}', flush=True)\n    time.sleep(1)\nprint('to stderr', file=sys.stderr)\nprint('ünïcödé ✓ €')\nsys.exit(3)",
  },
  // Would hang forever without the </dev/null redirect (there is no stdin-EOF message).
  { languageId: "python", code: "import sys\nprint('stdin bytes:', len(sys.stdin.read()))" },
  // Must be killed remotely after the 4s timeout.
  { languageId: "shellscript", code: "echo start; sleep 30; echo SHOULD_NOT_PRINT", timeoutMs: 4_000 },
];

let sandboxId: string | undefined;
for (const c of cases) {
  log(`── ${c.languageId}${c.timeoutMs ? ` (timeout ${c.timeoutMs / 1000}s)` : ""}`);
  let lastChunkAt = 0;
  try {
    const outcome = await runner.run(
      {
        languageId: c.languageId,
        code: c.code,
        onOutput: (stream, text) => {
          const at = ((Date.now() - t0) / 1000).toFixed(1);
          lastChunkAt = Date.now();
          process.stdout.write(text.replace(/^(?=.)/gm, `  [+${at}s] ${stream}| `));
        },
      },
      { ...settings, execTimeoutMs: c.timeoutMs ?? settings.execTimeoutMs },
    );
    sandboxId = outcome.sandboxId;
    log(`exit=${outcome.exitCode} time=${outcome.executionTimeMs}ms streamed=${outcome.streamed}`);
    if (!outcome.streamed) {
      if (outcome.stdout) console.log(outcome.stdout.replace(/^(?=.)/gm, "  stdout| "));
      if (outcome.stderr) console.log(outcome.stderr.replace(/^(?=.)/gm, "  stderr| "));
    }
  } catch (err) {
    log(`FAILED: ${(err as Error).message}`);
  }
  void lastChunkAt;
}

if (sandboxId) {
  const ps = await client.sandboxes.exec(sandboxId, { command: "ps -eo pid,args | grep -E '[s]leep 30|[s]nippet-' || echo none" });
  log(`leftover snippet processes: ${ps.stdout.trim()}`);
}

if (!args.has("--keep")) {
  log(`Deleted sandbox ${await runner.resetReusable()}`);
}
