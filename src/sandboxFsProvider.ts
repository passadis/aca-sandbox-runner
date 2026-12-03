import * as vscode from "vscode";
import { normalizePath, type SandboxFileSystem, SandboxFsError } from "./sandboxFs";

/** `acasandbox:/path` is `path` in the workspace's reused sandbox. */
export const SANDBOX_SCHEME = "acasandbox";

export function sandboxUri(path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SANDBOX_SCHEME, path: normalizePath(path) });
}

/**
 * Bridges {@link SandboxFileSystem} to VS Code. The sandbox API has no change notifications, so
 * `watch` is a no-op and {@link refresh} re-announces the folders the Explorer has listed.
 */
export class SandboxFileSystemProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  /** Folders that have been listed, so a refresh can tell the Explorer to re-read them. */
  private readonly listed = new Set<string>();

  constructor(private readonly fs: SandboxFileSystem) {}

  dispose(): void {
    this.emitter.dispose();
  }

  /** Re-read every listed folder (after a run, a terminal session, or a sandbox replacement). */
  refresh(): void {
    if (this.listed.size) {
      this.emitter.fire([...this.listed].map((path) => ({ type: vscode.FileChangeType.Changed, uri: sandboxUri(path) })));
    }
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return translate(uri, () => this.fs.stat(uri.path));
  }

  async readDirectory(uri: vscode.Uri): Promise<Array<[string, vscode.FileType]>> {
    const entries = await translate(uri, () => this.fs.readDirectory(uri.path));
    this.listed.add(normalizePath(uri.path));
    return entries;
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return translate(uri, () => this.fs.readFile(uri.path));
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const created = await translate(uri, () => this.fs.writeFile(uri.path, content, options));
    this.fire(created ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed, uri);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await translate(uri, () => this.fs.createDirectory(uri.path));
    this.fire(vscode.FileChangeType.Created, uri);
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    await translate(uri, () => this.fs.delete(uri.path, options));
    this.forget(uri);
    this.fire(vscode.FileChangeType.Deleted, uri);
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    await translate(oldUri, () => this.fs.rename(oldUri.path, newUri.path, options));
    this.forget(oldUri);
    this.emitter.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }

  async copy(source: vscode.Uri, destination: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    await translate(source, () => this.fs.copy(source.path, destination.path, options));
    this.fire(vscode.FileChangeType.Created, destination);
  }

  private fire(type: vscode.FileChangeType, uri: vscode.Uri): void {
    this.emitter.fire([{ type, uri }]);
  }

  private forget(uri: vscode.Uri): void {
    const path = normalizePath(uri.path);
    for (const listed of this.listed) {
      if (listed === path || listed.startsWith(`${path}/`)) {
        this.listed.delete(listed);
      }
    }
  }
}

async function translate<T>(uri: vscode.Uri, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (!(err instanceof SandboxFsError)) {
      throw err;
    }
    // Errors about another path (e.g. a rename's target) keep their own URI.
    const target = err.path === normalizePath(uri.path) ? uri : uri.with({ path: err.path });
    switch (err.kind) {
      case "FileNotFound":
        throw vscode.FileSystemError.FileNotFound(target);
      case "FileExists":
        throw vscode.FileSystemError.FileExists(target);
      case "FileIsADirectory":
        throw vscode.FileSystemError.FileIsADirectory(target);
      case "FileNotADirectory":
        throw vscode.FileSystemError.FileNotADirectory(target);
      case "NoPermissions":
        throw vscode.FileSystemError.NoPermissions(err.message);
      case "Unavailable":
        throw vscode.FileSystemError.Unavailable(err.message);
    }
  }
}
