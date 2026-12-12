import { isWorkspaceRootAgent } from "@/subagents/policies";
import type { Agent } from "@/stores/session-store";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";

export interface SessionActivity {
  lastActivityAt: number;
}

export interface ActivitySource {
  serverId: string;
  agents: ReadonlyMap<
    string,
    Pick<Agent, "id" | "workspaceId" | "archivedAt" | "lastActivityAt"> &
      Partial<Pick<Agent, "turn" | "lastUserMessageAt" | "createdAt">>
  >;
}

// FORK(project-navigation): session activity, not git refreshes or status transitions, orders navigation.
export function buildSessionActivity(
  sources: readonly ActivitySource[],
): Map<string, SessionActivity> {
  const activity = new Map<string, SessionActivity>();
  for (const source of sources) {
    for (const agent of source.agents.values()) {
      if (agent.archivedAt || !agent.workspaceId) continue;
      const key = `${source.serverId}:${agent.workspaceId}`;
      const previous = activity.get(key);
      const timestamp = navigationActivityDate(agent);
      activity.set(key, {
        lastActivityAt: Math.max(previous?.lastActivityAt ?? 0, timestamp.getTime()),
      });
    }
  }
  return activity;
}

export function sortBySessionActivity(
  workspaces: readonly SidebarWorkspaceEntry[],
  activity: ReadonlyMap<string, SessionActivity>,
): SidebarWorkspaceEntry[] {
  return [...workspaces].sort((a, b) => {
    const delta =
      (activity.get(b.workspaceKey)?.lastActivityAt ?? 0) -
      (activity.get(a.workspaceKey)?.lastActivityAt ?? 0);
    return delta || a.workspaceKey.localeCompare(b.workspaceKey);
  });
}

// FORK(project-navigation): main-folder workspaces precede worktrees within a project.
export function groupMainFolderWorkspaces<T extends { workspaceKind: string }>(
  workspaces: readonly T[],
): T[] {
  return [
    ...workspaces.filter((workspace) => workspace.workspaceKind !== "worktree"),
    ...workspaces.filter((workspace) => workspace.workspaceKind === "worktree"),
  ];
}

export type InboxSection = "inbox" | "snoozed" | "done";
export interface SidebarSession {
  inbox?: Agent["inbox"];
  failed?: boolean;
  id: string;
  serverId: string;
  title: string;
  running: boolean;
  blocked: boolean;
  unread: boolean;
  lastActivityAt: number;
}

export type NavigationAgent = Pick<
  Agent,
  | "id"
  | "workspaceId"
  | "title"
  | "parentAgentId"
  | "archivedAt"
  | "pendingPermissions"
  | "turn"
  | "requiresAttention"
  | "inbox"
  | "attentionReason"
  | "background"
  | "lastActivityAt"
  | "createdAt"
  | "lastUserMessageAt"
>;

function navigationActivityDate(agent: {
  lastActivityAt: Date;
  turn?: Agent["turn"];
  lastUserMessageAt?: Date | null;
  createdAt?: Date;
}): Date {
  if (agent.turn?.phase === "open")
    return (
      agent.turn.startedAt ?? agent.lastUserMessageAt ?? agent.createdAt ?? agent.lastActivityAt
    );
  return agent.lastActivityAt;
}

// FORK(inbox-workspaces): project/session rows are projections of host agents, never local tabs.
export function buildWorkspaceSessions(
  sources: readonly {
    serverId: string;
    agents: ReadonlyMap<string, NavigationAgent>;
  }[],
): Map<string, SidebarSession[]> {
  const result = new Map<string, SidebarSession[]>();
  for (const { serverId, agents } of sources) {
    const roots = new Map<string, SidebarSession>();
    for (const agent of agents.values()) {
      if (agent.archivedAt || agent.background || !agent.workspaceId) continue;
      const parent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
      if (!isWorkspaceRootAgent(agent, parent)) continue;
      const blocked = agent.pendingPermissions.length > 0;
      const row: SidebarSession = {
        id: agent.id,
        serverId,
        title: agent.title ?? "",
        inbox: agent.inbox,
        failed: agent.attentionReason === "error",
        blocked,
        running: !blocked && agent.turn.phase === "open",
        unread: Boolean(agent.requiresAttention),
        lastActivityAt: navigationActivityDate(agent).getTime(),
      };
      roots.set(agent.id, row);
      const key = `${serverId}:${agent.workspaceId}`;
      const rows = result.get(key) ?? [];
      rows.push(row);
      result.set(key, rows);
    }
    contributeDescendantWork(agents, roots);
  }
  for (const rows of result.values())
    rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id));
  return result;
}

function contributeDescendantWork(
  agents: ReadonlyMap<string, NavigationAgent>,
  roots: Map<string, SidebarSession>,
): void {
  // Same-workspace descendants contribute work, but their attention remains in the track.
  for (const agent of agents.values()) {
    if (agent.archivedAt || (agent.turn.phase !== "open" && !agent.pendingPermissions.length))
      continue;
    const visited = new Set<string>();
    let current = agent;
    while (current.parentAgentId && !visited.has(current.id)) {
      visited.add(current.id);
      const parent = agents.get(current.parentAgentId);
      if (!parent || parent.workspaceId !== agent.workspaceId) break;
      const root = roots.get(parent.id);
      if (root && agent.pendingPermissions.length) {
        root.blocked = true;
        root.running = false;
      } else if (root && !root.blocked) root.running = true;
      current = parent;
    }
  }
}

export function inboxTime(session: SidebarSession) {
  const state = session.inbox;
  if (state?.state === "snoozed") {
    const config = state.snooze.config;
    return Date.parse(
      config.mode === "time" ? config.wakeAt : (config.deadlineAt ?? state.snooze.nextCheckAt),
    );
  }
  return Math.max(
    session.lastActivityAt,
    state?.state === "active" && state.resurfacedAt ? Date.parse(state.resurfacedAt) : 0,
  );
}

export function buildInboxSections(
  workspaces: readonly SidebarWorkspaceEntry[],
  sessions: ReadonlyMap<string, SidebarSession[]>,
  showDone: boolean,
  collapsed: ReadonlySet<string>,
) {
  const all = workspaces.flatMap((workspace) =>
    (sessions.get(workspace.workspaceKey) ?? []).map((session) => ({ session, workspace })),
  );
  return (["inbox", "snoozed", "done"] as const)
    .filter((id) => id !== "done" || showDone)
    .map((id) => {
      const items = all
        .filter(
          ({ session }) =>
            (session.blocked || !session.inbox || session.inbox.state === "active"
              ? "inbox"
              : session.inbox.state) === id,
        )
        .sort(
          (a, b) =>
            (inboxTime(a.session) - inboxTime(b.session)) * (id === "snoozed" ? 1 : -1) ||
            a.session.serverId.localeCompare(b.session.serverId) ||
            a.session.id.localeCompare(b.session.id),
        );
      return { id, items, collapsed: id !== "inbox" && collapsed.has("inbox:" + id) };
    });
}
