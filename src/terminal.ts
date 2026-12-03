// "Open Terminal in Sandbox": a VS Code pseudoterminal bridged to an interactive PTY session
// on the sandbox's `/exec/stream` WebSocket (tty:true; resize and Ctrl-C verified live).
import * as vscode from "vscode";
import type { ExecSession } from "./execStream";
import { errorMessage } from "./sandboxService";

export interface TerminalConnectOptions {
  width: number;
  height: number;
  signal: AbortSignal;
  /** Progress lines shown in the terminal while the sandbox is prepared. */
  status(message: string): void;
}

/** Prepares the sandbox and opens the shell session. */
export type TerminalConnector = (options: TerminalConnectOptions) => Promise<ExecSession>;

const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

export class SandboxPseudoterminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;

  private session?: ExecSession;
  private readonly abort = new AbortController();
  private readonly pendingInput: string[] = [];
  private dims = { columns: 80, rows: 24 };
  private finished = false;
  private closedByUser = false;

  constructor(private readonly connect: TerminalConnector) {}

  open(initialDimensions: vscode.TerminalDimensions | undefined): void {
    if (initialDimensions) this.dims = initialDimensions;
    void this.start();
  }

  handleInput(data: string): void {
    if (this.finished) {
      this.closeEmitter.fire();
      return;
    }
    if (this.session) this.session.write(data);
    else this.pendingInput.push(data);
  }

  setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.dims = dimensions;
    this.session?.resize(dimensions.columns, dimensions.rows);
  }

  close(): void {
    this.closedByUser = true;
    this.abort.abort(new Error("Terminal closed."));
    if (this.session) {
      // Closing the socket alone leaves the shell running in the sandbox; ask it to exit first.
      this.session.write("\x03exit\r");
      const session = this.session;
      setTimeout(() => session.terminate(new Error("Terminal closed.")), 300);
    }
  }

  private async start(): Promise<void> {
    const status = (message: string) => this.writeEmitter.fire(`${DIM}${message}${RESET}\r\n`);
    try {
      const session = await this.connect({
        width: this.dims.columns,
        height: this.dims.rows,
        signal: this.abort.signal,
        status,
      });
      if (this.closedByUser) {
        session.terminate();
        return;
      }
      this.session = session;
      session.onOutput = (_stream, text) => this.writeEmitter.fire(text);
      for (const input of this.pendingInput.splice(0)) session.write(input);
      session.resize(this.dims.columns, this.dims.rows);

      const code = await session.exited;
      this.finish(`\r\n${DIM}[Sandbox shell exited with code ${code}. Press any key to close.]${RESET}\r\n`);
    } catch (err) {
      if (this.closedByUser) return;
      this.finish(`\r\n${RED}${describe(err)}${RESET}\r\n${DIM}[Press any key to close.]${RESET}\r\n`);
    }
  }

  private finish(message: string): void {
    this.finished = true;
    this.session = undefined;
    this.writeEmitter.fire(message);
  }
}

function describe(err: unknown): string {
  const status = (err as { statusCode?: number }).statusCode;
  if (status === 401 || status === 403) {
    return `Access denied (HTTP ${status}). Run "ACA Sandbox: Grant Me Access to the Sandbox Group".`;
  }
  return `Could not open a terminal in the sandbox: ${errorMessage(err)}`;
}
