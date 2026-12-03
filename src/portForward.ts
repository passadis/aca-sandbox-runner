// Local TCP listener that forwards every accepted connection to a port inside the sandbox through
// the SDK's `sandboxes.startPortForward` tunnel (one tunnel per TCP connection).
// Live: opening a tunnel takes ~1.1s, so the first request on each browser connection is slow.
// No `vscode` import: unit-tested with a fake tunnel.

import { once } from "node:events";
import net from "node:net";

/** The subset of the SDK's PortForwardSession this module uses. */
export interface TunnelSession {
  read(): AsyncIterableIterator<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export type TunnelOpener = () => Promise<TunnelSession>;

export class PortForwarder {
  private server?: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly sessions = new Set<TunnelSession>();
  private stopped = false;
  private port = 0;

  constructor(
    private readonly openTunnel: TunnelOpener,
    private readonly log: (message: string) => void = () => undefined,
  ) {}

  /** Local port being listened on (0 before `listen`). */
  get localPort(): number {
    return this.port;
  }

  get activeConnections(): number {
    return this.sockets.size;
  }

  /**
   * Starts listening on 127.0.0.1. Tries `preferredPort` first (so URLs match the sandbox port)
   * and falls back to a free port when it's taken.
   */
  async listen(preferredPort?: number): Promise<number> {
    if (this.server) return this.port;
    const server = net.createServer({ allowHalfOpen: true }, (socket) => void this.handle(socket));
    try {
      this.port = await listenOn(server, preferredPort ?? 0);
    } catch (err) {
      if (!preferredPort || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      this.port = await listenOn(server, 0);
    }
    this.server = server;
    return this.port;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const socket of this.sockets) socket.destroy();
    await Promise.allSettled([...this.sessions].map((s) => s.close()));
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(socket: net.Socket): Promise<void> {
    if (this.stopped) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.pause();
    socket.on("error", () => undefined);

    let session: TunnelSession;
    try {
      session = await this.openTunnel();
    } catch (err) {
      this.log(`Port forward: could not open a tunnel: ${(err as Error).message}`);
      this.sockets.delete(socket);
      socket.destroy();
      return;
    }
    if (this.stopped || socket.destroyed) {
      this.sockets.delete(socket);
      socket.destroy();
      await session.close().catch(() => undefined);
      return;
    }
    this.sessions.add(session);

    let closed = false;
    const closeBoth = () => {
      if (closed) return;
      closed = true;
      this.sockets.delete(socket);
      this.sessions.delete(session);
      socket.destroy();
      void session.close().catch(() => undefined);
    };

    // Sandbox → local client.
    void (async () => {
      try {
        for await (const chunk of session.read()) {
          if (!socket.write(chunk)) await once(socket, "drain");
        }
        socket.end();
      } catch (err) {
        if (!closed) this.log(`Port forward: tunnel error: ${(err as Error).message}`);
      } finally {
        closeBoth();
      }
    })();

    // Local client → sandbox, one message at a time (the tunnel has a bounded buffer).
    socket.on("data", (chunk: Buffer) => {
      socket.pause();
      session.write(chunk).then(
        () => {
          if (!closed) socket.resume();
        },
        () => closeBoth(),
      );
    });
    // A half-close from the client is fine: the remote side ends the exchange.
    socket.on("close", closeBoth);
    socket.resume();
  }
}

function listenOn(server: net.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}
