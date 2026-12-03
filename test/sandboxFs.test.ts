import assert from "node:assert/strict";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import type { FileInfo } from "@azure/containerapps-sandbox";
import { FileType, isSandboxUnavailable, normalizePath, type SandboxFileApi, SandboxFileSystem, SandboxFsError } from "../src/sandboxFs";

type Node =
  | { kind: "file"; data: Uint8Array; mode: number }
  | { kind: "dir" }
  | { kind: "link"; target: string };

const restError = (statusCode: number, code?: string, message = `HTTP ${statusCode}`) =>
  Object.assign(new Error(message), { statusCode, code });

/**
 * In-memory sandbox file API that answers like the real one did in live probes: error codes on
 * everything but readFile, seconds for modifiedTime, symlinks reported without following them.
 */
class FakeFiles {
  nodes = new Map<string, Node>([["/", { kind: "dir" }]]);
  calls: string[] = [];
  /** Sandbox IDs that exist, and whether each is running. */
  sandboxes = new Map<string, "running" | "stopped">([["sb-1", "running"]]);
  execHandler: (command: string) => { exitCode: number; stdout: string; stderr: string } = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  });

  constructor(tree: Record<string, string | null | { link: string }> = {}) {
    for (const [path, value] of Object.entries(tree)) {
      this.mkdirs(posix.dirname(path));
      this.nodes.set(
        path,
        value === null
          ? { kind: "dir" }
          : typeof value === "string"
            ? { kind: "file", data: new TextEncoder().encode(value), mode: 0o644 }
            : { kind: "link", target: value.link },
      );
    }
  }

  private mkdirs(path: string): void {
    for (let p = path; p !== "/" && !this.nodes.has(p); p = posix.dirname(p)) {
      this.nodes.set(p, { kind: "dir" });
    }
  }

  private check(id: string, withCode = true): void {
    const state = this.sandboxes.get(id);
    if (!state) throw withCode ? restError(404, "SandboxNotFound") : restError(404);
    if (state === "stopped") throw withCode ? restError(409, "SandboxNotRunning") : restError(409);
  }

  private info(path: string): FileInfo {
    const node = this.nodes.get(path);
    if (!node) throw restError(404, "FileNotFound", `path not found: ${path}`);
    return {
      name: posix.basename(path),
      path,
      size: node.kind === "file" ? node.data.length : node.kind === "link" ? node.target.length : 4096,
      mode: node.kind === "file" ? node.mode : node.kind === "link" ? 0o777 : 0o755,
      isDirectory: node.kind === "dir",
      isSymlink: node.kind === "link",
      symlinkTarget: node.kind === "link" ? node.target : undefined,
      modifiedTime: 1_796_267_095,
    };
  }

  /** Follows links like the server's readFile does. */
  private resolve(path: string): string {
    let p = path;
    for (let node = this.nodes.get(p); node?.kind === "link"; node = this.nodes.get(p)) {
      p = posix.resolve(posix.dirname(p), node.target);
    }
    return p;
  }

  api(): SandboxFileApi {
    return {
      getFileInfo: async (id, path) => {
        this.calls.push(`getFileInfo ${id} ${path}`);
        this.check(id);
        if (path === "/") throw restError(400, "InvalidRequest", "user path cannot resolve to base directory");
        return this.info(path);
      },
      listFiles: async (id, path) => {
        this.calls.push(`listFiles ${id} ${path}`);
        this.check(id);
        const node = this.nodes.get(path);
        if (!node) throw restError(404, "FileNotFound");
        if (node.kind !== "dir") throw restError(400, "InvalidRequest", `failed to reopen directory ${path}: not a directory`);
        const entries = [...this.nodes.keys()]
          .filter((p) => p !== path && posix.dirname(p) === path)
          .map((p) => this.info(p));
        return { path, entries };
      },
      readFile: async (id, path) => {
        this.calls.push(`readFile ${id} ${path}`);
        this.check(id, false);
        const node = this.nodes.get(this.resolve(path));
        if (!node) throw restError(404);
        if (node.kind !== "file") throw restError(400);
        return { readableStreamBody: Readable.from([Buffer.from(node.data.slice(0, 2)), Buffer.from(node.data.slice(2))]) };
      },
      writeFile: async (id, path, content) => {
        this.calls.push(`writeFile ${id} ${path}`);
        this.check(id);
        if (!this.nodes.has(posix.dirname(path))) throw restError(404, "FileNotFound");
        if (this.nodes.get(path)?.kind === "dir") throw restError(400, "InvalidRequest", "is a directory");
        this.nodes.set(path, { kind: "file", data: content as Uint8Array, mode: 0o644 });
        return { success: true, bytesWritten: (content as Uint8Array).length };
      },
      createDirectory: async (id, body) => {
        this.calls.push(`createDirectory ${id} ${body.path}`);
        this.check(id);
        if (this.nodes.has(body.path)) throw restError(409, "Conflict");
        if (!this.nodes.has(posix.dirname(body.path))) throw restError(404, "FileNotFound");
        this.nodes.set(body.path, { kind: "dir" });
        return { success: true };
      },
      deleteFile: async (id, path, options) => {
        this.calls.push(`deleteFile ${id} ${path} recursive=${options?.recursive ?? false}`);
        this.check(id);
        if (!this.nodes.has(path)) throw restError(404, "FileNotFound");
        const children = [...this.nodes.keys()].filter((p) => p.startsWith(`${path}/`));
        if (children.length && !options?.recursive) throw restError(400, "InvalidRequest", "directory is not empty");
        [path, ...children].forEach((p) => this.nodes.delete(p));
        return { success: true };
      },
      exec: async (id, request) => {
        this.calls.push(`exec ${id} ${request.command}`);
        this.check(id);
        return { executionTimeMs: 1, ...this.execHandler(request.command) };
      },
    } as SandboxFileApi;
  }
}

