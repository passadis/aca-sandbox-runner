// Pure helpers (no vscode import) so they can be unit-tested with node:test.

/** File extension to use when uploading a snippet, keyed by VS Code language ID. */
const EXTENSIONS: Record<string, string> = {
  python: "py",
  javascript: "js",
  typescript: "ts",
  shellscript: "sh",
  ruby: "rb",
  go: "go",
  powershell: "ps1",
  php: "php",
  perl: "pl",
  r: "R",
};

export function extensionFor(languageId: string): string {
  return EXTENSIONS[languageId] ?? "txt";
}

/** Directory inside the sandbox where snippets are uploaded. */
export const SNIPPET_DIR = "/tmp/aca-sandbox-runner";

export function snippetPath(languageId: string, runId: string): string {
  // Go requires main packages to live in a .go file; keep names simple and shell-safe.
  const safeId = runId.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${SNIPPET_DIR}/snippet-${safeId}.${extensionFor(languageId)}`;
}

/**
 * Builds the shell command that runs an uploaded snippet.
 * Throws when no runner is configured for the language.
 */
export function buildRunCommand(
  languageId: string,
  filePath: string,
  runners: Record<string, string>,
): string {
  const template = runners[languageId];
  if (!template) {
    const known = Object.keys(runners).sort().join(", ");
    throw new Error(
      `No runner configured for language "${languageId}". Known languages: ${known}. ` +
        `Add one under the "acaSandbox.runners" setting.`,
    );
  }
  if (!template.includes("{file}")) {
    throw new Error(`Runner for "${languageId}" must contain the {file} placeholder: "${template}"`);
  }
  return template.split("{file}").join(shellQuote(filePath));
}

/** POSIX single-quote escaping. */
export function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Truncates long output so we don't flood the Output panel or a model's context window. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n… [${omitted} more characters truncated]`;
}
