import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Sandbox, SandboxState } from "@azure/containerapps-sandbox";
import { type RunnerSettings, type SandboxApi, SandboxRunner } from "../src/sandboxService";
import { buildRunCommand, shellQuote, snippetPath, truncate } from "../src/runners";
import { formatForModel, formatForOutputPanel } from "../src/format";

const settings: RunnerSettings = {
  diskImage: "ubuntu",
  cpu: "1000m",
  memory: "2048Mi",
  mode: "reuse",
  readyTimeoutMs: 60_000,
  execTimeoutMs: 10_000,
  runners: { python: "python3 {file}", shellscript: "bash {file}" },
};

/** In-memory fake of the SDK's `sandboxes` operations. */
class FakeApi {
  sandboxes = new Map<string, { state: SandboxState; pendingGets: SandboxState[] }>();
  calls: string[] = [];
  files = new Map<string, string>();
  private counter = 0;
  /** States returned by successive get() calls after create/resume, before Running. */
  startupStates: SandboxState[] = ["Creating"];

  api(): SandboxApi {
    return {
      create: async () => {
        const id = `sb-${++this.counter}`;
        this.calls.push(`create ${id}`);
        this.sandboxes.set(id, { state: "Creating", pendingGets: [...this.startupStates] });
        return this.toSandbox(id);
      },
      get: async (id: string) => {
        this.calls.push(`get ${id}`);
        const sb = this.sandboxes.get(id);
        if (!sb) throw Object.assign(new Error("not found"), { statusCode: 404 });
        const next = sb.pendingGets.shift();
        sb.state = next ?? (sb.state === "Creating" ? "Running" : sb.state);
        return this.toSandbox(id);
      },
      resume: async (id: string) => {
        this.calls.push(`resume ${id}`);
        const sb = this.sandboxes.get(id)!;
        sb.state = "Creating";
        return this.toSandbox(id);
      },
      delete: async (id: string) => {
        this.calls.push(`delete ${id}`);
        if (!this.sandboxes.delete(id)) throw Object.assign(new Error("not found"), { statusCode: 404 });
      },
      writeFile: async (id: string, path: string, content: unknown) => {
        this.calls.push(`write ${id} ${path}`);
        this.files.set(path, new TextDecoder().decode(content as Uint8Array));
        return {} as never;
      },
      exec: async (id: string, body: { command: string }) => {
        this.calls.push(`exec ${id} ${body.command}`);
        return { exitCode: 0, stdout: "hello\n", stderr: "", executionTimeMs: 42 };
      },
    } as unknown as SandboxApi;
  }

  private toSandbox(id: string): Sandbox {
    const sb = this.sandboxes.get(id)!;
    return { id, state: sb.state, sourcesRef: {}, resources: { cpu: "1000m", memory: "2048Mi" } } as Sandbox;
  }
}

function makeRunner(fake: FakeApi, initialId?: string) {
  let stored = initialId;
  const runner = new SandboxRunner({
    api: fake.api(),
    store: { get: () => stored, set: async (id) => void (stored = id) },
    log: () => undefined,
    sleep: async () => undefined,
    newRunId: () => "run1",
  });
  return { runner, getStored: () => stored };
}

