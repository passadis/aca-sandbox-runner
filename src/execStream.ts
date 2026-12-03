// Live-streaming exec over the sandbox data plane's `/exec/stream` WebSocket.
//
// The SDK's `sandboxes.getExecStream()` targets this route but is a generated HTTP GET that
// resolves to `void`; it never hands back a socket (see the SDK README, "Stream operations").
// So we open the WebSocket ourselves, the same way the SDK's handwritten `startPortForward` does:
// `wss://<regional endpoint>/…/sandboxes/{id}/exec/stream?api-version=…` + `Authorization: Bearer`.
//
// Wire protocol (verified against germanywestcentral, api-version 2026-09-01-preview):
//   client → {"type":"start","start":{"command":"/bin/sh","tty":false}}   must be the first message;
//            `command` is ONE executable path: no arguments, no shell parsing.
//   client → {"type":"stdin","data":"<base64>"}
//   server → {"type":"session_id","data":"<uuid>"}
//   server → {"type":"stdout"|"stderr","data":"<base64>"}               chunks arrive as produced
//   server → {"type":"exit_code","exitCode":<n>}                         then close 1000 "Process exited"
//   server → {"type":"error","data":"<plain text>"}                      then close
// There is no stdin-EOF message, and closing the socket does NOT kill the remote process.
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

export function createExecStreamer(conn: ExecStreamConnection): ExecStreamer {
  return async (sandboxId, request) => {
    request.signal?.throwIfAborted();
    const token = await conn.credential.getToken(conn.scope ?? DATA_PLANE_SCOPE, {
      abortSignal: request.signal,
    });
    if (!token?.token) {
      throw new ExecStreamStartError("No access token was returned for the sandbox data plane.");
    }
    return runExecStream(execStreamUrl(conn, sandboxId), token.token, request);
  };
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

/**
 * The script fed to `/bin/sh` over stdin. `exec` makes the command's exit code the session's exit
 * code, and `</dev/null` matters: there is no stdin-EOF message, so a snippet reading stdin
 * would otherwise hang until the run times out.
 */
export function buildStdinScript(command: string, workingDirectory?: string): string {
  const cd = workingDirectory ? `cd ${shellQuote(workingDirectory)} || exit 126\n` : "";
  return `${cd}exec /bin/sh -c ${shellQuote(command)} </dev/null\n`;
}

interface ServerMessage {
  type?: string;
  data?: string | null;
  exitCode?: number | null;
}

export function runExecStream(url: string, bearerToken: string, request: ExecStreamRequest): Promise<ExecStreamResult> {
  const maxChars = request.maxCapturedChars ?? DEFAULT_MAX_CAPTURED_CHARS;
  const signal = request.signal;

  return new Promise<ExecStreamResult>((resolve, reject) => {
    signal?.throwIfAborted();
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${bearerToken}` },
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });

    const captured = { stdout: new Capture(maxChars), stderr: new Capture(maxChars) };
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    let started = false;
    let startedAt = 0;
    let settled = false;

    const startTimer = setTimeout(
      () => fail(new ExecStreamStartError(`Exec stream did not start within ${HANDSHAKE_TIMEOUT_MS / 1000}s.`)),
      HANDSHAKE_TIMEOUT_MS,
    );

    const cleanup = () => {
      clearTimeout(startTimer);
      signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      socket.on("error", () => undefined); // late errors after settling are irrelevant
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      // terminate(), not close(): the server never answers the close frame (observed ~7s → 1006).
      socket.terminate();
      reject(err);
    };
    const emit = (stream: OutputStreamName, text: string) => {
      if (!text) return;
      captured[stream].add(text);
      try {
        request.onOutput?.(stream, text);
      } catch {
        // A faulty listener must not break the run.
      }
    };
    const flushDecoders = () => {
      emit("stdout", decoders.stdout.decode());
      emit("stderr", decoders.stderr.decode());
    };
    const onAbort = () => fail(abortReason(signal));
    signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("unexpected-response", (_req, res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (body.length < 2000) body += chunk;
      });
      res.on("end", () =>
        fail(
          new ExecStreamStartError(
            `Exec stream upgrade was rejected (HTTP ${res.statusCode})${body ? `: ${body.slice(0, 500)}` : ""}`,
            { statusCode: res.statusCode },
          ),
        ),
      );
      res.on("error", (e) => fail(new ExecStreamStartError(e.message, { statusCode: res.statusCode, cause: e })));
    });

    socket.on("open", () => {
      const start = { type: "start", start: { command: "/bin/sh", tty: false } };
      const stdin = {
        type: "stdin",
        data: Buffer.from(buildStdinScript(request.command, request.workingDirectory), "utf8").toString("base64"),
      };
      socket.send(JSON.stringify(start));
      socket.send(JSON.stringify(stdin));
    });

    socket.on("message", (raw, isBinary) => {
      if (settled) return;
      let msg: ServerMessage;
      try {
        if (isBinary) throw new Error("binary frame");
        msg = JSON.parse(rawToBuffer(raw).toString("utf8")) as ServerMessage;
      } catch {
        fail(errorFor(started, "Malformed message on the exec stream."));
        return;
      }
      switch (msg.type) {
        case "session_id":
          started = true;
          startedAt = Date.now();
          clearTimeout(startTimer);
          return;
        case "stdout":
        case "stderr":
          if (typeof msg.data === "string" && msg.data) {
            emit(msg.type, decoders[msg.type].decode(Buffer.from(msg.data, "base64"), { stream: true }));
          }
          return;
        case "exit_code": {
          if (typeof msg.exitCode !== "number") {
            fail(errorFor(started, "Exec stream sent an exit_code message without a code."));
            return;
          }
          flushDecoders();
          settled = true;
          cleanup();
          socket.terminate();
          resolve({
            exitCode: msg.exitCode,
            stdout: captured.stdout.text(),
            stderr: captured.stderr.text(),
            executionTimeMs: startedAt ? Date.now() - startedAt : 0,
          });
          return;
        }
        case "error":
          fail(errorFor(started, `Sandbox exec stream error: ${msg.data ?? "unknown error"}`));
          return;
        default:
          // Unknown control messages are ignored for forward compatibility.
          return;
      }
    });

    socket.on("error", (err) => fail(errorFor(started, `Exec stream connection failed: ${err.message}`, err)));
    socket.on("close", (code, reason) => {
      const why = reason.toString() || "no reason";
      fail(errorFor(started, `Exec stream closed before the process reported an exit code (code ${code}, ${why}).`));
    });
  });
}

function errorFor(started: boolean, message: string, cause?: unknown): Error {
  return started ? new Error(message, { cause }) : new ExecStreamStartError(message, { cause });
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error("The run was cancelled.");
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
