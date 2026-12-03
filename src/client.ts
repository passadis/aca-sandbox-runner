import * as vscode from "vscode";
import type { AccessToken, TokenCredential } from "@azure/core-auth";
import { AzureCliCredential, AzureDeveloperCliCredential, ChainedTokenCredential } from "@azure/identity";
import { DATA_PLANE_SCOPE, endpointForRegion, SandboxGroupClient } from "@azure/containerapps-sandbox";
import type { GroupSettings } from "./config";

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

export function createCredential(settings: GroupSettings): TokenCredential {
  if (settings.auth === "vscode") {
    return new VSCodeSessionCredential(settings.tenantId);
  }
  const tenantId = settings.tenantId || undefined;
  return new ChainedTokenCredential(
    new AzureCliCredential({ tenantId }),
    new AzureDeveloperCliCredential({ tenantId }),
  );
}

export function createGroupClient(settings: GroupSettings): SandboxGroupClient {
  return new SandboxGroupClient(
    createCredential(settings),
    endpointForRegion(settings.region),
    settings.subscriptionId,
    settings.resourceGroup,
    settings.sandboxGroup,
  );
}

export { DATA_PLANE_SCOPE };
