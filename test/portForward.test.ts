import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { afterEach, describe, it } from "node:test";
import { PortForwarder, type TunnelSession } from "../src/portForward";

/** In-memory tunnel whose "remote end" upper-cases what it receives and closes after `closeAfter` replies. */
class FakeTunnel implements TunnelSession {
  closed = false;
  received: string[] = [];
  private queue: Uint8Array[] = [];
  private waiter?: (r: IteratorResult<Uint8Array>) => void;
  constructor(private readonly closeAfter = Infinity) {}

  async write(data: Uint8Array): Promise<void> {
    const text = Buffer.from(data).toString();
    this.received.push(text);
    this.push(Buffer.from(text.toUpperCase()));
    if (this.received.length >= this.closeAfter) this.end();
  }
  async close(): Promise<void> {
    this.closed = true;
    this.end();
  }
  read(): AsyncIterableIterator<Uint8Array> {
    const self = this;
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next(): Promise<IteratorResult<Uint8Array>> {
        const item = self.queue.shift();
        if (item) return Promise.resolve({ done: false, value: item });
        if (self.ended) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => (self.waiter = resolve));
      },
    };
  }
  private ended = false;
  private push(chunk: Uint8Array) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w({ done: false, value: chunk });
    } else this.queue.push(chunk);
  }
  private end() {
    this.ended = true;
    this.waiter?.({ done: true, value: undefined });
    this.waiter = undefined;
  }
}

async function exchange(port: number, payload: string): Promise<string> {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => undefined); // a destroyed server side shows up as ECONNRESET on Windows
  await once(socket, "connect");
  socket.write(payload);
  let reply = "";
  socket.on("data", (d) => (reply += d.toString()));
  await new Promise((resolve) => socket.on("close", resolve)); // not once(): it rejects on ECONNRESET
  return reply;
}

/** Forwarders created by a test, stopped even when an assertion fails (else the server keeps the run alive). */
const started: PortForwarder[] = [];
function track(fwd: PortForwarder): PortForwarder {
  started.push(fwd);
  return fwd;
}

describe("PortForwarder", () => {
  afterEach(async () => {
    await Promise.allSettled(started.splice(0).map((f) => f.stop()));
  });

  it("opens one tunnel per connection and pipes both directions", async () => {
    const tunnels: FakeTunnel[] = [];
    const fwd = track(new PortForwarder(async () => {
      const t = new FakeTunnel(1);
      tunnels.push(t);
      return t;
    }));
    const port = await fwd.listen();
    assert.ok(port > 0);

    assert.equal(await exchange(port, "hello"), "HELLO");
    assert.equal(await exchange(port, "again"), "AGAIN");
    assert.equal(tunnels.length, 2);
    assert.deepEqual(tunnels.map((t) => t.received), [["hello"], ["again"]]);
    await fwd.stop();
  });

  it("closes the client socket when the tunnel cannot be opened", async () => {
    const logs: string[] = [];
    const fwd = track(new PortForwarder(async () => {
      throw new Error("sandbox suspended");
    }, (m) => logs.push(m)));
    const port = await fwd.listen();
    assert.equal(await exchange(port, "x"), "");
    assert.match(logs.join("\n"), /could not open a tunnel: sandbox suspended/);
    await fwd.stop();
  });

  it("falls back to a free port when the preferred one is taken", async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const taken = (blocker.address() as net.AddressInfo).port;
    const fwd = track(new PortForwarder(async () => new FakeTunnel()));
    const port = await fwd.listen(taken);
    assert.notEqual(port, taken);
    await fwd.stop();
    blocker.close();
  });

  it("stop() closes open connections and their tunnels", async () => {
    const tunnel = new FakeTunnel();
    const fwd = track(new PortForwarder(async () => tunnel));
    const port = await fwd.listen();
    const socket = net.connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("ping");
    await once(socket, "data");
    assert.equal(fwd.activeConnections, 1);
    const closed = once(socket, "close");
    await fwd.stop();
    await closed;
    assert.equal(tunnel.closed, true);
    assert.equal(fwd.activeConnections, 0);
  });
});