function makeFs(fake: FakeFiles, options: { current?: string; replacement?: string } = {}) {
  const wakes: string[] = [];
  const fs = new SandboxFileSystem({
    api: () => fake.api(),
    currentSandbox: async () => options.current ?? "sb-1",
    wakeSandbox: async () => {
      const id = options.replacement ?? "sb-1";
      wakes.push(id);
      fake.sandboxes.set(id, "running");
      return id;
    },
  });
  return { fs, wakes };
}

const kindOf = (err: unknown) => (err instanceof SandboxFsError ? err.kind : `not a SandboxFsError: ${String(err)}`);

describe("SandboxFileSystem: reading", () => {
  it("stats files and folders, converting modifiedTime from seconds", async () => {
    const { fs } = makeFs(new FakeFiles({ "/root/a.txt": "hello" }));
    assert.deepEqual(await fs.stat("/root/a.txt"), {
      type: FileType.File,
      size: 5,
      mtime: 1_796_267_095_000,
      ctime: 1_796_267_095_000,
    });
    assert.equal((await fs.stat("/root")).type, FileType.Directory);
  });

  it("answers for the root itself, which the API refuses to stat", async () => {
    const fake = new FakeFiles();
    const { fs } = makeFs(fake);
    assert.equal((await fs.stat("/")).type, FileType.Directory);
    assert.equal(fake.calls.length, 0);
  });

  it("reports a missing path as FileNotFound", async () => {
    const { fs } = makeFs(new FakeFiles());
    await assert.rejects(fs.stat("/nope"), (e) => kindOf(e) === "FileNotFound");
  });

  it("follows symlinks for their type, and reports a broken link as a bare link", async () => {
    const { fs } = makeFs(
      new FakeFiles({ "/usr/bin/ls": "elf", "/bin": { link: "usr/bin" }, "/tmp/rel": { link: "../bin" }, "/tmp/broken": { link: "/nope" } }),
    );
    assert.equal((await fs.stat("/bin")).type, FileType.SymbolicLink | FileType.Directory);
    assert.equal((await fs.stat("/tmp/rel")).type, FileType.SymbolicLink | FileType.Directory, "a link to a link");
    assert.equal((await fs.stat("/tmp/broken")).type, FileType.SymbolicLink);
  });

  it("lists a folder and classifies its symlinks with one exec", async () => {
    const fake = new FakeFiles({ "/d/file": "x", "/d/sub": null, "/d/to dir": { link: "sub" }, "/d/to-file": { link: "file" } });
    fake.execHandler = () => ({ exitCode: 0, stdout: "d\nf\n", stderr: "" });
    const { fs } = makeFs(fake);
    const entries = new Map(await fs.readDirectory("/d/"));
    assert.deepEqual(Object.fromEntries(entries), {
      file: FileType.File,
      sub: FileType.Directory,
      "to dir": FileType.SymbolicLink | FileType.Directory,
      "to-file": FileType.SymbolicLink | FileType.File,
    });
    const execs = fake.calls.filter((c) => c.startsWith("exec"));
    assert.equal(execs.length, 1);
    assert.match(execs[0], /cd \/d && for f in 'to dir' to-file; do/);
  });

  it("still lists a folder when classifying its symlinks fails", async () => {
    const fake = new FakeFiles({ "/d/link": { link: "x" } });
    fake.execHandler = () => ({ exitCode: 1, stdout: "", stderr: "boom" });
    const { fs } = makeFs(fake);
    assert.deepEqual(await fs.readDirectory("/d"), [["link", FileType.SymbolicLink | FileType.File]]);
  });

  it("does not run exec for folders without symlinks", async () => {
    const fake = new FakeFiles({ "/d/a": "1" });
    const { fs } = makeFs(fake);
    await fs.readDirectory("/d");
    assert.ok(!fake.calls.some((c) => c.startsWith("exec")));
  });

  it("maps listing a file to FileNotADirectory", async () => {
    const { fs } = makeFs(new FakeFiles({ "/a.txt": "x" }));
    await assert.rejects(fs.readDirectory("/a.txt"), (e) => kindOf(e) === "FileNotADirectory");
  });

  it("reads a file streamed in chunks", async () => {
    const { fs } = makeFs(new FakeFiles({ "/tmp/a.txt": "hello world" }));
    assert.equal(new TextDecoder().decode(await fs.readFile("/tmp/a.txt")), "hello world");
  });

  it("turns readFile's code-less errors into FileNotFound and FileIsADirectory", async () => {
    const { fs } = makeFs(new FakeFiles({ "/tmp/sub": null }));
    await assert.rejects(fs.readFile("/tmp/missing"), (e) => kindOf(e) === "FileNotFound");
    await assert.rejects(fs.readFile("/tmp/sub"), (e) => kindOf(e) === "FileIsADirectory");
  });
});

