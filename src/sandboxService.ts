// Core logic for getting a ready sandbox and running a snippet in it.
// Deliberately free of `vscode` imports so it can be unit-tested with a fake API.

import type {
  ExecResult,
  Sandbox,
  SandboxesOperations,
  SandboxState,
} from "@azure/containerapps-sandbox";
import { buildRunCommand, SNIPPET_DIR, snippetPath } from "./runners";

/** The subset of the SDK's `sandboxes` operations this extension uses. */
export type SandboxApi = Pick<
  SandboxesOperations,
  "create" | "get" | "delete" | "resume" | "exec" | "writeFile"
>;

/** Where the reused sandbox ID is remembered (VS Code workspaceState in production). */
export interface SandboxIdStore {
  get(): string | undefined;
  set(id: string | undefined): Promise<void>;
}

export interface RunnerSettings {
  diskImage: string;
  cpu: string;
  memory: string;
  mode: "reuse" | "ephemeral";
  readyTimeoutMs: number;
  execTimeoutMs: number;
  runners: Record<string, string>;
}

export interface RunRequest {
  languageId: string;
  code: string;
  signal?: AbortSignal;
}

export interface RunOutcome extends ExecResult {
  sandboxId: string;
  command: string;
  /** True when the sandbox was created for this run. */
  createdSandbox: boolean;
}

export type Logger = (message: string) => void;

export interface ServiceDeps {
  api: SandboxApi;
  store: SandboxIdStore;
  log: Logger;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  newRunId?: () => string;
}

const RESUMABLE: ReadonlySet<SandboxState> = new Set(["Stopped", "Idle"]);
const TRANSITIONAL: ReadonlySet<SandboxState> = new Set(["Creating", "Stopping"]);
const POLL_INTERVAL_MS = 2000;

export class SandboxRunner {
  private readonly api: SandboxApi;
  private readonly store: SandboxIdStore;
  private readonly log: Logger;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly newRunId: () => string;

  constructor(deps: ServiceDeps) {
    this.api = deps.api;
    this.store = deps.store;
    this.log = deps.log;
    this.sleep = deps.sleep ?? defaultSleep;
    this.newRunId = deps.newRunId ?? (() => crypto.randomUUID().slice(0, 8));
  }

  async run(request: RunRequest, settings: RunnerSettings): Promise<RunOutcome> {
    // Validate the runner before spending money on a sandbox.
    const filePath = snippetPath(request.languageId, this.newRunId());
    const command = buildRunCommand(request.languageId, filePath, settings.runners);

    const { sandbox, created } =
      settings.mode === "reuse"
        ? await this.getOrCreateReusable(settings, request.signal)
        : { sandbox: await this.createAndWait(settings, request.signal), created: true };

    try {
      this.log(`Uploading snippet to ${filePath}`);
      await this.api.writeFile(sandbox.id, filePath, new TextEncoder().encode(request.code), {
        createDirs: true,
        abortSignal: request.signal,
      });

      this.log(`Running: ${command}`);
      const execSignal = combineSignals(request.signal, AbortSignal.timeout(settings.execTimeoutMs));
      const result = await this.api.exec(
        sandbox.id,
        { command, workingDirectory: SNIPPET_DIR },
        { abortSignal: execSignal },
      );
      return { ...result, sandboxId: sandbox.id, command, createdSandbox: created };
    } finally {
      if (settings.mode === "ephemeral") {
        this.log(`Deleting ephemeral sandbox ${sandbox.id}`);
        await this.api.delete(sandbox.id).catch((err: unknown) => {
          this.log(`Warning: failed to delete sandbox ${sandbox.id}: ${errorMessage(err)}`);
        });
      }
    }
  }

  /** Deletes the remembered sandbox, if any. Returns the deleted ID. */
  async resetReusable(): Promise<string | undefined> {
    const id = this.store.get();
    if (!id) {
      return undefined;
    }
    try {
      await this.api.delete(id);
    } catch (err) {
      if (!isNotFound(err)) {
        throw err;
      }
    }
    await this.store.set(undefined);
    return id;
  }

  private async getOrCreateReusable(
    settings: RunnerSettings,
    signal?: AbortSignal,
  ): Promise<{ sandbox: Sandbox; created: boolean }> {
    const existingId = this.store.get();
    if (existingId) {
      try {
        const existing = await this.api.get(existingId, { abortSignal: signal });
        if (existing.state === "StopFailed") {
          this.log(`Sandbox ${existingId} is in StopFailed state; creating a new one.`);
        } else {
          if (existing.state && RESUMABLE.has(existing.state)) {
            this.log(`Resuming sandbox ${existingId} (was ${existing.state})`);
            await this.api.resume(existingId, { abortSignal: signal });
          }
          const ready = await this.waitForRunning(existingId, settings.readyTimeoutMs, signal);
          return { sandbox: ready, created: false };
        }
      } catch (err) {
        if (!isNotFound(err)) {
          throw err;
        }
        this.log(`Remembered sandbox ${existingId} no longer exists; creating a new one.`);
      }
      await this.store.set(undefined);
    }

    const sandbox = await this.createAndWait(settings, signal);
    await this.store.set(sandbox.id);
    return { sandbox, created: true };
  }

  private async createAndWait(settings: RunnerSettings, signal?: AbortSignal): Promise<Sandbox> {
    this.log(`Creating sandbox from public image "${settings.diskImage}" (${settings.cpu}, ${settings.memory})`);
    const created = await this.api.create(
      {
        sourcesRef: { diskImage: { name: settings.diskImage, isPublic: true } },
        resources: { cpu: settings.cpu, memory: settings.memory },
        labels: { createdBy: "aca-sandbox-runner" },
      },
      { abortSignal: signal },
    );
    this.log(`Created sandbox ${created.id} (state: ${created.state ?? "unknown"})`);
    if (created.state === "Running") {
      return created;
    }
    try {
      return await this.waitForRunning(created.id, settings.readyTimeoutMs, signal);
    } catch (err) {
      // Don't leak a half-started sandbox when the user cancels or it never becomes ready.
      await this.api.delete(created.id).catch(() => undefined);
      throw err;
    }
  }

  /** `create` and `resume` return before the sandbox is ready, so poll until Running. */
  async waitForRunning(id: string, timeoutMs: number, signal?: AbortSignal): Promise<Sandbox> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const sandbox = await this.api.get(id, { abortSignal: signal });
      if (sandbox.state === "Running") {
        return sandbox;
      }
      if (sandbox.state === "StopFailed") {
        throw new Error(`Sandbox ${id} entered StopFailed state.`);
      }
      if (sandbox.state && !TRANSITIONAL.has(sandbox.state) && !RESUMABLE.has(sandbox.state)) {
        this.log(`Sandbox ${id} reported unexpected state "${sandbox.state}"; still waiting.`);
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Sandbox ${id} was not Running after ${Math.round(timeoutMs / 1000)}s (last state: ${sandbox.state ?? "unknown"}).`,
        );
      }
      await this.sleep(POLL_INTERVAL_MS, signal);
    }
  }
}

export function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { statusCode?: number }).statusCode === 404;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
