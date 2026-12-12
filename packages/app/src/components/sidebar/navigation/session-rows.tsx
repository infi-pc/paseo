import { useState, useRef } from "react";
import Swipeable, {
  SwipeDirection,
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Clock from "lucide-react-native/icons/clock";
import Check from "lucide-react-native/icons/check";
import Undo from "lucide-react-native/icons/undo-2";
import { HostBadge } from "@/hosts/host-badge";
import type { HostBadgeModel } from "@/hosts/appearance";
import { ProjectStatusIndicator } from "../project-leading-visual";
import { getSidebarRowBackdrop } from "../sidebar-row-backdrop";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import { useOptionalToast } from "@/contexts/toast-context";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
  ContextMenuItem,
} from "@/components/ui/context-menu";
import { useInboxAction } from "@/workspace-snooze/actions";
import { openWorkspaceSnooze } from "@/workspace-snooze/store";
import { useSessionStore } from "@/stores/session-store";
import { archiveAgent } from "@/hooks/use-archive-agent";
import { useQueryClient } from "@tanstack/react-query";
import { inboxTime } from "./model";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { DensityIcon } from "@/components/ui/density-icon";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { densityIconBox } from "@/styles/density";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { PressHighlight } from "@/components/ui/press-highlight";
// FORK(inbox-workspaces): shared host-session shortcuts for Inbox and project panels.
import { createContext, useContext, useCallback, useMemo, type ReactNode } from "react";
import {
  View,
  Text,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import type { InboxSection, SidebarSession } from "./model";
import type { useSidebarNavigation } from "./use-navigation";

const LEADING_SLOT_HEIGHT = 20;

export const SidebarSessionsContext = createContext<
  Pick<ReturnType<typeof useSidebarNavigation>, "sessions" | "sections" | "unreadByProject"> &
    Partial<Pick<ReturnType<typeof useSidebarNavigation>, "rows" | "selectedProject">>
>({ sessions: new Map(), sections: [], unreadByProject: new Map() });
export type SessionSection = InboxSection | "status";
export function useWorkspaceSessionDisclosure(workspaceKey: string, section?: SessionSection) {
  const { sessions } = useContext(SidebarSessionsContext);
  const preferenceKey = `sessions:${section ?? "project"}:${workspaceKey}`;
  const preference = useSidebarCollapsedSectionsStore((state) =>
    state.collapsedProjectKeys.has(preferenceKey),
  );
  const togglePreference = useSidebarCollapsedSectionsStore(
    (state) => state.toggleProjectCollapsed,
  );
  const expanded = section === undefined || section === "status" ? preference : !preference;
  const toggle = useCallback(
    () => togglePreference(preferenceKey),
    [togglePreference, preferenceKey],
  );
  const rows = sessions.get(workspaceKey) ?? [];
  return { rows, hasSessions: rows.length > 0, expanded, toggle };
}

export function WorkspaceLeadingSessionToggle({
  workspaceKey,
  section,
  isHovered,
  disabled = false,
  children,
}: {
  workspaceKey: string;
  section?: SessionSection;
  isHovered: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { hasSessions, expanded, toggle } = useWorkspaceSessionDisclosure(workspaceKey, section);
  const showChevron = isHovered || isNative || isCompact;
  const expansionState = useMemo(() => ({ expanded }), [expanded]);
  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
  }, []);
  const handlePressOut = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
  }, []);
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      toggle();
    },
    [toggle],
  );
  const buttonStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.leadingToggle,
      showChevron && (hovered || pressed) && styles.leadingToggleHovered,
    ],
    [showChevron],
  );
  const renderContent = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) =>
      showChevron ? (
        <DensityIcon
          icon={expanded ? ChevronDown : ChevronRight}
          size="sm"
          color={hovered || pressed ? "foreground" : "foregroundMuted"}
        />
      ) : (
        children
      ),
    [showChevron, expanded, children],
  );

  if (!hasSessions) return children;

  return (
    <PressHighlight
      highlightStyle={styles.leadingToggleHovered}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      onPress={handlePress}
      disabled={disabled}
      hitSlop={4}
      accessibilityRole={isWeb ? undefined : "button"}
      accessibilityState={expansionState}
      aria-expanded={expanded}
      accessibilityLabel={t("inboxSections.sessions")}
      style={buttonStyle}
      testID={`sidebar-sessions-toggle-${workspaceKey}-${section ?? "project"}`}
    >
      {renderContent}
    </PressHighlight>
  );
}