describe("SandboxRunner", () => {
  it("creates a sandbox, waits for Running, uploads and runs the snippet", async () => {
    const fake = new FakeApi();
    fake.startupStates = ["Creating", "Creating"];
    const { runner, getStored } = makeRunner(fake);

    const outcome = await runner.run({ languageId: "python", code: "print('hello')" }, settings);

    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.stdout, "hello\n");
    assert.equal(outcome.sandboxId, "sb-1");
    assert.equal(outcome.createdSandbox, true);
    assert.equal(getStored(), "sb-1");
    assert.equal(fake.files.get("/tmp/aca-sandbox-runner/snippet-run1.py"), "print('hello')");
    assert.ok(fake.calls.includes("exec sb-1 python3 /tmp/aca-sandbox-runner/snippet-run1.py"));
  });

  it("reuses a remembered Running sandbox without creating a new one", async () => {
    const fake = new FakeApi();
    const { runner } = makeRunner(fake);
    await runner.run({ languageId: "python", code: "1" }, settings);
    const second = await runner.run({ languageId: "python", code: "2" }, settings);

    assert.equal(second.createdSandbox, false);
    assert.equal(fake.calls.filter((c) => c.startsWith("create")).length, 1);
  });

  it("resumes a stopped sandbox", async () => {
    const fake = new FakeApi();
    const { runner } = makeRunner(fake);
    await runner.run({ languageId: "python", code: "1" }, settings);
    fake.sandboxes.get("sb-1")!.state = "Stopped";

    const outcome = await runner.run({ languageId: "python", code: "2" }, settings);
    assert.equal(outcome.sandboxId, "sb-1");
    assert.ok(fake.calls.includes("resume sb-1"));
  });

  it("creates a new sandbox when the remembered one was deleted", async () => {
    const fake = new FakeApi();
    const { runner, getStored } = makeRunner(fake, "gone");
    const outcome = await runner.run({ languageId: "python", code: "1" }, settings);
    assert.equal(outcome.sandboxId, "sb-1");
    assert.equal(getStored(), "sb-1");
  });

  it("deletes the sandbox after the run in ephemeral mode", async () => {
    const fake = new FakeApi();
    const { runner, getStored } = makeRunner(fake);
    await runner.run({ languageId: "shellscript", code: "echo hi" }, { ...settings, mode: "ephemeral" });
    assert.ok(fake.calls.includes("delete sb-1"));
    assert.equal(getStored(), undefined);
  });

  it("fails before creating anything when the language has no runner", async () => {
    const fake = new FakeApi();
    const { runner } = makeRunner(fake);
    await assert.rejects(runner.run({ languageId: "cobol", code: "x" }, settings), /No runner configured/);
    assert.equal(fake.calls.length, 0);
  });

  it("times out and cleans up when the sandbox never becomes Running", async () => {
    const fake = new FakeApi();
    fake.startupStates = Array(100).fill("Creating");
    const { runner } = makeRunner(fake);
    await assert.rejects(
      runner.run({ languageId: "python", code: "1" }, { ...settings, readyTimeoutMs: 0 }),
      /was not Running/,
    );
    assert.ok(fake.calls.includes("delete sb-1"));
  });

  it("resetReusable deletes and forgets the sandbox", async () => {
    const fake = new FakeApi();
    const { runner, getStored } = makeRunner(fake);
    await runner.run({ languageId: "python", code: "1" }, settings);
    assert.equal(await runner.resetReusable(), "sb-1");
    assert.equal(getStored(), undefined);
    assert.equal(await runner.resetReusable(), undefined);
  });
});

describe("runners", () => {
  it("builds commands and quotes unusual paths", () => {
    assert.equal(buildRunCommand("python", "/tmp/a.py", settings.runners), "python3 /tmp/a.py");
    assert.equal(buildRunCommand("python", "/tmp/a b.py", settings.runners), "python3 '/tmp/a b.py'");
    assert.throws(() => buildRunCommand("python", "/x", { python: "python3" }), /\{file\}/);
  });

  it("escapes single quotes", () => {
    assert.equal(shellQuote("it's"), `'it'\\''s'`);
  });

  it("sanitises run IDs in snippet paths", () => {
    assert.equal(snippetPath("python", "a/b;c"), "/tmp/aca-sandbox-runner/snippet-abc.py");
  });

  it("truncates long text", () => {
    assert.equal(truncate("abcdef", 3), "abc\n… [3 more characters truncated]");
    assert.equal(truncate("abc", 3), "abc");
  });
});

describe("format", () => {
  const outcome = {
    exitCode: 1,
    stdout: "out\n",
    stderr: "boom\n",
    executionTimeMs: 12,
    sandboxId: "sb-1",
    command: "python3 x.py",
    createdSandbox: true,
  };

  it("formats for the output panel", () => {
    const text = formatForOutputPanel("python", outcome);
    assert.match(text, /^✖ python · sandbox sb-1 \(new\) · 12 ms · exit 1/);
    assert.match(text, /── stdout ──\nout\n── stderr ──\nboom$/);
  });

  it("formats JSON for the model", () => {
    assert.deepEqual(JSON.parse(formatForModel(outcome)), {
      exitCode: 1,
      executionTimeMs: 12,
      stdout: "out\n",
      stderr: "boom\n",
    });
  });
});
