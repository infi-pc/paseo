import { selectIsCompactFileExplorerOpen, usePanelStore } from "@/stores/panel-store";
import {
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { AppOverlays } from "@/workspace-tabs/navigation";

export type ExplorerSidebarView = "changes" | "files" | "pr" | "activity" | "chapters";
export type ExplorerSidebarPresentation = "overlay" | "dock";

const VIEW_TARGETS: Record<ExplorerSidebarView, WorkspaceTabTarget> = {
  chapters: { kind: "chapters" },
  activity: { kind: "background_activity" },
  changes: { kind: "changes_tree" },
  files: { kind: "files" },
  pr: { kind: "pull_request" },
};

export interface ExplorerSidebarQuery {
  isCompact: boolean;
  workspaceKey: string | null;
}

export interface ExplorerSidebarCommand extends ExplorerSidebarQuery {
  /** A phone's Explorer is an app overlay. Defaults to `follow`. */
  overlays?: AppOverlays;
}

export function resolveExplorerSidebarPresentation(
  input: Pick<ExplorerSidebarQuery, "isCompact">,
): ExplorerSidebarPresentation {
  if (input.isCompact) {
    return "overlay";
  }
  return "dock";
}

// FORK(selection-toolbar): quoted drafts use the existing Explorer dock, not a main-pane split.
export function openWorkspaceTargetInExplorer(input: {
  workspaceKey: string | null;
  target: WorkspaceTabTarget;
}): string | null {
  if (!input.workspaceKey) return null;
  const store = useWorkspaceLayoutStore.getState();
  const paneId = store.showExplorerSidebar(input.workspaceKey);
  if (!paneId) return null;
  return store.openTab({
    workspaceKey: input.workspaceKey,
    target: input.target,
    intent: "reveal",
    placement: { mode: "pane", paneId },
  });
}

/** Reveals the Explorer sidebar and selects one of its navigation trees. */
export function openExplorerSidebarView(
  input: ExplorerSidebarQuery & { view: ExplorerSidebarView },
): void {
  if (!input.workspaceKey) return;
  const store = useWorkspaceLayoutStore.getState();
  const paneId = showExplorerSidebar(input);
  store.openTab({
    workspaceKey: input.workspaceKey,
    target: VIEW_TARGETS[input.view],
    intent: "reveal",
    placement: paneId ? { mode: "pane", paneId } : undefined,
  });
}

export function showExplorerSidebar(input: ExplorerSidebarCommand): string | null {
  if (input.isCompact && input.overlays !== "keep") {
    usePanelStore.getState().showMobileFileExplorer();
  }
  if (input.workspaceKey) {
    const store = useWorkspaceLayoutStore.getState();
    return input.isCompact
      ? store.ensureExplorerSidebar(input.workspaceKey)
      : store.showExplorerSidebar(input.workspaceKey);
  }
  return null;
}

export function hideExplorerSidebar(input: ExplorerSidebarCommand): void {
  if (input.isCompact) {
    if (input.overlays !== "keep") usePanelStore.getState().showMobileAgent();
    return;
  }
  if (input.workspaceKey) {
    useWorkspaceLayoutStore.getState().hideExplorerSidebar(input.workspaceKey);
  }
}

export function toggleExplorerSidebar(input: ExplorerSidebarCommand): void {
  if (input.isCompact) {
    if (isExplorerSidebarOpen(input)) hideExplorerSidebar(input);
    else showExplorerSidebar(input);
    return;
  }
  if (!input.workspaceKey) return;
  if (isExplorerSidebarOpen(input)) {
    hideExplorerSidebar(input);
  } else {
    showExplorerSidebar(input);
  }
}

export function useIsExplorerSidebarOpen(input: ExplorerSidebarQuery): boolean {
  const compactOpen = usePanelStore(selectIsCompactFileExplorerOpen);
  const paneOpen = useWorkspaceLayoutStore((state) =>
    input.workspaceKey ? selectIsExplorerSidebarVisible(state, input.workspaceKey) : false,
  );
  return input.isCompact ? compactOpen : paneOpen;
}

export function isExplorerSidebarOpen(input: ExplorerSidebarQuery): boolean {
  if (input.isCompact) {
    return selectIsCompactFileExplorerOpen(usePanelStore.getState());
  }
  return Boolean(
    input.workspaceKey &&
    selectIsExplorerSidebarVisible(useWorkspaceLayoutStore.getState(), input.workspaceKey),
  );
}