describe("SandboxFileSystem: writing", () => {
  it("creates and overwrites files, honouring create/overwrite", async () => {
    const fake = new FakeFiles({ "/tmp/a.txt": "old" });
    const { fs } = makeFs(fake);
    const bytes = new TextEncoder().encode("new");
    assert.equal(await fs.writeFile("/tmp/b.txt", bytes, { create: true, overwrite: false }), true);
    assert.equal(await fs.writeFile("/tmp/a.txt", bytes, { create: false, overwrite: true }), false);
    await assert.rejects(fs.writeFile("/tmp/a.txt", bytes, { create: true, overwrite: false }), (e) => kindOf(e) === "FileExists");
    await assert.rejects(fs.writeFile("/tmp/c.txt", bytes, { create: false, overwrite: true }), (e) => kindOf(e) === "FileNotFound");
    await assert.rejects(fs.writeFile("/tmp", bytes, { create: true, overwrite: true }), (e) => kindOf(e) === "FileIsADirectory");
    await assert.rejects(
      fs.writeFile("/no/parent.txt", bytes, { create: true, overwrite: true }),
      (e) => kindOf(e) === "FileNotFound",
      "a missing parent is FileNotFound, not created",
    );
    assert.equal(new TextDecoder().decode((fake.nodes.get("/tmp/a.txt") as { data: Uint8Array }).data), "new");
  });

  it("creates folders and reports existing ones as FileExists", async () => {
    const { fs } = makeFs(new FakeFiles({ "/tmp/x": null }));
    await fs.createDirectory("/tmp/y");
    await assert.rejects(fs.createDirectory("/tmp/x"), (e) => kindOf(e) === "FileExists");
    await assert.rejects(fs.createDirectory("/a/b"), (e) => kindOf(e) === "FileNotFound");
  });

  it("deletes recursively only when asked, and never the root", async () => {
    const fake = new FakeFiles({ "/tmp/d/f": "x" });
    const { fs } = makeFs(fake);
    await assert.rejects(fs.delete("/tmp/d", { recursive: false }), /not empty/);
    await fs.delete("/tmp/d", { recursive: true });
    assert.ok(!fake.nodes.has("/tmp/d/f"));
    await assert.rejects(fs.delete("/", { recursive: true }), (e) => kindOf(e) === "NoPermissions");
  });

  it("renames with mv, quoting paths", async () => {
    const fake = new FakeFiles({ "/tmp/a b.txt": "x" });
    const { fs } = makeFs(fake);
    await fs.rename("/tmp/a b.txt", "/tmp/c's.txt", { overwrite: false });
    assert.ok(fake.calls.includes(`exec sb-1 mv -- '/tmp/a b.txt' '/tmp/c'\\''s.txt'`), fake.calls.join("\n"));
  });

  it("removes an overwritten rename target first, so a folder is not moved into it", async () => {
    const fake = new FakeFiles({ "/tmp/src": null, "/tmp/dst/old": "x" });
    const { fs } = makeFs(fake);
    await assert.rejects(fs.rename("/tmp/src", "/tmp/dst", { overwrite: false }), (e) => kindOf(e) === "FileExists");
    await fs.rename("/tmp/src", "/tmp/dst", { overwrite: true });
    assert.ok(fake.calls.includes("exec sb-1 rm -rf -- /tmp/dst && mv -- /tmp/src /tmp/dst"), fake.calls.join("\n"));
  });

  it("checks the source and the target's parent before running mv", async () => {
    const fake = new FakeFiles({ "/tmp/a": "x" });
    const { fs } = makeFs(fake);
    await assert.rejects(fs.rename("/tmp/missing", "/tmp/b", { overwrite: false }), (e) => kindOf(e) === "FileNotFound");
    await assert.rejects(
      fs.rename("/tmp/a", "/nope/b", { overwrite: false }),
      (e) => kindOf(e) === "FileNotFound" && (e as SandboxFsError).path === "/nope",
    );
    assert.ok(!fake.calls.some((c) => c.startsWith("exec")));
  });

  it("copies with cp -a and surfaces a failing command", async () => {
    const fake = new FakeFiles({ "/tmp/a": "x" });
    fake.execHandler = () => ({ exitCode: 1, stdout: "", stderr: "cp: disk full\n" });
    const { fs } = makeFs(fake);
    await assert.rejects(fs.copy("/tmp/a", "/tmp/b", { overwrite: false }), /cp failed \(exit code 1\): cp: disk full/);
    assert.ok(fake.calls.includes("exec sb-1 cp -a -- /tmp/a /tmp/b"));
  });
});

