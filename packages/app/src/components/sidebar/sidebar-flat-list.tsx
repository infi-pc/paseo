import { useCallback, useMemo, useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import type { HostBadgeModel } from "@/hosts/appearance";
import { SidebarDisplayPreferencesMenu } from "./display-preferences/menu";
import { SidebarSessionsContext, SessionRow } from "./navigation/session-rows";
import { SidebarListScroll } from "./sidebar-list-scroll";
import { useShowShortcutBadges } from "@/hooks/use-show-shortcut-badges";
import { PressHighlight } from "@/components/ui/press-highlight";

interface FlatWorkspaceListProps {
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  listHeaderComponent?: ReactNode;
}
export function SidebarFlatWorkspaceList({
  projectIconByProjectViewKey,
  shortcutIndexByWorkspaceKey,
  onWorkspacePress,
  hostBadgeByServerId,
  listHeaderComponent,
}: FlatWorkspaceListProps) {
  const { t } = useTranslation();
  const show = useShowShortcutBadges();
  const { sections } = useContext(SidebarSessionsContext);
  const compact = useIsCompactFormFactor();

  return (
    <View style={styles.container}>
      <SidebarListScroll leading={listHeaderComponent} testID="sidebar-flat-list-scroll">
        <View testID="sidebar-flat-workspaces">
          {sections.map(({ id, items, collapsed }) =>
            id === "inbox" || items.length ? (
              <View key={id}>
                <View style={styles.sectionHeader} testID={"sidebar-section-" + id}>
                  {id === "inbox" ? (
                    <Text accessibilityRole="header" style={styles.sectionTitle}>
                      {t("inboxSections.inbox")} · {items.length}
                    </Text>
                  ) : (
                    <SectionToggle id={id} collapsed={collapsed} count={items.length} />
                  )}
                  {id === "inbox" && !compact ? <SidebarDisplayPreferencesMenu /> : null}
                </View>
                {id === "inbox" && !items.length ? (
                  <Text testID="sidebar-empty-inbox" style={styles.emptyNavigation}>
                    {t("inboxSections.empty")}
                  </Text>
                ) : null}
                {!collapsed &&
                  items.map(({ session, workspace }) => {
                    const key = session.serverId + ":" + session.id;
                    const presentation = rowPresentation(
                      projectIconByProjectViewKey.get(workspace.projectViewKey) ?? null,
                      hostBadgeByServerId.get(session.serverId),
                      show ? shortcutIndexByWorkspaceKey.get(key) : undefined,
                    );
                    return (
                      <SessionRow
                        key={key}
                        session={session}
                        workspace={workspace}
                        onPress={onWorkspacePress}
                        inbox={presentation}
                      />
                    );
                  })}
              </View>
            ) : null,
          )}
        </View>
      </SidebarListScroll>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: theme.spacing[2],
  },
  sectionTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  emptyNavigation: {
    flex: 1,
    padding: theme.spacing[4],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  container: {
    flex: 1,
  },
  workspaceRowContainer: {
    position: "relative",
  },
}));

function SectionToggle({
  id,
  collapsed,
  count,
}: {
  id: "snoozed" | "done";
  collapsed: boolean;
  count: number;
}) {
  const { t } = useTranslation();
  const toggle = useSidebarCollapsedSectionsStore((s) => s.toggleProjectCollapsed);
  const press = useCallback(() => toggle("inbox:" + id), [toggle, id]);
  const state = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  return (
    <PressHighlight accessibilityRole="button" accessibilityState={state} onPress={press}>
      <Text style={styles.sectionTitle}>
        {collapsed ? "▸" : "▾"} {t(`inboxSections.${id}`)} · {count}
      </Text>
    </PressHighlight>
  );
}

function rowPresentation(icon: string | null, badge?: HostBadgeModel, shortcut?: number) {
  return { icon, badge, shortcut };
}
