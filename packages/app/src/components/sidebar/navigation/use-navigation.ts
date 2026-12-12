import { useMemo } from "react";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useSessionStore, type Agent } from "@/stores/session-store";

import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  buildSessionActivity,
  buildWorkspaceSessions,
  groupMainFolderWorkspaces,
  sortBySessionActivity,
  buildInboxSections,
} from "./model";
import { useSidebarNavigationStore } from "./store";

export function useSidebarNavigation(
  projects: SidebarProjectEntry[],
  workspaces: ReadonlyMap<string, SidebarWorkspaceEntry>,
) {
  const projectKey = useSidebarNavigationStore((state) => state.projectKey);
  const showDone = useSidebarNavigationStore((state) => state.showDone);
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedProjectKeys);
  const serverIds = useMemo(
    () => [...new Set(projects.flatMap((project) => project.hosts.map((host) => host.serverId)))],
    [projects],
  );
  const sources = useStoreWithEqualityFn(
    useSessionStore,
    (state): { serverId: string; agents: ReadonlyMap<string, Agent> }[] =>
      serverIds.flatMap((serverId) => {
        const session = state.sessions[serverId];
        return session ? [{ serverId, agents: session.agents }] : [];
      }),
    (a, b) =>
      a.length === b.length &&
      a.every(
        (source, index) =>
          source.serverId === b[index].serverId && source.agents === b[index].agents,
      ),
  );
  const activity = useMemo(() => buildSessionActivity(sources), [sources]);
  const sessions = useMemo(() => buildWorkspaceSessions(sources), [sources]);
  const selectedProject = projects.find((project) => project.viewKey === projectKey) ?? null;
  const sorted = useMemo(
    () => sortBySessionActivity([...workspaces.values()], activity),
    [workspaces, activity],
  );
  const sections = useMemo(
    () => buildInboxSections(sorted, sessions, showDone, collapsed),
    [sorted, sessions, showDone, collapsed],
  );
  const rows = useMemo(
    () =>
      selectedProject
        ? groupMainFolderWorkspaces(
            sorted.filter((workspace) => workspace.projectViewKey === selectedProject.viewKey),
          )
        : sorted,
    [selectedProject, sorted],
  );
  const unreadByProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const workspace of workspaces.values()) {
      const count = sessions
        .get(workspace.workspaceKey)
        ?.filter(
          (s) => s.unread && s.inbox?.state !== "snoozed" && s.inbox?.state !== "done",
        ).length;
      if (count)
        counts.set(workspace.projectViewKey, (counts.get(workspace.projectViewKey) ?? 0) + count);
    }
    return counts;
  }, [workspaces, sessions]);
  return useMemo(
    () => ({ rows, selectedProject, unreadByProject, sessions, sections }),
    [rows, selectedProject, unreadByProject, sessions, sections],
  );
}
