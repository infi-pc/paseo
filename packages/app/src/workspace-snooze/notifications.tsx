import { useCallback, useEffect } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";
import { sendOsNotification } from "@/utils/os-notifications";
import { useToast } from "@/contexts/toast-context";
import { Button } from "@/components/ui/button";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export function useWorkspaceSnoozeNotifications(serverId: string, client: DaemonClient) {
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.sessionInbox === true,
  );
  const toast = useToast();
  useEffect(() => {
    if (!supported) return;
    const feed = client.observeEvents(["workspace.snooze.woke"], { notifications: true });
    const unsubscribe = feed.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "workspace.snooze.woke" || !message.payload.shouldNotify) return;
        const { title, body, agentId } = message.payload;
        if (!agentId) return;
        void sendOsNotification({ title, body, data: { serverId, agentId } })
          .then((sent) => {
            if (!sent)
              toast.show(<WakeToast serverId={serverId} agentId={agentId} title={title} />);
            return;
          })
          .catch(() => toast.show(title));
      },
    });
    return () => {
      unsubscribe();
      void feed.release().catch(() => {});
    };
  }, [client, serverId, supported, toast]);
}

function WakeToast({
  serverId,
  agentId,
  title,
}: {
  serverId: string;
  agentId: string;
  title: string;
}) {
  const open = useCallback(() => navigateToAgent({ serverId, agentId }), [serverId, agentId]);
  return (
    <Button variant="ghost" onPress={open}>
      {title}
    </Button>
  );
}
