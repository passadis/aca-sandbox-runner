import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Sandbox, SandboxState } from "@azure/containerapps-sandbox";
import { killTreeCommand, type RunnerSettings, type SandboxApi, SandboxRunner } from "../src/sandboxService";
import { ExecStreamStartError, type ExecStreamer } from "../src/execStream";
import { buildRunCommand, shellQuote, snippetPath, truncate } from "../src/runners";
import { formatForModel, formatForOutputPanel } from "../src/format";

/**
 * A stream that never finishes on its own and rejects once `signal` aborts. It holds a ref'd timer
 * meanwhile, like a real open socket: `AbortSignal.timeout()` timers are unref'd, so without one the
 * event loop can drain before the timeout fires and node:test cancels the test (seen on CI).
 */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    const keepAlive = setInterval(() => undefined, 1000);
    signal?.addEventListener("abort", () => {
      clearInterval(keepAlive);
      reject(signal.reason);
    }, { once: true });
  });
}

const settings: RunnerSettings = {
  diskImage: "ubuntu",
  cpu: "1000m",
  memory: "2048Mi",
  mode: "reuse",
  readyTimeoutMs: 60_000,
  execTimeoutMs: 10_000,
  runners: { python: "python3 {file}", shellscript: "bash {file}" },
  streamOutput: false,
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

function makeRunner(fake: FakeApi, initialId?: string, execStream?: ExecStreamer) {
  let stored = initialId;
  const runner = new SandboxRunner({
    api: fake.api(),
    execStream,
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

  it("resetReusable(expectedId) leaves a sandbox that replaced the confirmed one alone", async () => {
    const fake = new FakeApi();
    const { runner, getStored } = makeRunner(fake);
    await runner.run({ languageId: "python", code: "1" }, settings); // workspace now uses sb-1
    assert.equal(await runner.resetReusable("sb-old"), undefined);
    assert.equal(getStored(), "sb-1");
    assert.ok(!fake.calls.some((c) => c.startsWith("delete")), fake.calls.join("\n"));
    assert.equal(await runner.resetReusable("sb-1"), "sb-1");
    assert.ok(fake.calls.includes("delete sb-1"), fake.calls.join("\n"));
  });
});

describe("SandboxRunner streaming", () => {
  const streaming = { ...settings, streamOutput: true };

  it("streams output through onOutput and still returns the captured result", async () => {
    const fake = new FakeApi();
    const seen: string[] = [];
    const streamer: ExecStreamer = async (id, req) => {
      assert.equal(req.workingDirectory, "/tmp/aca-sandbox-runner");
      fake.calls.push(`stream ${id} ${req.command}`);
      req.onOutput?.("stdout", "a\n");
      req.onOutput?.("stderr", "b\n");
      return { exitCode: 3, stdout: "a\n", stderr: "b\n", executionTimeMs: 7 };
    };
    const { runner } = makeRunner(fake, undefined, streamer);
    const outcome = await runner.run(
      { languageId: "python", code: "x", onOutput: (s, t) => seen.push(`${s}:${t}`) },
      streaming,
    );
    assert.deepEqual(seen, ["stdout:a\n", "stderr:b\n"]);
    assert.equal(outcome.streamed, true);
    assert.equal(outcome.exitCode, 3);
    assert.ok(fake.calls.includes("stream sb-1 python3 /tmp/aca-sandbox-runner/snippet-run1.py"));
    assert.ok(!fake.calls.some((c) => c.startsWith("exec")));
  });

  it("uses buffered exec when streamOutput is off", async () => {
    const fake = new FakeApi();
    let streamed = false;
    const { runner } = makeRunner(fake, undefined, async () => {
      streamed = true;
      throw new Error("should not be called");
    });
    const outcome = await runner.run({ languageId: "python", code: "x" }, settings);
    assert.equal(streamed, false);
    assert.equal(outcome.streamed, false);
  });

  it("falls back to buffered exec when the stream cannot start", async () => {
    const fake = new FakeApi();
    const { runner } = makeRunner(fake, undefined, async () => {
      throw new ExecStreamStartError("upgrade rejected", { statusCode: 400 });
    });
    const outcome = await runner.run({ languageId: "python", code: "x" }, streaming);
    assert.equal(outcome.streamed, false);
    assert.equal(outcome.stdout, "hello\n");
  });

  it("does not re-run the code when the stream fails after it started", async () => {
    const fake = new FakeApi();
    const { runner } = makeRunner(fake, undefined, async () => {
      throw new Error("closed mid-run");
    });
    await assert.rejects(runner.run({ languageId: "python", code: "x" }, streaming), /closed mid-run/);
    assert.ok(!fake.calls.some((c) => c.startsWith("exec")));
  });

  it("kills the remote process and reports a timeout when the run exceeds execTimeout", async () => {
    const fake = new FakeApi();
    const hang: ExecStreamer = (_id, req) => hangUntilAborted(req.signal);
    const { runner } = makeRunner(fake, undefined, hang);
    await assert.rejects(
      runner.run({ languageId: "python", code: "x" }, { ...streaming, execTimeoutMs: 20 }),
      /exceeded the 0s execution timeout/,
    );
    assert.ok(fake.calls.includes(`exec sb-1 ${killTreeCommand("snippet-run1.py")}`), fake.calls.join("\n"));
  });

  it("kills the remote process when the user cancels, and rethrows the cancellation", async () => {
    const fake = new FakeApi();
    const abort = new AbortController();
    const hang: ExecStreamer = (_id, req) => {
      const pending = hangUntilAborted(req.signal);
      abort.abort(new Error("Cancelled by user."));
      return pending;
    };
    const { runner } = makeRunner(fake, undefined, hang);
    await assert.rejects(runner.run({ languageId: "python", code: "x", signal: abort.signal }, streaming), /Cancelled by user/);
    assert.ok(fake.calls.some((c) => c.includes("pgrep -f '[s]nippet-run1\\.py'")));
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
    streamed: false,
  };

  it("formats for the output panel", () => {
    const text = formatForOutputPanel("python", outcome);
    assert.match(text, /^✖ python · sandbox sb-1 \(new\) · 12 ms · exit 1/);
    assert.match(text, /── stdout ──\nout\n── stderr ──\nboom$/);
  });

  it("prints only the summary when the output was already streamed", () => {
    assert.equal(
      formatForOutputPanel("python", { ...outcome, streamed: true }),
      "✖ python · sandbox sb-1 (new) · 12 ms · exit 1",
    );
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
