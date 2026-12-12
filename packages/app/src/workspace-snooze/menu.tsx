import { useContext, useCallback, useMemo } from "react";
import { SidebarSessionsContext } from "@/components/sidebar/navigation/session-rows";
import { useInboxAction } from "./actions";
import { useTranslation } from "react-i18next";
import AlarmClock from "lucide-react-native/icons/alarm-clock";
import Moon from "lucide-react-native/icons/moon";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { useSessionStore } from "@/stores/session-store";

import { useToast } from "@/contexts/toast-context";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { openWorkspaceSnooze } from "./store";

const ThemedMoon = withUnistyles(Moon);
const ThemedAlarmClock = withUnistyles(AlarmClock);
const mutedIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const snoozeIcon = <ThemedMoon size={14} uniProps={mutedIconColor} />;
const unsnoozeIcon = <ThemedAlarmClock size={14} uniProps={mutedIconColor} />;

export function WorkspaceSnoozeMenuItems({
  surface,
  serverId,
  workspaceId,
  workspaceKey,
}: {
  surface: "context" | "dropdown";
  serverId?: string;
  workspaceId?: string;
  workspaceKey: string;
}) {
  const { t } = useTranslation();
  const source = useContext(SidebarSessionsContext).sessions;
  const sessions = useMemo(() => source.get(workspaceKey) ?? [], [source, workspaceKey]);
  const supported = useSessionStore(
    (state) => serverId && state.sessions[serverId]?.serverInfo?.features?.sessionInbox,
  );
  const act = useInboxAction(serverId ?? "");
  const toast = useToast();
  const ids = useMemo(() => sessions.map((s) => s.id), [sessions]);
  const asleep = useMemo(
    () => sessions.filter((s) => s.inbox?.state === "snoozed").map((s) => s.id),
    [sessions],
  );
  const open = useCallback(() => {
    if (serverId && workspaceId) openWorkspaceSnooze(serverId, workspaceId, ids);
  }, [serverId, workspaceId, ids]);
  const unsnooze = useCallback(
    () => void act(asleep, { kind: "restore" }).catch((e) => toast.error(String(e))),
    [act, asleep, toast],
  );
  const finish = useCallback(
    () => void act(ids, { kind: "done" }).catch((e) => toast.error(String(e))),
    [act, ids, toast],
  );
  if (!serverId || !workspaceId || !sessions.length || !supported) return null;
  const blocked = sessions.some((s) => s.blocked);
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  return (
    <>
      <Item disabled={blocked} onSelect={finish}>
        {t("inboxSections.bulkDone")}
      </Item>
      <Item
        disabled={blocked}
        leading={snoozeIcon}
        testID={`sidebar-workspace-snooze-${workspaceKey}`}
        onSelect={open}
      >
        {t("inboxSections.bulkSnooze")}
      </Item>
      {asleep.length ? (
        <Item
          leading={unsnoozeIcon}
          onSelect={unsnooze}
          testID={`sidebar-workspace-unsnooze-${workspaceKey}`}
        >
          {t("inboxSections.bulkWake")}
        </Item>
      ) : null}
    </>
  );
}
