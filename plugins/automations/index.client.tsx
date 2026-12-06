import { useCallback } from "react";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AutomationsScreen } from "./client/AutomationsScreen.js";
import { AutomationsSettings } from "./client/AutomationsSettings.js";

function AutomationsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const open = useCallback(() => openScreen({ screenId: "main" }), [openScreen]);
  return (
    <SidebarRow
      icon="Workflow"
      label="Automations"
      active={currentScreen?.screenId === "main"}
      onPress={open}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "main",
    title: "Automations",
    Component: AutomationsScreen,
  });

  client.addSidebarHeaderItem({
    id: "main",
    title: "Automations",
    Component: AutomationsSidebarItem,
  });

  client.addSettingsScreen({
    id: "preferences",
    title: "Automations",
    icon: "Workflow",
    Component: AutomationsSettings,
  });

  client.addCommandCenterItem({
    id: "open-automations",
    title: "Open Automations",
    icon: "Workflow",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "main" });
    },
  });

  return () => {};
}
