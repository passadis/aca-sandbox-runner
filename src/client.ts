import * as vscode from "vscode";
import type { AccessToken, TokenCredential } from "@azure/core-auth";
import { AzureCliCredential, AzureDeveloperCliCredential, ChainedTokenCredential } from "@azure/identity";
import { DATA_PLANE_SCOPE, endpointForRegion, SandboxGroupClient } from "@azure/containerapps-sandbox";
import type { GroupSettings } from "./config";
import { ArmClient } from "./azureResources";
import {
  createExecSessionOpener,
  createExecStreamer,
  type ExecSessionOpener,
  type ExecStreamer,
} from "./execStream";

/**
 * Wraps VS Code's built-in Microsoft sign-in as an Azure TokenCredential.
 * Experimental: VS Code's first-party app may not be pre-authorized for the sandbox data-plane scope.
 */
class VSCodeSessionCredential implements TokenCredential {
  constructor(private readonly tenantId: string) {}

  async getToken(scopes: string | string[]): Promise<AccessToken | null> {
    const requested = Array.isArray(scopes) ? scopes : [scopes];
    const withTenant = this.tenantId ? [...requested, `VSCODE_TENANT:${this.tenantId}`] : requested;
    const session = await vscode.authentication.getSession("microsoft", withTenant, { createIfNone: true });
    // Sessions don't expose expiry; VS Code refreshes silently, so ask again in a few minutes.
    return { token: session.accessToken, expiresOnTimestamp: Date.now() + 5 * 60 * 1000 };
  }
}

export function createCredential(settings: Pick<GroupSettings, "auth" | "tenantId">): TokenCredential {
  if (settings.auth === "vscode") {
    return new VSCodeSessionCredential(settings.tenantId);
  }
  const tenantId = settings.tenantId || undefined;
  return new ChainedTokenCredential(
    new AzureCliCredential({ tenantId }),
    new AzureDeveloperCliCredential({ tenantId }),
  );
}

export interface GroupConnection {
  client: SandboxGroupClient;
  /** Live-streaming exec over the `/exec/stream` WebSocket, sharing the client's credential. */
  execStream: ExecStreamer;
  /** Interactive sessions (terminal) over the same WebSocket. */
  openSession: ExecSessionOpener;
}

export function createGroupConnection(settings: GroupSettings): GroupConnection {
  const credential = createCredential(settings);
  const endpoint = endpointForRegion(settings.region);
  const streamConnection = {
    credential,
    endpoint,
    subscriptionId: settings.subscriptionId,
    resourceGroup: settings.resourceGroup,
    sandboxGroup: settings.sandboxGroup,
  };
  return {
    client: new SandboxGroupClient(
      credential,
      endpoint,
      settings.subscriptionId,
      settings.resourceGroup,
      settings.sandboxGroup,
    ),
    execStream: createExecStreamer(streamConnection),
    openSession: createExecSessionOpener(streamConnection),
  };
}

/** Azure Resource Manager client (group picker, role grant); needs only the auth settings. */
export function createArmClient(settings: Pick<GroupSettings, "auth" | "tenantId">): ArmClient {
  return new ArmClient({ credential: createCredential(settings) });
}

export { DATA_PLANE_SCOPE };
