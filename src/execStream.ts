// Live exec over the sandbox data plane's `/exec/stream` WebSocket: streamed runs and interactive terminals.
//
// The SDK's `sandboxes.getExecStream()` targets this route but is a generated HTTP GET that
// resolves to `void`; it never hands back a socket (see the SDK README, "Stream operations").
// So we open the WebSocket ourselves, the same way the SDK's handwritten `startPortForward` does:
// `wss://<regional endpoint>/…/sandboxes/{id}/exec/stream?api-version=…` + `Authorization: Bearer`.
//
// Wire protocol (verified against germanywestcentral, api-version 2026-09-01-preview):
//   client → {"type":"start","start":{"command":"/bin/sh","tty":false}}   must be the first message;
//            `command` is ONE executable path: no arguments, no shell parsing.
//            Optional: "environment":{K:V}, and for tty:true "width"/"height".
//   client → {"type":"stdin","data":"<base64>"}
//   client → {"type":"resize","resize":{"width":W,"height":H}}            (tty sessions)
//   server → {"type":"session_id","data":"<uuid>"}
//   server → {"type":"stdout"|"stderr","data":"<base64>"}               chunks arrive as produced
//   server → {"type":"exit_code","exitCode":<n>}                         then close 1000 "Process exited"
//   server → {"type":"error","data":"<plain text>"}                      then close
// With tty:true everything arrives as stdout with CRLF line endings, and Ctrl-C (0x03 on stdin)
// interrupts the foreground process. There is no stdin-EOF message, and closing the socket does
// NOT kill the remote process.
// No `vscode` import: unit-tested against a local WebSocket server.

import WebSocket from "ws";
import type { TokenCredential } from "@azure/core-auth";
import { DATA_PLANE_SCOPE } from "@azure/containerapps-sandbox";
import { shellQuote } from "./runners";

export const EXEC_STREAM_API_VERSION = "2026-09-01-preview";
const HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CAPTURED_CHARS = 1_000_000;

export type OutputStreamName = "stdout" | "stderr";
export type OutputListener = (stream: OutputStreamName, text: string) => void;

/**
 * Raised when the stream failed before the remote process started (bad upgrade, auth, protocol),
 * so the caller can safely fall back to the non-streaming `exec`.
 */
export class ExecStreamStartError extends Error {
  readonly statusCode?: number;
  constructor(message: string, options?: { statusCode?: number; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = "ExecStreamStartError";
    this.statusCode = options?.statusCode;
  }
}

export interface ExecStreamConnection {
  credential: TokenCredential;
  /** Regional data-plane endpoint, e.g. `endpointForRegion("eastus2")`. */
  endpoint: string;
  subscriptionId: string;
  resourceGroup: string;
  sandboxGroup: string;
  apiVersion?: string;
  scope?: string;
}

export function execStreamUrl(conn: ExecStreamConnection, sandboxId: string): string {
  const url = new URL(conn.endpoint);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  const seg = encodeURIComponent;
  url.pathname =
    `/subscriptions/${seg(conn.subscriptionId)}/resourceGroups/${seg(conn.resourceGroup)}` +
    `/sandboxGroups/${seg(conn.sandboxGroup)}/sandboxes/${seg(sandboxId)}/exec/stream`;
  url.search = "";
  url.searchParams.set("api-version", conn.apiVersion ?? EXEC_STREAM_API_VERSION);
  return url.toString();
}

async function bearerToken(conn: ExecStreamConnection, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const token = await conn.credential.getToken(conn.scope ?? DATA_PLANE_SCOPE, { abortSignal: signal });
  if (!token?.token) {
    throw new ExecStreamStartError("No access token was returned for the sandbox data plane.");
  }
  return token.token;
}

// ── Sessions ────────────────────────────────────────────────────────────────

export interface ExecSessionOptions {
  /** One executable path (the service does no argument parsing). */
  command: string;
  tty?: boolean;
  width?: number;
  height?: number;
  environment?: Record<string, string>;
  signal?: AbortSignal;
  handshakeTimeoutMs?: number;
}

interface ServerMessage {
  type?: string;
  data?: string | null;
  exitCode?: number | null;
}

/**
 * One process running in the sandbox over `/exec/stream`.
 * Errors before the process starts reject with {@link ExecStreamStartError}; later failures with a plain Error.
 */
export class ExecSession {
  /** Resolves once the server reports a session ID (the process has started). */
  readonly started: Promise<void>;
  /** Resolves with the exit code; rejects on error, unexpected close, or abort. */
  readonly exited: Promise<number>;
  /** Receives decoded output as it arrives. Set it before the first `await`. */
  onOutput?: OutputListener;

