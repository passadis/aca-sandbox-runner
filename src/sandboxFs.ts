// File system operations on the workspace's sandbox, shaped for a VS Code FileSystemProvider.
// Deliberately free of `vscode` imports so it can be unit-tested with a fake API.
//
// Behaviour of the sandbox file API (probed live, api-version 2026-09-01-preview):
// - getFileInfo/listFiles report symlinks without following them; `mode` holds only the
//   permission bits and `modifiedTime` is in seconds. getFileInfo("/") is rejected (400).
// - Errors: missing path → 404 `FileNotFound`; existing path on createDirectory → 409 `Conflict`;
//   suspended sandbox → 409 `SandboxNotRunning` (file calls do not resume it); deleted sandbox →
//   404 `SandboxNotFound`. readFile errors carry no code at all (404/409/400 only).
// - There is no rename/copy and no change notification.

import { posix } from "node:path";
import type { FileInfo, SandboxesOperations } from "@azure/containerapps-sandbox";
import { shellQuote } from "./runners";

/** The subset of the SDK's `sandboxes` operations the file system uses. */
export type SandboxFileApi = Pick<
  SandboxesOperations,
  "getFileInfo" | "listFiles" | "readFile" | "writeFile" | "createDirectory" | "deleteFile" | "exec"
>;

/** Same values as `vscode.FileType`, so the provider can pass them straight through. */
export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 } as const;

export interface FileStatInfo {
  type: number;
  ctime: number;
  mtime: number;
  size: number;
}

export type FsErrorKind =
  | "FileNotFound"
  | "FileExists"
  | "FileIsADirectory"
  | "FileNotADirectory"
  | "NoPermissions"
  | "Unavailable";

/** A failure the provider maps onto the matching `vscode.FileSystemError`. */
export class SandboxFsError extends Error {
  constructor(
    readonly kind: FsErrorKind,
    readonly path: string,
    message?: string,
  ) {
    super(message ?? `${kind}: ${path}`);
    this.name = "SandboxFsError";
  }
}

export interface SandboxFsDeps {
  api: () => SandboxFileApi;
  /** The sandbox to use. Called on every operation, so it should be cheap (not check the state). */
  currentSandbox: () => Promise<string>;
  /** Resumes the sandbox, or replaces it if it is gone, and returns its ID. */
  wakeSandbox: () => Promise<string>;
}

const MAX_SYMLINK_HOPS = 8;

export class SandboxFileSystem {
  /** One wake-up shared by all operations that found the sandbox stopped at the same time. */
  private waking?: Promise<string>;

  constructor(private readonly deps: SandboxFsDeps) {}

