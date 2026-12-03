import * as vscode from "vscode";
import { formatForModel } from "./format";
import type { RunOutcome } from "./sandboxService";

export const TOOL_NAME = "aca-sandbox_run_code";

export interface RunCodeInput {
  language: string;
  code: string;
}

export type RunCode = (
  languageId: string,
  code: string,
  token: vscode.CancellationToken,
) => Promise<RunOutcome>;

/**
 * Lets Copilot agent mode (and any other chat participant) run code in the sandbox.
 * The user is asked to confirm every run, because it creates billable Azure resources.
 */
export class RunCodeTool implements vscode.LanguageModelTool<RunCodeInput> {
  constructor(private readonly runCode: RunCode) {}

  prepareInvocation(
    options: vscode.LanguageModelToolInvocationPrepareOptions<RunCodeInput>,
  ): vscode.PreparedToolInvocation {
    const { language, code } = options.input;
    const preview = code.length > 2000 ? `${code.slice(0, 2000)}\n…` : code;
    const message = new vscode.MarkdownString();
    message.appendMarkdown("Run this code in your Azure Container Apps Sandbox?\n\n");
    message.appendCodeblock(preview, language);
    return {
      invocationMessage: `Running ${language} in ACA Sandbox…`,
      confirmationMessages: { title: "Run in ACA Sandbox", message },
    };
  }

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<RunCodeInput>,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    const { language, code } = options.input;
    if (!code?.trim()) {
      throw new Error("The 'code' input is empty.");
    }
    const outcome = await this.runCode(language, code, token);
    return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(formatForModel(outcome))]);
  }
}
