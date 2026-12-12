import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { WorkspaceRegistry, PersistedWorkspaceRecord } from "../workspace-registry.js";

// The scheduler keys checks by agent, but checks still use the real workspace ID and cwd.
export function sessionSnoozeRegistry(
  agents: AgentManager,
  storage: AgentStorage,
  workspaces: WorkspaceRegistry,
) {
  async function get(agentId: string) {
    const record = await storage.get(agentId);
    if (!record?.workspaceId || record.internal || record.archivedAt) return null;
    const workspace = await workspaces.get(record.workspaceId);
    if (!workspace || workspace.archivedAt) return null;
    const inbox = agents.getAgent(agentId)?.inbox ?? record.inbox;
    return {
      ...workspace,
      agentId,
      title: record.title ?? workspace.title,
      snooze: inbox?.state === "snoozed" ? inbox.snooze : null,
    };
  }
  return {
    get,
    subscribeSnoozeChanges(listener: (id: string, revision?: string) => void) {
      return agents.subscribe(
        (event) => {
          if (event.type === "agent_removed") listener(event.agentId);
          if (event.type === "agent_state") {
            const { id, inbox } = event.agent;
            listener(id, inbox?.state === "snoozed" ? inbox.snooze.id : undefined);
          }
        },
        { replayState: false },
      );
    },
    async listActive() {
      const targets = [];
      for (const record of await storage.listActive()) {
        if (record.inbox?.state !== "snoozed") continue;
        const target = await get(record.id);
        if (target?.snooze) targets.push(target);
      }
      return targets;
    },
    async update(
      agentId: string,
      mutate: (current: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
    ) {
      const target = await get(agentId);
      if (!target) return null;
      let result = target;
      await agents.updateInbox(agentId, (current) => {
        const before = { ...target, snooze: current?.state === "snoozed" ? current.snooze : null };
        const after = mutate(before);
        if (after === before) return current;
        result = { ...target, snooze: after.snooze ?? null };
        return after.snooze
          ? { state: "snoozed", snooze: after.snooze }
          : { state: "active", resurfacedAt: after.updatedAt, reminder: true };
      });
      return result;
    },
  };
}
