import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ArmClient,
  ArmError,
  claimsFromJwt,
  normalizeLocation,
  resourceGroupFromId,
  SANDBOX_DATA_OWNER_ROLE_ID,
  sandboxGroupResourceId,
} from "../src/azureResources";

const jwt = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

interface Call {
  method: string;
  url: string;
  body?: unknown;
  auth?: string;
}

/** Fake fetch: routes by "METHOD path-prefix" to canned responses and records calls. */
function fakeFetch(routes: Record<string, (call: Call) => { status: number; body?: unknown }>) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
    };
    calls.push(call);
    const path = new URL(url).pathname + new URL(url).search;
    const key = Object.keys(routes).find((k) => {
      const [method, prefix] = k.split(" ");
      return method === call.method && path.startsWith(prefix);
    });
    if (!key) throw new Error(`unexpected ${call.method} ${path}`);
    const { status, body } = routes[key](call);
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { impl, calls };
}

const credential = { getToken: async () => ({ token: jwt({ oid: "oid-123" }), expiresOnTimestamp: Date.now() + 60_000 }) };

describe("ArmClient", () => {
  it("lists enabled subscriptions sorted by name", async () => {
    const { impl } = fakeFetch({
      "GET /subscriptions?": () => ({
        status: 200,
        body: {
          value: [
            { subscriptionId: "b", displayName: "Zeta", tenantId: "t", state: "Enabled" },
            { subscriptionId: "a", displayName: "Alpha", tenantId: "t", state: "Enabled" },
            { subscriptionId: "c", displayName: "Old", tenantId: "t", state: "Disabled" },
          ],
        },
      }),
    });
    const subs = await new ArmClient({ credential, fetch: impl }).listSubscriptions();
    assert.deepEqual(subs.map((s) => s.name), ["Alpha", "Zeta"]);
  });

  it("lists sandbox groups across pages and maps resource group and region", async () => {
    const id = (rg: string, name: string) =>
      `/subscriptions/s1/resourceGroups/${rg}/providers/Microsoft.App/sandboxGroups/${name}`;
    const { impl, calls } = fakeFetch({
      "GET /subscriptions/s1/providers/Microsoft.App/sandboxGroups?api-version=2026-02-01-preview": () => ({
        status: 200,
        body: {
          value: [{ id: id("rg-b", "zeta"), name: "zeta", location: "East US 2", properties: { provisioningState: "Succeeded" } }],
          nextLink: "https://management.azure.com/next-page?x=1",
        },
      }),
      "GET /next-page": () => ({
        status: 200,
        body: { value: [{ id: id("rg-a", "alpha"), name: "alpha", location: "germanywestcentral", properties: {} }] },
      }),
    });
    const groups = await new ArmClient({ credential, fetch: impl }).listSandboxGroups("s1");
    assert.deepEqual(
      groups.map((g) => [g.name, g.resourceGroup, g.location, g.subscriptionId]),
      [
        ["alpha", "rg-a", "germanywestcentral", "s1"],
        ["zeta", "rg-b", "eastus2", "s1"],
      ],
    );
    assert.equal(calls.length, 2);
    assert.match(calls[0].auth!, /^Bearer h\./);
  });

  it("grants the Data Owner role to the signed-in user's object ID", async () => {
    const { impl, calls } = fakeFetch({
      "PUT /subscriptions/s1/resourceGroups/rg/providers/Microsoft.App/sandboxGroups/g/providers/Microsoft.Authorization/roleAssignments/":
        () => ({ status: 201, body: {} }),
    });
    const scope = sandboxGroupResourceId("s1", "rg", "g");
    assert.equal(await new ArmClient({ credential, fetch: impl }).grantSandboxDataOwner(scope), true);
    assert.deepEqual(calls[0].body, {
      properties: {
        roleDefinitionId: `/subscriptions/s1/providers/Microsoft.Authorization/roleDefinitions/${SANDBOX_DATA_OWNER_ROLE_ID}`,
        principalId: "oid-123",
        principalType: "User",
      },
    });
    assert.match(calls[0].url, /roleAssignments\/[0-9a-f-]{36}\?api-version=2022-04-01$/);
  });

  it("treats an existing assignment as success without a new grant", async () => {
    const { impl } = fakeFetch({
      "PUT /": () => ({ status: 409, body: { error: { code: "RoleAssignmentExists", message: "exists" } } }),
    });
    assert.equal(await new ArmClient({ credential, fetch: impl }).grantSandboxDataOwner(sandboxGroupResourceId("s", "r", "g")), false);
  });

  it("surfaces a 403 when the user may not assign roles", async () => {
    const { impl } = fakeFetch({
      "PUT /": () => ({ status: 403, body: { error: { code: "AuthorizationFailed", message: "no write" } } }),
    });
    await assert.rejects(
      new ArmClient({ credential, fetch: impl }).grantSandboxDataOwner(sandboxGroupResourceId("s", "r", "g")),
      (err: unknown) => err instanceof ArmError && err.statusCode === 403 && /no write/.test(err.message),
    );
  });
});

describe("azureResources helpers", () => {
  it("parses IDs, regions and token claims", () => {
    assert.equal(resourceGroupFromId("/subscriptions/s/resourceGroups/My-RG/providers/x/y/z"), "My-RG");
    assert.equal(normalizeLocation("Germany West Central"), "germanywestcentral");
    assert.deepEqual(claimsFromJwt(jwt({ oid: "x" })), { oid: "x" });
    assert.deepEqual(claimsFromJwt("garbage"), {});
  });
});