export function WorkspaceSessionRows({
  workspace,
  section,
  onPress,
}: {
  workspace: SidebarWorkspaceEntry;
  section?: SessionSection;
  onPress?: () => void;
}) {
  const { rows, expanded } = useWorkspaceSessionDisclosure(workspace.workspaceKey, section);
  if (!expanded || !rows.length) return null;
  return (
    <View style={styles.children}>
      {rows.map((session) => (
        <SessionRow key={session.id} session={session} workspace={workspace} onPress={onPress} />
      ))}
    </View>
  );
}
interface RowProps {
  session: SidebarSession;
  workspace: SidebarWorkspaceEntry;
  onPress?: () => void;
  inbox?: { icon: string | null; badge?: HostBadgeModel; shortcut?: number };
}
export function SessionRow({ session, workspace, onPress, inbox }: RowProps) {
  const { t } = useTranslation();
  const selected = useSelectedSession(workspace, session);
  const open = useCallback(() => {
    navigateToAgent({ serverId: session.serverId, agentId: session.id });
    onPress?.();
  }, [session.serverId, session.id, onPress]);

  const [hover, setHover] = useState(false);
  const enter = useCallback(() => setHover(true), []);
  const leave = useCallback(() => setHover(false), []);
  const selection = useMemo(() => ({ selected }), [selected]);
  const controls = useSessionControls(session, workspace.workspaceId, onPress);
  const { finish, defer, label, clock, supported, read, openWorkspace, restore } = controls;
  const touch = useRevealsWithoutHover();
  const canAct = supported && !session.blocked;
  const showActions = canAct && hover && !touch;
  const { serverId, id } = session;
  const row = (
    <View
      style={[styles.frame, hover && styles.hovered, selected && styles.selected]}
      onPointerEnter={enter}
      onPointerLeave={leave}
    >
      <ContextMenu>
        <ContextMenuTrigger
          accessibilityRole="button"
          accessibilityState={selection}
          onPress={open}
          testID={"sidebar-session-" + serverId + "-" + id}
          style={[
            styles.row,
            inbox && styles.inboxRow,
            !inbox && showActions && styles.withActions,
          ]}
        >
          <SessionContent
            session={session}
            workspace={workspace}
            inbox={inbox}
            hover={hover}
            selected={selected}
          />
        </ContextMenuTrigger>
        <ContextMenuContent align="start" width={230}>
          {supported ? (
            <>
              <ContextMenuItem disabled={session.blocked} onSelect={finish}>
                {label}
              </ContextMenuItem>
              <ContextMenuItem disabled={session.blocked} onSelect={defer}>
                {clock}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!session.unread && (session.running || session.blocked)}
                onSelect={read}
              >
                {t(session.unread ? "inboxSections.read" : "inboxSections.unread")}
              </ContextMenuItem>
            </>
          ) : (
            <ContextMenuItem disabled>{t("inboxSections.update")}</ContextMenuItem>
          )}
          <ContextMenuItem onSelect={openWorkspace}>{t("inboxSections.open")}</ContextMenuItem>
          <ArchiveItem serverId={serverId} agentId={id} />
        </ContextMenuContent>
      </ContextMenu>
      {showActions ? (
        <View style={styles.actions}>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={clock}
            style={styles.icon}
            onPress={defer}
          >
            <DensityIcon icon={Clock} size="sm" color="foregroundMuted" />
          </PressHighlight>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={label}
            style={styles.icon}
            onPress={finish}
          >
            <DensityIcon icon={restore ? Undo : Check} size="sm" color="foregroundMuted" />
          </PressHighlight>
        </View>
      ) : null}
      {!showActions && inbox ? <TimeSlot session={session} shortcut={inbox.shortcut} /> : null}
    </View>
  );
  if (!touch || !canAct || !inbox) return row;
  return (
    <SwipeActions finish={finish} defer={defer} restore={restore}>
      {row}
    </SwipeActions>
  );
}

