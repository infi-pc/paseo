import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { SessionInboxAction } from "@getpaseo/protocol/workspace-status-snooze";
import { useOptionalToast } from "@/contexts/toast-context";
import { Button } from "@/components/ui/button";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

export function useInboxAction(serverId: string) {
  const toast = useOptionalToast();
  const { t } = useTranslation();
  return useCallback(
    async (ids: string[], action: SessionInboxAction, undo = true) => {
      const state = useSessionStore.getState().sessions[serverId];
      if (!state?.serverInfo?.features?.sessionInbox) throw new Error(t("inboxSections.update"));
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      const previous = ids.map((id) => ({ id, agent: state.agents.get(id) }));
      let changed = 0;
      try {
        for (const entry of previous) {
          await client.updateSessionInbox(entry.id, action);
          changed++;
        }
      } catch (error) {
        if (!changed) throw error;
        throw new Error(
          t("inboxSections.partial", {
            count: changed,
            total: ids.length,
            reason: error instanceof Error ? error.message : String(error),
          }),
          { cause: error },
        );
      }
      if (!toast || !undo || (action.kind !== "done" && action.kind !== "snooze")) return;
      const revert = async () => {
        for (const { id, agent } of previous) {
          const prior = agent?.inbox;
          let inverse: SessionInboxAction = { kind: "restore" };
          if (prior?.state === "snoozed") inverse = { kind: "snooze", config: prior.snooze.config };
          if (prior?.state === "done") inverse = { kind: "done" };
          await client.updateSessionInbox(id, inverse);
          if (action.kind === "done" && agent?.requiresAttention)
            await client.updateSessionInbox(id, { kind: "unread" });
        }
      };
      const dismiss = toast.show(
        undoButton(
          action.kind === "done" ? t("inboxSections.marked") : t("workspaceSnooze.snoozed"),
          t("inboxSections.undo"),
          () => {
            dismiss();
            void revert().catch((e) => toast.error(String(e)));
          },
        ),
        { layout: "action", durationMs: 5000, nativeAndroid: false },
      );
    },
    [serverId, t, toast],
  );
}

function undoButton(message: string, label: string, onPress: () => void) {
  return (
    <Button size="sm" variant="ghost" onPress={onPress}>
      {message} · {label}
    </Button>
  );
}
