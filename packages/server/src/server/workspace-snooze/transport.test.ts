import { WorkspaceStatusSnoozeChecker } from "./status.js";
import { afterEach, expect, test } from "vitest";
import {
  createDaemonTestContext,
  type DaemonTestContext,
} from "../test-utils/daemon-test-context.js";
import type { PushPayload } from "../push/index.js";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

let context: DaemonTestContext | undefined;
afterEach(async () => {
  await context?.cleanup();
});
test("snooze RPCs publish directory state and a due session emits one wake notification", async () => {
  const pushes: PushPayload[] = [];
  context = await createDaemonTestContext({
    pushNotificationSender: {
      send: async (payload) => {
        pushes.push(payload);
      },
    },
  });
  const { client, daemon } = context;
  const created = await client.createWorkspace({
    source: { kind: "directory", path: daemon.paseoHome },
  });
  if (!created.workspace) throw new Error(created.error ?? "No workspace");
  const workspaceId = created.workspace.id;
  const { id: agentId } = await client.createAgent({
    provider: "codex",
    cwd: daemon.paseoHome,
    workspaceId,
  });
  async function inbox() {
    return (await client.fetchAgent(agentId))?.agent.inbox;
  }
  async function snooze() {
    const value = await inbox();
    return value?.state === "snoozed" ? value.snooze : null;
  }
  const feed = client.observeEvents(["workspace.snooze.woke"], { notifications: true });
  const wakes: SessionOutboundMessage[] = [];
  feed.subscribe({
    snapshot: () => {},
    update: (event) => {
      wakes.push(event);
    },
  });
  await feed.ready;
  await client.updateSessionInbox(agentId, {
    kind: "snooze",
    config: {
      mode: "time",
      wakeAt: new Date(Date.now() + 1000).toISOString(),
      timezone: "UTC",
    },
  });
  expect((await snooze())?.config.mode).toBe("time");
  const sibling = await client.createAgent({
    provider: "codex",
    cwd: daemon.paseoHome,
    workspaceId,
  });
  await client.updateSessionInbox(sibling.id, { kind: "done" });
  expect((await client.fetchAgent(sibling.id))?.agent.inbox?.state).toBe("done");
  await expect.poll(() => pushes.length, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => wakes.length).toBe(1);
  expect(pushes[0].data).toMatchObject({ workspaceId });
  expect(wakes[0]).toMatchObject({
    type: "workspace.snooze.woke",
    payload: { workspaceId, agentId, shouldNotify: false },
  });
  expect(await inbox()).toMatchObject({ state: "active", reminder: true });
  expect((await client.fetchAgent(sibling.id))?.agent.inbox?.state).toBe("done");
  await client.updateSessionInbox(sibling.id, { kind: "restore" });
  expect((await client.fetchAgent(sibling.id))?.agent.inbox?.state).toBe("active");
  await feed.release();
  await client.removeProject(created.workspace.projectId);
}, 30_000);

test("unavailable Luna remains snoozed with an inspectable failed background check", async () => {
  context = await createDaemonTestContext();
  const { client, daemon } = context;
  const created = await client.createWorkspace({
    source: { kind: "directory", path: daemon.paseoHome },
  });
  if (!created.workspace) throw new Error(created.error ?? "No workspace");
  const workspaceId = created.workspace.id;
  const { id: agentId } = await client.createAgent({
    provider: "codex",
    cwd: daemon.paseoHome,
    workspaceId,
  });
  async function inbox() {
    return (await client.fetchAgent(agentId))?.agent.inbox;
  }
  async function snooze() {
    const value = await inbox();
    return value?.state === "snoozed" ? value.snooze : null;
  }
  await client.updateSessionInbox(agentId, {
    kind: "snooze",
    config: {
      mode: "ai",
      prompt: "CI passes",
      intervalHours: 24,
    },
  });
  await expect.poll(async () => (await snooze())?.lastCheck?.status).toBe("unknown");
  const activity = await client.getBackgroundActivity();
  expect(activity.requests.filter((request) => request.snoozeCheck)).toMatchObject([
    {
      workspaceId,
      status: "failed",
      attempts: [{ provider: "codex", configuredModel: "gpt-6-luna" }],
    },
  ]);
  await client.updateSessionInbox(agentId, { kind: "restore" });
  await client.removeProject(created.workspace.projectId);
}, 30_000);

test("status snooze round-trips its additive payload and a changed issue wakes through the SDK", async () => {
  const id = "6e22bbbf-7d65-4463-8c1e-9ea7f8914abc";
  let state = { id: "review", name: "Review" };
  const checker = new WorkspaceStatusSnoozeChecker({
    github: {
      readFixedPullRequestStatus: async () => {
        throw new Error("Unexpected GitHub read");
      },
    },
    git: {
      getSnapshot: async () => {
        throw new Error("Unexpected checkout discovery");
      },
    },
    linear: {
      getIssues: async () => [],
      readIssueStates: async () => [{ id, issue: { id, identifier: "APP-1", state } }],
    },
    autoArchiveAfterMerge: () => false,
    beforeWake: async () => {},
  });
  context = await createDaemonTestContext({ workspaceStatusSnoozeChecker: checker });
  const { client, daemon } = context;
  const created = await client.createWorkspace({
    source: { kind: "directory", path: daemon.paseoHome },
  });
  if (!created.workspace) throw new Error("Workspace missing");
  const workspaceId = created.workspace.id;
  const { id: agentId } = await client.createAgent({
    provider: "codex",
    cwd: daemon.paseoHome,
    workspaceId,
  });
  async function inbox() {
    return (await client.fetchAgent(agentId))?.agent.inbox;
  }
  async function snooze() {
    const value = await inbox();
    return value?.state === "snoozed" ? value.snooze : null;
  }
  await client.updateSessionInbox(agentId, {
    kind: "snooze",
    config: {
      mode: "status",
      intervalMinutes: 5,
      targets: [{ kind: "linear", issueId: id }],
    },
  });
  expect(await snooze()).toMatchObject({
    config: { mode: "status" },
    baseline: [{ value: "review" }],
  });
  const discovered = await client.discoverWorkspaceStatusSnooze(workspaceId, agentId);
  expect(discovered.candidates).toMatchObject([
    { target: { kind: "linear", issueId: id }, value: "review" },
  ]);
  expect(discovered.errors).toEqual([]);
  state = { id: "done", name: "Done" };
  await client.updateSessionInbox(agentId, { kind: "check" });
  await expect.poll(snooze).toBeNull();
  await client.removeProject(created.workspace.projectId);
}, 30_000);