function TimeSlot({ session, shortcut }: { session: SidebarSession; shortcut?: number }) {
  return (
    <View pointerEvents="none" style={styles.actions}>
      {shortcut ? <Text style={styles.muted}>{shortcut}</Text> : null}
      {!shortcut && session.inbox?.state !== "snoozed" ? (
        <TimeLabel time={inboxTime(session)} />
      ) : null}
    </View>
  );
}
function SwipeActions({
  finish,
  defer,
  restore,
  children,
}: {
  finish: () => void;
  defer: () => void;
  restore: boolean;
  children: ReactNode;
}) {
  const swipe = useRef<SwipeableMethods>(null);
  const left = useCallback(
    () => (
      <View style={styles.swipe}>
        <DensityIcon icon={restore ? Undo : Check} color="foreground" size="md" />
      </View>
    ),
    [restore],
  );
  const right = useCallback(
    () => (
      <View style={styles.swipe}>
        <DensityIcon icon={Clock} color="foreground" size="md" />
      </View>
    ),
    [],
  );
  const onOpen = useCallback(
    (direction: SwipeDirection) => {
      swipe.current?.close();
      if (direction === SwipeDirection.RIGHT) finish();
      else defer();
    },
    [finish, defer],
  );
  return (
    <Swipeable
      ref={swipe}
      renderLeftActions={left}
      renderRightActions={right}
      onSwipeableOpen={onOpen}
    >
      {children}
    </Swipeable>
  );
}
function useSessionControls(session: SidebarSession, workspaceId: string, onPress?: () => void) {
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const { serverId, id, unread } = session;
  const act = useInboxAction(serverId);
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.sessionInbox,
  );
  const done = session.inbox?.state === "done";
  const snooze = session.inbox?.state === "snoozed";
  const update = useCallback(
    (kind: "done" | "restore" | "read" | "unread") =>
      void act([id], { kind }).catch((e) =>
        toast?.error(e instanceof Error ? e.message : String(e)),
      ),
    [act, id, toast],
  );
  const finish = useCallback(
    () => update(done || snooze ? "restore" : "done"),
    [done, snooze, update],
  );
  const defer = useCallback(
    () => openWorkspaceSnooze(serverId, workspaceId, [id]),
    [serverId, workspaceId, id],
  );
  const read = useCallback(() => update(unread ? "read" : "unread"), [unread, update]);
  const openWorkspace = useCallback(() => {
    navigateToWorkspace({ serverId, workspaceId, surface: "sidebar" });
    onPress?.();
  }, [serverId, workspaceId, onPress]);
  let label = t("inboxSections.markDone");
  if (done) label = t("inboxSections.restore");
  if (snooze) label = t("workspaceSnooze.unsnooze");
  const clock = t(snooze ? "workspaceSnooze.edit" : "workspaceSnooze.action");
  return { finish, defer, label, clock, supported, read, openWorkspace, restore: done || snooze };
}
function sessionBucket(session: SidebarSession) {
  if (session.blocked) return "needs_input";
  if (session.running) return "running";
  if (!session.unread) return "done";
  return session.failed ? "failed" : "attention";
}
function SessionContent({
  session,
  workspace,
  inbox,
  hover,
  selected,
}: RowProps & { hover: boolean; selected: boolean }) {
  const { t } = useTranslation();
  const status = sessionBucket(session);
  const state = session.inbox;
  const snooze = state?.state === "snoozed" ? state.snooze : null;

  const condition = useCondition(snooze?.config);
  return (
    <>
      {inbox ? (
        <ProjectStatusIndicator
          iconDataUri={inbox.icon}
          displayName={workspace.projectName}
          projectViewKey={workspace.projectViewKey}
          statusBucket={status}
          statusEnteredAt={session.lastActivityAt}
          backdrop={getSidebarRowBackdrop({ selected, isHovered: hover })}
        />
      ) : (
        <View
          style={[
            styles.status,
            session.running && styles.working,
            session.blocked && styles.blocked,
          ]}
        />
      )}
      <View style={styles.copy}>
        <Text style={inbox ? styles.primary : styles.title} numberOfLines={1}>
          {session.title || t("inboxSections.untitled")}
        </Text>
        {inbox ? (
          <View style={styles.meta}>
            {inbox.badge ? <HostBadge badge={inbox.badge} /> : null}
            <Text style={[styles.muted, styles.shrink]} numberOfLines={1}>
              {state?.state === "active" && state.reminder
                ? t("inboxSections.reminded") + " · "
                : ""}
              {workspace.name}
            </Text>
          </View>
        ) : null}
        {inbox && snooze ? (
          <View style={styles.meta}>
            <DensityIcon icon={Clock} color="foregroundMuted" size="sm" />
            <Text style={[styles.muted, styles.shrink]} numberOfLines={1}>
              {condition}
            </Text>
          </View>
        ) : null}
      </View>
      {!inbox ? <ProjectSessionState session={session} workspace={workspace} /> : null}
    </>
  );
}
function useCondition(
  config?: import("@getpaseo/protocol/workspace-status-snooze").AnyWorkspaceSnooze["config"],
) {
  const { t } = useTranslation();
  if (config?.mode === "time")
    return new Date(config.wakeAt).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  if (config?.mode === "ai") return config.prompt;
  return t("workspaceSnooze.statusCondition");
}
function TimeLabel({ time }: { time: number }) {
  const text = useCompactTimeAgo(new Date(time));
  return <Text style={styles.muted}>{text}</Text>;
}
function ArchiveItem({ serverId, agentId }: { serverId: string; agentId: string }) {
  const { t } = useTranslation();
  const query = useQueryClient();
  const toast = useOptionalToast();
  const archive = useCallback(
    () => void archiveAgent(query, { serverId, agentId }).catch((e) => toast?.error(String(e))),
    [query, serverId, agentId, toast],
  );
  return <ContextMenuItem onSelect={archive}>{t("inboxSections.archive")}</ContextMenuItem>;
}
const styles = StyleSheet.create((theme) => ({
  children: { paddingLeft: theme.spacing[4] },
  leadingToggle: {
    width: densityIconBox("md"),
    height: LEADING_SLOT_HEIGHT,
    borderRadius: theme.borderRadius.sm,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  leadingToggleHovered: {
    backgroundColor: theme.colors.surface2,
  },
  frame: { flexDirection: "row", alignItems: "center", borderRadius: theme.borderRadius.md },
  hovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  withActions: { paddingRight: theme.spacing[2] + 52 },
  inboxRow: { paddingVertical: theme.spacing[2], paddingRight: theme.spacing[2] + 52 },
  copy: { flex: 1, minWidth: 0, gap: theme.spacing[0.5] },
  primary: { fontSize: theme.fontSize.base, color: theme.colors.foreground },
  meta: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  shrink: { flexShrink: 1 },
  actions: {
    position: "absolute",
    right: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    width: 52,
  },
  swipe: {
    width: 72,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  icon: { width: 26, height: 28, alignItems: "center", justifyContent: "center" },
  row: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 32,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  title: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  selected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  status: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.border },
  working: { backgroundColor: getStatusDotColor({ theme, bucket: "running" }) ?? undefined },
  blocked: { backgroundColor: getStatusDotColor({ theme, bucket: "needs_input" }) ?? undefined },
  unread: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
  },
}));

function useSelectedSession(workspace: SidebarWorkspaceEntry, session: SidebarSession) {
  const active = useActiveWorkspaceSelection();
  const focused = useWorkspaceLayoutStore(
    (state) => state.lastFocusedAgentByWorkspace[workspace.workspaceKey],
  );
  const selected =
    active?.serverId === workspace.serverId &&
    active.workspaceId === workspace.workspaceId &&
    focused === session.id;
  return selected;
}

function ProjectSessionState({ session, workspace }: RowProps) {
  const { id } = session;
  const done = session.inbox?.state === "done";
  const snooze = session.inbox?.state === "snoozed";
  return (
    <>
      {session.unread ? (
        <View
          style={styles.unread}
          testID={"sidebar-session-unread-" + workspace.workspaceKey + "-" + id}
        />
      ) : null}
      {snooze ? <DensityIcon icon={Clock} size="sm" color="foregroundMuted" /> : null}
      {done ? <DensityIcon icon={Check} size="sm" color="foregroundMuted" /> : null}
    </>
  );
}