describe("SandboxFileSystem: sandbox lifecycle", () => {
  it("resumes a stopped sandbox and retries", async () => {
    const fake = new FakeFiles({ "/tmp/a.txt": "x" });
    fake.sandboxes.set("sb-1", "stopped");
    const { fs, wakes } = makeFs(fake);
    assert.equal((await fs.stat("/tmp/a.txt")).type, FileType.File);
    assert.deepEqual(wakes, ["sb-1"]);
  });

  it("shares one wake-up between operations that hit the stopped sandbox together", async () => {
    const fake = new FakeFiles({ "/a": "1", "/b": "2", "/c": "3" });
    fake.sandboxes.set("sb-1", "stopped");
    const { fs, wakes } = makeFs(fake);
    await Promise.all(["/a", "/b", "/c"].map((p) => fs.readFile(p)));
    assert.equal(wakes.length, 1);
  });

  it("switches to the replacement when the sandbox was deleted, even for readFile's code-less 404", async () => {
    const fake = new FakeFiles({ "/tmp/a.txt": "same file" });
    fake.sandboxes.delete("sb-1");
    const { fs, wakes } = makeFs(fake, { replacement: "sb-2" });
    assert.equal(new TextDecoder().decode(await fs.readFile("/tmp/a.txt")), "same file");
    assert.deepEqual(wakes, ["sb-2"]);
    assert.ok(fake.calls.includes("readFile sb-2 /tmp/a.txt"), fake.calls.join("\n"));
  });

  it("gives up after one retry with an Unavailable error", async () => {
    const fake = new FakeFiles();
    const fs = new SandboxFileSystem({
      api: () => fake.api(),
      currentSandbox: async () => "sb-1",
      wakeSandbox: async () => "sb-1", // claims success, but the sandbox stays stopped
    });
    fake.sandboxes.set("sb-1", "stopped");
    await assert.rejects(fs.readDirectory("/"), (e) => kindOf(e) === "Unavailable");
  });

  it("does not confuse a path conflict with a stopped sandbox", () => {
    assert.equal(isSandboxUnavailable(restError(409, "Conflict")), false);
    assert.equal(isSandboxUnavailable(restError(409, "SandboxNotRunning")), true);
    assert.equal(isSandboxUnavailable(restError(409)), true, "readFile's 409 has no code");
    assert.equal(isSandboxUnavailable(restError(404, "FileNotFound")), false);
    assert.equal(isSandboxUnavailable(restError(404, "SandboxNotFound")), true);
  });
});

describe("normalizePath", () => {
  it("makes paths absolute and drops trailing slashes", () => {
    assert.equal(normalizePath(""), "/");
    assert.equal(normalizePath("/"), "/");
    assert.equal(normalizePath("tmp/x/"), "/tmp/x");
    assert.equal(normalizePath("/tmp//a/../b"), "/tmp/b");
  });
});
