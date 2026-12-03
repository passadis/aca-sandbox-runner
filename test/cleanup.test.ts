import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Sandbox } from "@azure/containerapps-sandbox";
import { ago, cleanupCandidates, deletionWarning, isOurs } from "../src/cleanup";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const stoppedDaysAgo = (days: number) =>
  ({ stoppedReason: "Idle", stoppedAt: new Date(NOW - days * DAY).toISOString() }) as Sandbox["stateDetails"];

function sandbox(id: string, overrides: Partial<Sandbox> = {}): Sandbox {
  return {
    id,
    sourcesRef: {},
    resources: { cpu: "1000m", memory: "2048Mi" },
    labels: { createdBy: "aca-sandbox-runner" },
    state: "Stopped",
    createdAt: new Date(NOW - 10 * DAY).toISOString(),
    stateDetails: stoppedDaysAgo(3),
    ...overrides,
  } as Sandbox;
}

const byId = (list: ReturnType<typeof cleanupCandidates>) => Object.fromEntries(list.map((c) => [c.id, c]));

describe("cleanupCandidates", () => {
  it("suggests only stopped sandboxes we created that no workspace here uses", () => {
    const list = cleanupCandidates(
      [
        sandbox("orphan-1"),
        sandbox("idle-orphan", { state: "Idle" }),
        sandbox("mine-now"),
        sandbox("other-ws"),
        sandbox("running", { state: "Running", stateDetails: undefined }),
        sandbox("foreign", { labels: { project: "demo-concierge", role: "orchestrator" } }),
        sandbox("unlabelled", { labels: undefined }),
      ],
      { currentId: "mine-now", known: { "other-ws": { workspace: "api-project", since: "" } }, now: NOW },
    );
    const c = byId(list);
    assert.deepEqual(
      list.filter((x) => x.suggested).map((x) => x.id).sort(),
      ["idle-orphan", "orphan-1"],
    );
    assert.equal(c["mine-now"].thisWorkspace, true);
    assert.equal(c["other-ws"].usedBy, "api-project");
    assert.equal(c.foreign.ours, false);
    assert.equal(c.unlabelled.ours, false);
  });

  it("does not report this workspace's sandbox as used by another workspace", () => {
    const [only] = cleanupCandidates([sandbox("a")], {
      currentId: "a",
      known: { a: { workspace: "same machine, other name", since: "" } },
      now: NOW,
    });
    assert.equal(only.usedBy, undefined);
    assert.match(only.description, /this workspace/);
  });

  it("lists ours first, suggested first, longest-stopped first, running last", () => {
    const list = cleanupCandidates(
      [
        sandbox("foreign", { labels: {} }),
        sandbox("running", { state: "Running", stateDetails: undefined }),
        sandbox("recent", { stateDetails: stoppedDaysAgo(1) }),
        sandbox("old", { stateDetails: stoppedDaysAgo(20) }),
        sandbox("current"),
      ],
      { currentId: "current", known: {}, now: NOW },
    );
    assert.deepEqual(list.map((c) => c.id), ["old", "recent", "current", "running", "foreign"]);
  });

  it("describes state, use, labels of foreign sandboxes, ports, storage and auto-delete", () => {
    const [foreign] = cleanupCandidates(
      [
        sandbox("8ebb65a4-104e-4040-a934-88272cecbf10", {
          labels: { project: "demo-concierge", role: "orchestrator" },
          ports: [{}, {}] as Sandbox["ports"],
          coldStorageSizeInMb: 187,
          lifecycle: { autoDelete: { enabled: true, deleteIntervalInDays: 30 } } as Sandbox["lifecycle"],
        }),
      ],
      { known: {}, now: NOW },
    );
    assert.equal(foreign.label, "$(debug-pause) 8ebb65a4");
    assert.equal(foreign.description, "Stopped 3 days ago");
    assert.equal(
      foreign.detail,
      "created 10 days ago · labels project=demo-concierge, role=orchestrator · 2 ports exposed · 187 MB stored · auto-deletes after 30 days idle",
    );
  });

  it("copes with missing dates and states", () => {
    const [c] = cleanupCandidates([sandbox("x", { state: undefined, stateDetails: undefined, createdAt: undefined })], {
      known: {},
      now: NOW,
    });
    assert.equal(c.description, "unknown state");
    assert.equal(c.suggested, false);
  });
});

describe("deletionWarning", () => {
  const [ours, foreign, inUse, current] = cleanupCandidates(
    [sandbox("ours"), sandbox("foreign", { labels: {} }), sandbox("in-use"), sandbox("current")],
    { currentId: "current", known: { "in-use": { workspace: "w", since: "" } }, now: NOW },
  ).sort((a, b) => ["ours", "foreign", "in-use", "current"].indexOf(a.id) - ["ours", "foreign", "in-use", "current"].indexOf(b.id));

  it("is plain for our own unused sandboxes", () => {
    const w = deletionWarning([ours]);
    assert.equal(w.message, "Delete 1 sandbox?");
    assert.doesNotMatch(w.detail, /⚠|another workspace|this workspace/);
  });

  it("warns about sandboxes this extension did not create", () => {
    assert.match(deletionWarning([foreign]).detail, /⚠ It was not created by ACA Sandbox Runner/);
    assert.match(deletionWarning([ours, foreign]).detail, /⚠ 1 of them was not created/);
  });

  it("mentions other workspaces and this workspace", () => {
    const w = deletionWarning([ours, inUse, current]);
    assert.equal(w.message, "Delete 3 sandboxes?");
    assert.match(w.detail, /One is reused by another workspace/);
    assert.match(w.detail, /One is this workspace's sandbox/);
  });
});

describe("helpers", () => {
  it("recognizes our label", () => {
    assert.equal(isOurs({ labels: { createdBy: "aca-sandbox-runner", extra: "x" } }), true);
    assert.equal(isOurs({ labels: { createdBy: "someone-else" } }), false);
    assert.equal(isOurs({}), false);
  });

  it("formats relative times", () => {
    assert.equal(ago(NOW - 10_000, NOW), "just now");
    assert.equal(ago(NOW - 5 * 60_000, NOW), "5 min ago");
    assert.equal(ago(NOW - 3 * 60 * 60_000, NOW), "3 h ago");
    assert.equal(ago(NOW - DAY, NOW), "1 day ago");
    assert.equal(ago(NOW - 12 * DAY, NOW), "12 days ago");
  });
});
