import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import {
  buildStdinScript,
  createExecSessionOpener,
  createExecStreamer,
  ExecStreamStartError,
  execStreamUrl,
  runExecStream,
} from "../src/execStream";

const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");
const frame = (type: string, extra: Record<string, unknown> = {}) =>
  // Mirrors the live service: every frame carries all envelope fields.
  JSON.stringify({ type, data: null, exitCode: null, start: null, resize: null, ...extra });

/** Behaviour of the fake server for one connection, keyed by the sandbox ID in the URL. */
type Scenario = (socket: WebSocket, received: unknown[]) => void;

describe("execStream (against a local fake of /exec/stream)", () => {
  let server: Server;
  let endpoint: string;
  const scenarios = new Map<string, Scenario>();
  const received = new Map<string, unknown[]>();
  const authHeaders = new Map<string, string | undefined>();

  before(async () => {
    server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      const id = /\/sandboxes\/([^/]+)\/exec\/stream/.exec(req.url ?? "")?.[1] ?? "";
      if (id === "forbidden") {
        socket.end("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 6\r\n\r\ndenied");
        return;
      }
      authHeaders.set(id, req.headers.authorization);
      wss.handleUpgrade(req, socket, head, (ws) => {
        const messages: unknown[] = [];
        received.set(id, messages);
        let onStart: (() => void) | undefined = () => scenarios.get(id)?.(ws, messages);
        ws.on("message", (raw) => {
          messages.push(JSON.parse(raw.toString()));
          // Act once both the start and stdin messages have arrived, like the real server.
          if (messages.length === 2 && onStart) {
            const run = onStart;
            onStart = undefined;
            run();
          }
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const streamer = () =>
    createExecStreamer({
      credential: { getToken: async () => ({ token: "tok", expiresOnTimestamp: Date.now() + 60_000 }) },
      endpoint,
      subscriptionId: "sub",
      resourceGroup: "rg",
      sandboxGroup: "grp",
    });

  it("sends start + stdin, streams chunks in order, and resolves with the exit code", async () => {
    scenarios.set("ok", (ws) => {
      ws.send(frame("session_id", { data: "sess-1" }));
      ws.send(frame("stdout", { data: b64("out 1\n") }));
      ws.send(frame("stderr", { data: b64("err 1\n") }));
      ws.send(frame("stdout", { data: b64("out 2\n") }));
      ws.send(frame("exit_code", { exitCode: 7 }));
      ws.close(1000, "Process exited");
    });
    const chunks: string[] = [];
    const result = await streamer()("ok", {
      command: "python3 /tmp/x.py",
      workingDirectory: "/tmp/dir",
      onOutput: (stream, text) => chunks.push(`${stream}:${text}`),
    });

    assert.deepEqual(chunks, ["stdout:out 1\n", "stderr:err 1\n", "stdout:out 2\n"]);
    assert.equal(result.exitCode, 7);
    assert.equal(result.stdout, "out 1\nout 2\n");
    assert.equal(result.stderr, "err 1\n");
    assert.equal(authHeaders.get("ok"), "Bearer tok");

    const [start, stdin] = received.get("ok") as Array<{ type: string; start?: unknown; data?: string }>;
    assert.deepEqual(start, { type: "start", start: { command: "/bin/sh", tty: false } });
    assert.equal(stdin.type, "stdin");
    assert.equal(
      Buffer.from(stdin.data!, "base64").toString(),
      "cd /tmp/dir || exit 126\nexec /bin/sh -c 'python3 /tmp/x.py' </dev/null\n",
    );
  });

  it("decodes UTF-8 characters split across frames", async () => {
    const bytes = Buffer.from("héllo €\n");
    scenarios.set("utf8", (ws) => {
      ws.send(frame("session_id", { data: "s" }));
      ws.send(frame("stdout", { data: b64(bytes.subarray(0, 2)) })); // splits "é"
      ws.send(frame("stdout", { data: b64(bytes.subarray(2, 8)) })); // splits "€"
      ws.send(frame("stdout", { data: b64(bytes.subarray(8)) }));
      ws.send(frame("exit_code", { exitCode: 0 }));
    });
    const result = await streamer()("utf8", { command: "true" });
    assert.equal(result.stdout, "héllo €\n");
  });

  it("caps captured output but still forwards every chunk", async () => {
    scenarios.set("big", (ws) => {
      ws.send(frame("session_id", { data: "s" }));
      ws.send(frame("stdout", { data: b64("abcdef") }));
      ws.send(frame("stdout", { data: b64("ghij") }));
      ws.send(frame("exit_code", { exitCode: 0 }));
    });
    let forwarded = "";
    const result = await streamer()("big", {
      command: "true",
      maxCapturedChars: 4,
      onOutput: (_s, t) => (forwarded += t),
    });
    assert.equal(forwarded, "abcdefghij");
    assert.equal(result.stdout, "abcd\n… [6 more characters not captured]");
  });

  it("rejects with ExecStreamStartError when the server errors before the session starts", async () => {
    scenarios.set("bad-start", (ws) => {
      ws.send(frame("error", { data: "First message must be type 'start' with exec configuration" }));
      ws.close(1000, "Process exited");
    });
    await assert.rejects(streamer()("bad-start", { command: "true" }), (err: unknown) => {
      assert.ok(err instanceof ExecStreamStartError);
      assert.match((err as Error).message, /First message must be type 'start'/);
      return true;
    });
  });

  it("rejects with ExecStreamStartError carrying the HTTP status when the upgrade is refused", async () => {
    await assert.rejects(streamer()("forbidden", { command: "true" }), (err: unknown) => {
      assert.ok(err instanceof ExecStreamStartError);
      assert.equal((err as ExecStreamStartError).statusCode, 403);
      return true;
    });
  });

  it("rejects with a plain Error when the socket closes mid-run (no safe fallback)", async () => {
    scenarios.set("drop", (ws) => {
      ws.send(frame("session_id", { data: "s" }));
      ws.send(frame("stdout", { data: b64("partial") }));
      ws.close(1011, "boom");
    });
    await assert.rejects(streamer()("drop", { command: "true" }), (err: unknown) => {
      assert.ok(!(err instanceof ExecStreamStartError));
      assert.match((err as Error).message, /closed before the process reported an exit code \(code 1011, boom\)/);
      return true;
    });
  });

  it("rejects promptly with the abort reason when cancelled mid-run", async () => {
    const abort = new AbortController();
    scenarios.set("hang", (ws) => {
      ws.send(frame("session_id", { data: "s" }));
      ws.send(frame("stdout", { data: b64("working…\n") }));
    });
    const started = Date.now();
    await assert.rejects(
      streamer()("hang", {
        command: "sleep 100",
        signal: abort.signal,
        onOutput: () => abort.abort(new Error("Cancelled by user.")),
      }),
      /Cancelled by user/,
    );
    assert.ok(Date.now() - started < 2000);
  });

  it("runs an interactive tty session: start options, stdin, resize, exit code", async () => {
    const seen: unknown[] = [];
    scenarios.set("tty", (ws) => {
      ws.send(frame("session_id", { data: "s" }));
      ws.send(frame("stdout", { data: b64("root ➜ / $ ") }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; data?: string; resize?: unknown };
        seen.push(msg.type === "stdin" ? `stdin:${Buffer.from(msg.data!, "base64").toString()}` : msg);
        if (msg.type === "stdin" && Buffer.from(msg.data!, "base64").toString() === "exit\r") {
          ws.send(frame("stdout", { data: b64("exit\r\n") }));
          ws.send(frame("exit_code", { exitCode: 0 }));
        }
      });
    });
    const open = createExecSessionOpener({
      credential: { getToken: async () => ({ token: "tok", expiresOnTimestamp: Date.now() + 60_000 }) },
      endpoint,
      subscriptionId: "sub",
      resourceGroup: "rg",
      sandboxGroup: "grp",
    });
    const session = await open("tty", {
      command: "/bin/bash",
      tty: true,
      width: 100,
      height: 30,
      environment: { TERM: "xterm-256color" },
    });
    let screen = "";
    session.onOutput = (_s, t) => (screen += t);
    session.write("ls\r"); // queued until the socket opens
    await session.started;
    session.resize(140, 45);
    session.write("exit\r");
    assert.equal(await session.exited, 0);

    const [start, firstStdin] = received.get("tty") as Array<{ type: string; start?: unknown; data?: string }>;
    assert.deepEqual(start, {
      type: "start",
      start: { command: "/bin/bash", tty: true, width: 100, height: 30, environment: { TERM: "xterm-256color" } },
    });
    assert.equal(Buffer.from(firstStdin.data!, "base64").toString(), "ls\r");
    assert.deepEqual(seen, [{ type: "resize", resize: { width: 140, height: 45 } }, "stdin:exit\r"]);
    assert.equal(screen, "root ➜ / $ exit\r\n");
  });

  it("refuses to start when the signal is already aborted", async () => {
    await assert.rejects(
      runExecStream(`${endpoint.replace("http", "ws")}/x`, "tok", {
        command: "true",
        signal: AbortSignal.abort(new Error("nope")),
      }),
      /nope/,
    );
  });
});

describe("execStream helpers", () => {
  it("builds the regional wss URL", () => {
    assert.equal(
      execStreamUrl(
        {
          credential: { getToken: async () => null },
          endpoint: "https://management.eastus2.azuredevcompute.io",
          subscriptionId: "s",
          resourceGroup: "r g",
          sandboxGroup: "g",
        },
        "id-1",
      ),
      "wss://management.eastus2.azuredevcompute.io/subscriptions/s/resourceGroups/r%20g/sandboxGroups/g" +
        "/sandboxes/id-1/exec/stream?api-version=2026-09-01-preview",
    );
  });

  it("quotes the command and redirects stdin from /dev/null", () => {
    assert.equal(buildStdinScript("echo 'hi'"), `exec /bin/sh -c 'echo '\\''hi'\\''' </dev/null\n`);
  });
});