  private readonly socket: WebSocket;
  private readonly decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  private readonly pending: string[] = [];
  private readonly startTimer: NodeJS.Timeout;
  private readonly signal?: AbortSignal;
  private isOpen = false;
  private isStarted = false;
  private settled = false;
  private resolveStarted!: () => void;
  private rejectStarted!: (err: Error) => void;
  private resolveExited!: (code: number) => void;
  private rejectExited!: (err: Error) => void;

  constructor(url: string, bearer: string, private readonly options: ExecSessionOptions) {
    this.started = new Promise((resolve, reject) => {
      this.resolveStarted = resolve;
      this.rejectStarted = reject;
    });
    this.exited = new Promise((resolve, reject) => {
      this.resolveExited = resolve;
      this.rejectExited = reject;
    });
    // Callers may await only one of the two; never surface the other as an unhandled rejection.
    this.started.catch(() => undefined);
    this.exited.catch(() => undefined);

    const timeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.startTimer = setTimeout(
      () => this.fail(new ExecStreamStartError(`Exec stream did not start within ${timeoutMs / 1000}s.`)),
      timeoutMs,
    );
    this.signal = options.signal;
    this.signal?.addEventListener("abort", this.onAbort, { once: true });

    this.socket = new WebSocket(url, { headers: { Authorization: `Bearer ${bearer}` }, handshakeTimeout: timeoutMs });
    this.socket.on("unexpected-response", (_req, res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (body.length < 2000) body += chunk;
      });
      res.on("end", () =>
        this.fail(
          new ExecStreamStartError(
            `Exec stream upgrade was rejected (HTTP ${res.statusCode})${body ? `: ${body.slice(0, 500)}` : ""}`,
            { statusCode: res.statusCode },
          ),
        ),
      );
      res.on("error", (e) => this.fail(new ExecStreamStartError(e.message, { statusCode: res.statusCode, cause: e })));
    });
    this.socket.on("open", this.onOpen);
    this.socket.on("message", this.onMessage);
    this.socket.on("error", (err) => this.fail(this.errorFor(`Exec stream connection failed: ${err.message}`, err)));
    this.socket.on("close", (code, reason) => {
      const why = reason.toString() || "no reason";
      this.fail(this.errorFor(`Exec stream closed before the process reported an exit code (code ${code}, ${why}).`));
    });
    if (this.signal?.aborted) this.onAbort();
  }

  /** Sends input to the process. Queued until the socket is open. */
  write(data: string | Uint8Array): void {
    if (this.settled) return;
    const message = JSON.stringify({ type: "stdin", data: Buffer.from(data).toString("base64") });
    if (this.isOpen) this.socket.send(message);
    else this.pending.push(message);
  }

  /** Resizes the PTY (tty sessions only). */
  resize(width: number, height: number): void {
    if (this.settled || !this.isOpen || width < 1 || height < 1) return;
    this.socket.send(JSON.stringify({ type: "resize", resize: { width, height } }));
  }

  /** Drops the connection. The remote process keeps running unless the caller kills it. */
  terminate(reason: Error = new Error("The session was closed.")): void {
    this.fail(reason);
  }

  private onOpen = () => {
    if (this.settled) return;
    this.isOpen = true;
    const { command, tty = false, width, height, environment } = this.options;
    const start: Record<string, unknown> = { command, tty };
    if (tty && width && height) {
      start.width = width;
      start.height = height;
    }
    if (environment && Object.keys(environment).length) start.environment = environment;
    this.socket.send(JSON.stringify({ type: "start", start }));
    for (const message of this.pending.splice(0)) this.socket.send(message);
  };

  private onMessage = (raw: WebSocket.RawData, isBinary: boolean) => {
    if (this.settled) return;
    let msg: ServerMessage;
    try {
      if (isBinary) throw new Error("binary frame");
      msg = JSON.parse(rawToBuffer(raw).toString("utf8")) as ServerMessage;
    } catch {
      this.fail(this.errorFor("Malformed message on the exec stream."));
      return;
    }
    switch (msg.type) {
      case "session_id":
        this.isStarted = true;
        clearTimeout(this.startTimer);
        this.resolveStarted();
        return;
      case "stdout":
      case "stderr":
        if (typeof msg.data === "string" && msg.data) {
          this.emit(msg.type, this.decoders[msg.type].decode(Buffer.from(msg.data, "base64"), { stream: true }));
        }
        return;
      case "exit_code":
        if (typeof msg.exitCode !== "number") {
          this.fail(this.errorFor("Exec stream sent an exit_code message without a code."));
          return;
        }
        this.emit("stdout", this.decoders.stdout.decode());
        this.emit("stderr", this.decoders.stderr.decode());
        this.settle();
        this.resolveStarted(); // no-op if already started
        this.resolveExited(msg.exitCode);
        return;
      case "error":
        this.fail(this.errorFor(`Sandbox exec stream error: ${msg.data ?? "unknown error"}`));
        return;
      default:
        // Unknown control messages are ignored for forward compatibility.
        return;
    }
  };

  private onAbort = () => {
    const reason: unknown = this.signal?.reason;
    this.fail(reason instanceof Error ? reason : new Error("The run was cancelled."));
  };

  private emit(stream: OutputStreamName, text: string): void {
    if (!text) return;
    try {
      this.onOutput?.(stream, text);
    } catch {
      // A faulty listener must not break the session.
    }
  }

  private errorFor(message: string, cause?: unknown): Error {
    return this.isStarted ? new Error(message, { cause }) : new ExecStreamStartError(message, { cause });
  }

  private fail(err: Error): void {
    if (this.settled) return;
    this.settle();
    this.rejectStarted(err);
    this.rejectExited(err);
  }

  private settle(): void {
    this.settled = true;
    clearTimeout(this.startTimer);
    this.signal?.removeEventListener("abort", this.onAbort);
    this.socket.removeAllListeners();
    this.socket.on("error", () => undefined); // late errors after settling are irrelevant
    // terminate(), not close(): the server never answers the close frame (observed ~7s → 1006).
    this.socket.terminate();
  }
}

