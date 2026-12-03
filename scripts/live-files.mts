// Live test of the sandbox file system (the Explorer's `acasandbox:` provider minus VS Code),
// against a real sandbox group. Not part of `npm test`: it creates a billable sandbox and deletes
// it at the end. Usage:
//
//   ACA_SUBSCRIPTION=<sub> ACA_RESOURCE_GROUP=<rg> ACA_GROUP=<group> ACA_REGION=<region> \
//     node --import tsx scripts/live-files.mts

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { AzureCliCredential } from "@azure/identity";
import { endpointForRegion, SandboxGroupClient } from "@azure/containerapps-sandbox";
import { FileType, SandboxFileSystem, SandboxFsError } from "../src/sandboxFs.ts";
import { SandboxRunner, type RunnerSettings } from "../src/sandboxService.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing environment variable ${name}`);
    process.exit(2);
  }
  return value;
};

const client = new SandboxGroupClient(
  new AzureCliCredential(),
  endpointForRegion(env("ACA_REGION")),
  env("ACA_SUBSCRIPTION"),
  env("ACA_RESOURCE_GROUP"),
  env("ACA_GROUP"),
);
const settings: RunnerSettings = {
  diskImage: process.env.ACA_DISK ?? "ubuntu",
  cpu: "1000m",
  memory: "2048Mi",
  mode: "reuse",
  readyTimeoutMs: 180_000,
  execTimeoutMs: 60_000,
  runners: {},
  streamOutput: false,
};

// Wired like the extension: remembered ID first, ensureReusable() when it's stopped or gone.
let storedId: string | undefined;
let wakes = 0;
const runner = new SandboxRunner({
  api: client.sandboxes,
  store: { get: () => storedId, set: async (id) => void (storedId = id) },
  log: (m) => console.log(`  [runner] ${m}`),
});
const wake = async () => {
  wakes++;
  return (await runner.ensureReusable(settings)).sandbox.id;
};
const fs = new SandboxFileSystem({
  api: () => client.sandboxes,
  currentSandbox: async () => storedId ?? wake(),
  wakeSandbox: wake,
});

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const kind = (err: unknown) => (err instanceof SandboxFsError ? err.kind : String(err));
async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
  const started = Date.now();
  await fn();
  console.log(`ok   ${name} (${Date.now() - started}ms)`);
}

try {
  await step("root listing classifies /bin as a link to a folder", async () => {
    const root = new Map(await fs.readDirectory("/"));
    assert.equal(root.get("tmp"), FileType.Directory);
    assert.equal(root.get("bin"), FileType.SymbolicLink | FileType.Directory);
  });
  await step("stat of / and of a symlink", async () => {
    assert.equal((await fs.stat("/")).type, FileType.Directory);
    assert.equal((await fs.stat("/bin")).type, FileType.SymbolicLink | FileType.Directory);
  });
  const dir = `/tmp/live-files-${Date.now()}`;
  await step("create folder, write and read a text file", async () => {
    await fs.createDirectory(dir);
    assert.equal(await fs.writeFile(`${dir}/hello é.txt`, new TextEncoder().encode("hi\n"), { create: true, overwrite: false }), true);
    assert.equal(text(await fs.readFile(`${dir}/hello é.txt`)), "hi\n");
    const stat = await fs.stat(`${dir}/hello é.txt`);
    assert.equal(stat.size, 3);
    assert.ok(Math.abs(stat.mtime - Date.now()) < 10 * 60_000, `mtime ${new Date(stat.mtime).toISOString()} should be about now`);
  });
  await step("binary round trip (2 MB)", async () => {
    const data = randomBytes(2 * 1024 * 1024);
    await fs.writeFile(`${dir}/blob.bin`, data, { create: true, overwrite: true });
    assert.ok(Buffer.from(await fs.readFile(`${dir}/blob.bin`)).equals(data));
  });
  await step("errors map to the right kinds", async () => {
    await assert.rejects(fs.readFile(`${dir}/missing`), (e) => kind(e) === "FileNotFound");
    await assert.rejects(fs.readFile(dir), (e) => kind(e) === "FileIsADirectory");
    await assert.rejects(fs.readDirectory(`${dir}/blob.bin`), (e) => kind(e) === "FileNotADirectory");
    await assert.rejects(fs.createDirectory(dir), (e) => kind(e) === "FileExists");
    await assert.rejects(
      fs.writeFile(`${dir}/hello é.txt`, new Uint8Array(), { create: true, overwrite: false }),
      (e) => kind(e) === "FileExists",
    );
  });
  await step("rename and copy (with an awkward name)", async () => {
    await fs.rename(`${dir}/hello é.txt`, `${dir}/it's here.txt`, { overwrite: false });
    await fs.copy(`${dir}/it's here.txt`, `${dir}/copy.txt`, { overwrite: false });
    const names = (await fs.readDirectory(dir)).map(([n]) => n).sort();
    assert.deepEqual(names, ["blob.bin", "copy.txt", "it's here.txt"]);
    assert.equal(text(await fs.readFile(`${dir}/copy.txt`)), "hi\n");
  });
  await step("folder rename onto an existing folder replaces it", async () => {
    await fs.createDirectory(`${dir}/a`);
    await fs.writeFile(`${dir}/a/f`, new TextEncoder().encode("a"), { create: true, overwrite: false });
    await fs.createDirectory(`${dir}/b`);
    await fs.rename(`${dir}/a`, `${dir}/b`, { overwrite: true });
    assert.deepEqual((await fs.readDirectory(`${dir}/b`)).map(([n]) => n), ["f"]);
  });
  await step("stopped sandbox is resumed transparently", async () => {
    await client.sandboxes.stop(storedId!);
    for (let i = 0; i < 60 && (await client.sandboxes.get(storedId!)).state === "Running"; i++) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(`  sandbox state now: ${(await client.sandboxes.get(storedId!)).state}`);
    const before = wakes;
    assert.equal(text(await fs.readFile(`${dir}/copy.txt`)), "hi\n", "memory and disk survive suspend");
    assert.equal(wakes, before + 1);
  });
  await step("recursive delete", async () => {
    await assert.rejects(fs.delete(dir, { recursive: false }), /not empty/);
    await fs.delete(dir, { recursive: true });
    await assert.rejects(fs.stat(dir), (e) => kind(e) === "FileNotFound");
  });
  console.log("\nAll live file-system checks passed.");
} catch (err) {
  console.error("\nFAILED:", err);
  process.exitCode = 1;
} finally {
  if (storedId) {
    await client.sandboxes.delete(storedId).catch((e: unknown) => console.log(`could not delete ${storedId}: ${e}`));
    console.log(`Deleted sandbox ${storedId}.`);
  }
  process.exit(process.exitCode ?? 0);
}
