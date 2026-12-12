import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { create } from "zustand";

interface SidebarNavigationState {
  projectKey: string | null;
  inboxVisit: number;
  selectProject: (key: string | null) => void;
}

// A new app session opens Inbox. Switching projects never changes the open workspace.
export const useSidebarNavigationStore = create<SidebarNavigationState>((set) => ({
  projectKey: null,
  inboxVisit: 0,
  selectProject: (projectKey) =>
    set((state) =>
      projectKey === state.projectKey
        ? state
        : {
            projectKey,
            inboxVisit: state.inboxVisit + 1,
          },
    ),
}));

// Only an explicit rail or picker choice exits status grouping. Following the
// active workspace from history must leave the user's grouping preference intact.
export function selectSidebarProject(key: string | null): void {
  const view = useSidebarViewStore.getState();
  if (view.groupMode !== "project") view.setGroupMode("project");
  useSidebarNavigationStore.getState().selectProject(key);
}
