import { create } from "zustand";
import type { AnyWorkspaceSnooze as WorkspaceSnooze } from "@getpaseo/protocol/workspace-status-snooze";
import { useSessionStore } from "@/stores/session-store";

export interface SnoozeTarget {
  serverId: string;
  workspaceId: string;
  agentIds: string[];
  name: string;
  snooze: WorkspaceSnooze | null;
}
export const useSnoozeDialog = create<{ target: SnoozeTarget | null; close: () => void }>(
  (set) => ({
    target: null,
    close: () => set({ target: null }),
  }),
);
export function openWorkspaceSnooze(
  serverId: string,
  workspaceId: string,
  agentIds: string[],
): void {
  const workspace = useSessionStore.getState().sessions[serverId]?.workspaces.get(workspaceId);
  if (!workspace || !agentIds.length) return;
  const agent =
    agentIds.length === 1
      ? useSessionStore.getState().sessions[serverId]?.agents.get(agentIds[0])
      : undefined;
  useSnoozeDialog.setState({
    target: {
      serverId,
      workspaceId,
      agentIds,
      name: agent?.title ?? workspace.name,
      snooze: agent?.inbox?.state === "snoozed" ? agent.inbox.snooze : null,
    },
  });
}
