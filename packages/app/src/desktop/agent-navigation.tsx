import { router, type Href } from "expo-router";
// FORK(locator-compose): source links enter the global compose route.
import {
  buildComposeRoute,
  type DesktopNavigationTarget,
} from "@getpaseo/protocol/compose-deep-link";
import { generateMessageId } from "@/types/stream";
import { useEffect } from "react";
import {
  isPaseoInternalLinkTarget,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { getDesktopHost } from "@/desktop/host";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openInternalLink } from "@/navigation/open-internal-link";

type DesktopNavigationEventPayload =
  | DesktopNavigationTarget
  | { serverId?: unknown; agentId?: unknown };

function normalizeDesktopNavigationPayload(
  payload: DesktopNavigationEventPayload | null | undefined,
): PaseoInternalLinkTarget | null {
  if (!payload) {
    return null;
  }
  if (isPaseoInternalLinkTarget(payload)) {
    return payload;
  }
  const record = payload as { serverId?: unknown; agentId?: unknown };
  const serverId = typeof record.serverId === "string" ? record.serverId.trim() : "";
  const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
  if (!serverId || !agentId) {
    return null;
  }
  return { kind: "agent", serverId, agentId };
}

export function AgentNavigationListener() {
  const openNavigation = useStableEvent((payload: DesktopNavigationEventPayload | null) => {
    if (payload && "kind" in payload && payload.kind === "compose") {
      router.navigate(buildComposeRoute(payload, generateMessageId()) as Href);
      return;
    }
    const target = normalizeDesktopNavigationPayload(payload);
    if (!target) {
      return;
    }
    openInternalLink(target);
  });

  useEffect(() => {
    const host = getDesktopHost();
    const ready = host?.agentNavigation?.ready;
    if (typeof host?.events?.on !== "function" || typeof ready !== "function") {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      let dispose: (() => void) | null = null;
      try {
        dispose = await listenToDesktopEvent<DesktopNavigationEventPayload>(
          "open-agent",
          openNavigation,
        );
        if (disposed) {
          dispose();
          return;
        }
        unlisten = dispose;
        const pending = await ready();
        if (!disposed && pending) {
          openNavigation(pending);
        }
      } catch {
        dispose?.();
        if (unlisten === dispose) {
          unlisten = null;
        }
        if (!disposed) {
          retryTimer = setTimeout(() => void connect(), 1_000);
        }
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
      unlisten?.();
    };
  }, [openNavigation]);

  return null;
}
