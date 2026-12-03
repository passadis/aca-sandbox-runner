// Azure Resource Manager calls the data-plane SDK can't make: list subscriptions and sandbox
// groups (for the group picker) and grant the data-plane role on a group.
// No `vscode` import: unit-tested with a fake fetch.

import { randomUUID } from "node:crypto";
import type { TokenCredential } from "@azure/core-auth";

export const ARM_ENDPOINT = "https://management.azure.com";
export const ARM_SCOPE = "https://management.azure.com/.default";
/** Version the `aca` CLI uses for Microsoft.App/sandboxGroups (2026-12). */
export const SANDBOX_GROUPS_API_VERSION = "2026-02-01-preview";
const SUBSCRIPTIONS_API_VERSION = "2022-12-01";
const ROLE_ASSIGNMENTS_API_VERSION = "2022-04-01";
/** Built-in role "Container Apps SandboxGroup Data Owner" (same ID in every tenant). */
export const SANDBOX_DATA_OWNER_ROLE_ID = "c24cf47c-5077-412d-a19c-45202126392c";

export interface SubscriptionInfo {
  subscriptionId: string;
  name: string;
  tenantId: string;
}

export interface SandboxGroupInfo {
  id: string;
  name: string;
  subscriptionId: string;
  resourceGroup: string;
  location: string;
  provisioningState?: string;
}

export class ArmError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ArmError";
  }
}

export interface ArmClientOptions {
  credential: TokenCredential;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  endpoint?: string;
}

export class ArmClient {
  private readonly credential: TokenCredential;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;

  constructor(options: ArmClientOptions) {
    this.credential = options.credential;
    this.fetchImpl = options.fetch ?? fetch;
    this.endpoint = options.endpoint ?? ARM_ENDPOINT;
  }

  async listSubscriptions(signal?: AbortSignal): Promise<SubscriptionInfo[]> {
    const items = await this.getAll<{ subscriptionId: string; displayName: string; tenantId: string; state?: string }>(
      `/subscriptions?api-version=${SUBSCRIPTIONS_API_VERSION}`,
      signal,
    );
    return items
      .filter((s) => !s.state || s.state === "Enabled")
      .map((s) => ({ subscriptionId: s.subscriptionId, name: s.displayName, tenantId: s.tenantId }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listSandboxGroups(subscriptionId: string, signal?: AbortSignal): Promise<SandboxGroupInfo[]> {
    const items = await this.getAll<{
      id: string;
      name: string;
      location: string;
      properties?: { provisioningState?: string };
    }>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}/providers/Microsoft.App/sandboxGroups` +
        `?api-version=${SANDBOX_GROUPS_API_VERSION}`,
      signal,
    );
    return items
      .map((g) => ({
        id: g.id,
        name: g.name,
        subscriptionId,
        resourceGroup: resourceGroupFromId(g.id),
        location: normalizeLocation(g.location),
        provisioningState: g.properties?.provisioningState,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Grants the signed-in user "Container Apps SandboxGroup Data Owner" on a sandbox group.
   * Returns false when the assignment already existed. Requires permission to assign roles
   * (Owner or User Access Administrator); otherwise throws an ArmError with status 403.
   */
  async grantSandboxDataOwner(groupResourceId: string, signal?: AbortSignal): Promise<boolean> {
    const principalId = await this.signedInPrincipalId(signal);
    const subscriptionId = groupResourceId.split("/")[2];
    const path =
      `${groupResourceId}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}` +
      `?api-version=${ROLE_ASSIGNMENTS_API_VERSION}`;
    const body = {
      properties: {
        roleDefinitionId:
          `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/` +
          SANDBOX_DATA_OWNER_ROLE_ID,
        principalId,
        principalType: "User",
      },
    };
    try {
      await this.request("PUT", path, body, signal);
      return true;
    } catch (err) {
      if (err instanceof ArmError && err.statusCode === 409 && err.code === "RoleAssignmentExists") {
        return false;
      }
      throw err;
    }
  }

  /** Object ID (`oid`) of the signed-in principal, read from the ARM access token. */
  async signedInPrincipalId(signal?: AbortSignal): Promise<string> {
    const oid = claimsFromJwt(await this.token(signal)).oid;
    if (typeof oid !== "string" || !oid) {
      throw new Error("Could not determine your Microsoft Entra object ID from the access token.");
    }
    return oid;
  }

  private async getAll<T>(path: string, signal?: AbortSignal): Promise<T[]> {
    const items: T[] = [];
    let next: string | undefined = path;
    for (let page = 0; next && page < 100; page++) {
      const result = (await this.request("GET", next, undefined, signal)) as { value?: T[]; nextLink?: string };
      items.push(...(result.value ?? []));
      next = result.nextLink;
    }
    return items;
  }

  private async request(method: string, pathOrUrl: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const url = pathOrUrl.startsWith("https://") || pathOrUrl.startsWith("http://") ? pathOrUrl : this.endpoint + pathOrUrl;
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${await this.token(signal)}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    const json = text ? safeJson(text) : undefined;
    if (!response.ok) {
      const error = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ArmError(
        `${method} ${new URL(url).pathname} failed (HTTP ${response.status})${error?.message ? `: ${error.message}` : ""}`,
        response.status,
        error?.code,
      );
    }
    return json;
  }

  private async token(signal?: AbortSignal): Promise<string> {
    const token = await this.credential.getToken(ARM_SCOPE, { abortSignal: signal });
    if (!token?.token) {
      throw new Error("No access token was returned for Azure Resource Manager.");
    }
    return token.token;
  }
}

export function sandboxGroupResourceId(subscriptionId: string, resourceGroup: string, groupName: string): string {
  return (
    `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}` +
    `/providers/Microsoft.App/sandboxGroups/${groupName}`
  );
}

export function resourceGroupFromId(id: string): string {
  return /\/resourceGroups\/([^/]+)/i.exec(id)?.[1] ?? "";
}

/** "Germany West Central" → "germanywestcentral" (the data-plane endpoint needs the short name). */
export function normalizeLocation(location: string): string {
  return location.replace(/\s+/g, "").toLowerCase();
}

export function claimsFromJwt(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) return {};
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