  async stat(path: string): Promise<FileStatInfo> {
    const p = normalizePath(path);
    if (p === "/") {
      return { type: FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    }
    return this.call(p, async (api, id) => {
      const info = await api.getFileInfo(id, p);
      if (!info.isSymlink) {
        return { type: baseType(info), ...timesAndSize(info) };
      }
      // Like lstat + stat: the link's target decides file vs directory; a broken link is just a link.
      const target = await this.followSymlink(api, id, p, info);
      return target
        ? { type: FileType.SymbolicLink | baseType(target), ...timesAndSize(target) }
        : { type: FileType.SymbolicLink, ...timesAndSize(info) };
    });
  }

  async readDirectory(path: string): Promise<Array<[string, number]>> {
    const p = normalizePath(path);
    return this.call(p, async (api, id) => {
      const { entries } = await api.listFiles(id, p);
      const links = entries.filter((e) => e.isSymlink).map((e) => e.name);
      const linkTypes = links.length ? await this.classifyLinks(api, id, p, links) : new Map<string, number>();
      return entries.map((e): [string, number] => [
        e.name,
        e.isSymlink ? (linkTypes.get(e.name) ?? FileType.SymbolicLink | FileType.File) : baseType(e),
      ]);
    });
  }

  async readFile(path: string): Promise<Uint8Array> {
    const p = normalizePath(path);
    return this.call(p, async (api, id) => {
      try {
        return await collect(await api.readFile(id, p));
      } catch (err) {
        const status = statusOf(err);
        if (status !== 400 && status !== 404) {
          throw err;
        }
        // readFile errors have no code: ask getFileInfo, whose errors say whether the file or the
        // whole sandbox is missing, and whether the path is a directory.
        const info = await api.getFileInfo(id, p);
        if (info.isDirectory) {
          throw new SandboxFsError("FileIsADirectory", p);
        }
        throw err;
      }
    });
  }

  /** Returns true when the file was created rather than overwritten. */
  async writeFile(
    path: string,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<boolean> {
    const p = normalizePath(path);
    return this.call(p, async (api, id) => {
      const existing = await tryFileInfo(api, id, p);
      if (existing?.isDirectory) {
        throw new SandboxFsError("FileIsADirectory", p);
      }
      if (existing && !options.overwrite) {
        throw new SandboxFsError("FileExists", p);
      }
      if (!existing && !options.create) {
        throw new SandboxFsError("FileNotFound", p);
      }
      // No createDirs: VS Code expects FileNotFound when the parent folder is missing.
      await api.writeFile(id, p, content);
      return !existing;
    });
  }

  async createDirectory(path: string): Promise<void> {
    const p = normalizePath(path);
    await this.call(p, async (api, id) => checkStatus(await api.createDirectory(id, { path: p })));
  }

  async delete(path: string, options: { recursive: boolean }): Promise<void> {
    const p = normalizePath(path);
    if (p === "/") {
      throw new SandboxFsError("NoPermissions", p, "Refusing to delete the sandbox's root folder.");
    }
    await this.call(p, async (api, id) => checkStatus(await api.deleteFile(id, p, { recursive: options.recursive })));
  }

  async rename(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
    await this.moveOrCopy("mv", from, to, options.overwrite);
  }

  async copy(from: string, to: string, options: { overwrite: boolean }): Promise<void> {
    await this.moveOrCopy("cp -a", from, to, options.overwrite);
  }

  /** The API has no rename or copy, so these run `mv` / `cp -a` in the sandbox. */
  private async moveOrCopy(tool: "mv" | "cp -a", from: string, to: string, overwrite: boolean): Promise<void> {
    const src = normalizePath(from);
    const dst = normalizePath(to);
    await this.call(src, async (api, id) => {
      if (!(await tryFileInfo(api, id, src))) {
        throw new SandboxFsError("FileNotFound", src);
      }
      const existing = await tryFileInfo(api, id, dst);
      if (existing && !overwrite) {
        throw new SandboxFsError("FileExists", dst);
      }
      const parent = posix.dirname(dst);
      if (parent !== "/" && !(await tryFileInfo(api, id, parent))) {
        throw new SandboxFsError("FileNotFound", parent);
      }
      // Remove an overwritten target first: `mv dir existingDir` would move *into* it.
      const command =
        (existing ? `rm -rf -- ${shellQuote(dst)} && ` : "") + `${tool} -- ${shellQuote(src)} ${shellQuote(dst)}`;
      const result = await api.exec(id, { command });
      if (result.exitCode !== 0) {
        throw new Error(`${tool.split(" ")[0]} failed (exit code ${result.exitCode}): ${result.stderr.trim()}`);
      }
    });
  }

  /** Follows a symlink chain to its final target; undefined when the link is broken. */
  private async followSymlink(
    api: SandboxFileApi,
    id: string,
    path: string,
    link: FileInfo,
  ): Promise<FileInfo | { isDirectory: true; size: 0; modifiedTime: 0 } | undefined> {
    let current = link;
    let currentPath = path;
    for (let hop = 0; hop < MAX_SYMLINK_HOPS && current.isSymlink; hop++) {
      currentPath = posix.resolve(posix.dirname(currentPath), current.symlinkTarget ?? "");
      if (currentPath === "/") {
        return { isDirectory: true, size: 0, modifiedTime: 0 };
      }
      const next = await tryFileInfo(api, id, currentPath);
      if (!next) {
        return undefined;
      }
      current = next;
    }
    return current.isSymlink ? undefined : current;
  }

  /**
   * File-or-directory for the symlinks in one folder, with a single `exec` (`/` alone has four,
   * library folders hundreds). Falls back to "link to a file" if that fails.
   */
  private async classifyLinks(
    api: SandboxFileApi,
    id: string,
    dir: string,
    names: string[],
  ): Promise<Map<string, number>> {
    const command =
      `cd ${shellQuote(dir)} && for f in ${names.map(shellQuote).join(" ")}; do ` +
      `if [ -d "$f" ]; then echo d; elif [ -e "$f" ]; then echo f; else echo x; fi; done`;
    const types = new Map<string, number>();
    try {
      const result = await api.exec(id, { command });
      const lines = result.stdout.trim().split("\n");
      if (result.exitCode !== 0 || lines.length !== names.length) {
        return types;
      }
      names.forEach((name, i) => {
        const kind = lines[i] === "d" ? FileType.Directory : lines[i] === "f" ? FileType.File : FileType.Unknown;
        types.set(name, FileType.SymbolicLink | kind);
      });
    } catch {
      // Listing still works; links just show as files.
    }
    return types;
  }

  /** Runs `op` on the current sandbox; if it is stopped or gone, wakes it and retries once. */
  private async call<T>(path: string, op: (api: SandboxFileApi, id: string) => Promise<T>): Promise<T> {
    try {
      const api = this.deps.api();
      const id = await this.deps.currentSandbox();
      try {
        return await op(api, id);
      } catch (err) {
        if (!isSandboxUnavailable(err)) {
          throw err;
        }
        return await op(api, await this.wake());
      }
    } catch (err) {
      throw toFsError(err, path);
    }
  }

  private wake(): Promise<string> {
    this.waking ??= this.deps.wakeSandbox().finally(() => {
      this.waking = undefined;
    });
    return this.waking;
  }
}

/** Absolute, normalized, no trailing slash (except the root). */
export function normalizePath(path: string): string {
  const normalized = posix.normalize(`/${path}`);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/** True when the error means the sandbox itself is suspended or deleted, not the path. */
export function isSandboxUnavailable(err: unknown): boolean {
  const status = statusOf(err);
  const code = codeOf(err);
  return (status === 409 && code !== "Conflict") || (status === 404 && code === "SandboxNotFound");
}

function toFsError(err: unknown, path: string): Error {
  if (err instanceof SandboxFsError) {
    return err;
  }
  const status = statusOf(err);
  const code = codeOf(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 404 && code === "SandboxNotFound") {
    return new SandboxFsError("Unavailable", path, `The sandbox no longer exists: ${message}`);
  }
  if (status === 404) {
    return new SandboxFsError("FileNotFound", path);
  }
  if (status === 409 && code === "Conflict") {
    return new SandboxFsError("FileExists", path);
  }
  if (status === 409) {
    return new SandboxFsError("Unavailable", path, `The sandbox is not running: ${message}`);
  }
  if (status === 401 || status === 403) {
    return new SandboxFsError(
      "NoPermissions",
      path,
      `Access denied by the sandbox group (HTTP ${status}). Your account needs the "Container Apps SandboxGroup Data Owner" role.`,
    );
  }
  if (status === 400 && /not a directory/i.test(message)) {
    return new SandboxFsError("FileNotADirectory", path);
  }
  if (status === 400 && /is a directory/i.test(message)) {
    return new SandboxFsError("FileIsADirectory", path);
  }
  return err instanceof Error ? err : new Error(message);
}

async function tryFileInfo(api: SandboxFileApi, id: string, path: string): Promise<FileInfo | undefined> {
  try {
    return await api.getFileInfo(id, path);
  } catch (err) {
    if (statusOf(err) === 404 && codeOf(err) === "FileNotFound") {
      return undefined;
    }
    throw err;
  }
}

function checkStatus(result: { success: boolean; error?: string; message?: string }): void {
  if (!result.success) {
    throw new Error(result.error || result.message || "The sandbox reported a failure.");
  }
}

async function collect(response: { readableStreamBody?: NodeJS.ReadableStream }): Promise<Uint8Array> {
  if (!response.readableStreamBody) {
    return new Uint8Array();
  }
  const chunks: Buffer[] = [];
  for await (const chunk of response.readableStreamBody) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function baseType(info: { isDirectory: boolean }): number {
  return info.isDirectory ? FileType.Directory : FileType.File;
}

function timesAndSize(info: { modifiedTime: number; size: number }): { ctime: number; mtime: number; size: number } {
  const mtime = info.modifiedTime * 1000; // the API reports seconds
  return { ctime: mtime, mtime, size: info.size };
}

function statusOf(err: unknown): number | undefined {
  return (err as { statusCode?: number } | undefined)?.statusCode;
}

function codeOf(err: unknown): string | undefined {
  return (err as { code?: string } | undefined)?.code;
}