export function openExecSession(url: string, bearer: string, options: ExecSessionOptions): ExecSession {
  options.signal?.throwIfAborted();
  return new ExecSession(url, bearer, options);
}

export type ExecSessionOpener = (sandboxId: string, options: ExecSessionOptions) => Promise<ExecSession>;

export function createExecSessionOpener(conn: ExecStreamConnection): ExecSessionOpener {
  return async (sandboxId, options) =>
    openExecSession(execStreamUrl(conn, sandboxId), await bearerToken(conn, options.signal), options);
}

// ── One-shot streamed runs ──────────────────────────────────────────────────

export interface ExecStreamRequest {
  /** Shell command line, run with `/bin/sh -c` (same shell the non-streaming `exec` uses). */
  command: string;
  workingDirectory?: string;
  signal?: AbortSignal;
  /** Called with decoded text as soon as each chunk arrives. */
  onOutput?: OutputListener;
  /** Per-stream cap on what is kept for the returned result (the listener still sees everything). */
  maxCapturedChars?: number;
}

export interface ExecStreamResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  executionTimeMs: number;
}

export type ExecStreamer = (sandboxId: string, request: ExecStreamRequest) => Promise<ExecStreamResult>;

export function createExecStreamer(conn: ExecStreamConnection): ExecStreamer {
  return async (sandboxId, request) =>
    runExecStream(execStreamUrl(conn, sandboxId), await bearerToken(conn, request.signal), request);
}

/**
 * The script fed to `/bin/sh` over stdin. `exec` makes the command's exit code the session's exit
 * code, and `</dev/null` matters: there is no stdin-EOF message, so a snippet reading stdin
 * would otherwise hang until the run times out.
 */
export function buildStdinScript(command: string, workingDirectory?: string): string {
  const cd = workingDirectory ? `cd ${shellQuote(workingDirectory)} || exit 126\n` : "";
  return `${cd}exec /bin/sh -c ${shellQuote(command)} </dev/null\n`;
}

export async function runExecStream(
  url: string,
  bearer: string,
  request: ExecStreamRequest,
): Promise<ExecStreamResult> {
  const maxChars = request.maxCapturedChars ?? DEFAULT_MAX_CAPTURED_CHARS;
  const captured = { stdout: new Capture(maxChars), stderr: new Capture(maxChars) };
  const session = openExecSession(url, bearer, { command: "/bin/sh", tty: false, signal: request.signal });
  session.onOutput = (stream, text) => {
    captured[stream].add(text);
    request.onOutput?.(stream, text);
  };
  session.write(buildStdinScript(request.command, request.workingDirectory));

  let startedAt = 0;
  void session.started.then(() => (startedAt = Date.now()), () => undefined);
  const exitCode = await session.exited;
  return {
    exitCode,
    stdout: captured.stdout.text(),
    stderr: captured.stderr.text(),
    executionTimeMs: startedAt ? Date.now() - startedAt : 0,
  };
}

function rawToBuffer(raw: WebSocket.RawData): Buffer {
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
}

/** Keeps the first `max` characters of a stream and counts what was dropped. */
class Capture {
  private readonly parts: string[] = [];
  private length = 0;
  private dropped = 0;
  constructor(private readonly max: number) {}

  add(text: string): void {
    const room = this.max - this.length;
    if (room <= 0) {
      this.dropped += text.length;
      return;
    }
    const kept = text.length <= room ? text : text.slice(0, room);
    this.parts.push(kept);
    this.length += kept.length;
    this.dropped += text.length - kept.length;
  }

  text(): string {
    const body = this.parts.join("");
    return this.dropped ? `${body}\n… [${this.dropped} more characters not captured]` : body;
  }
}
