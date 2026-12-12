import { describe, expect, it } from "vitest";
import { InternalNavigationInbox, parseInternalLinkFromArgv } from "./agent-navigation.js";
import { parseDesktopDeepLinkFromArgv, buildDesktopNavigationRoute } from "./agent-navigation.js";

describe("desktop internal navigation", () => {
  it("finds navigable paseo:// links among Electron launch arguments", () => {
    expect(
      parseInternalLinkFromArgv([
        "/Applications/Paseo.app/Contents/MacOS/Paseo",
        "--no-sandbox",
        "paseo://h/server-1/agent/agent-2",
      ]),
    ).toEqual({ kind: "agent", serverId: "server-1", agentId: "agent-2" });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://h/server-1/workspace/ws-3"])).toEqual({
      kind: "workspace",
      serverId: "server-1",
      workspaceId: "ws-3",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://settings/general"])).toEqual({
      kind: "route",
      route: "/settings/general",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://pair#offer=secret"])).toBeNull();
  });

  it("routes Paseo Dev links only with the dev scheme", () => {
    const prod = "paseo://h/server-1/agent/agent-2";
    const dev = "paseo-dev://h/server-1/agent/agent-2";
    expect(parseDesktopDeepLinkFromArgv([dev], "paseo-dev")).toEqual({
      kind: "agent",
      serverId: "server-1",
      agentId: "agent-2",
    });
    expect(parseDesktopDeepLinkFromArgv([dev])).toBeNull();
    expect(parseDesktopDeepLinkFromArgv([prod], "paseo-dev")).toBeNull();
  });

  it("holds navigation until the existing renderer is ready", () => {
    const inbox = new InternalNavigationInbox();
    const target = { kind: "agent" as const, serverId: "server-1", agentId: "agent-2" };

    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.deliverOrQueue(7, target)).toEqual(target);
  });

  it("returns only the newest navigation queued during startup", () => {
    const inbox = new InternalNavigationInbox();

    inbox.deliverOrQueue(7, { kind: "agent", serverId: "server-1", agentId: "agent-1" });
    inbox.deliverOrQueue(7, { kind: "route", route: "/sessions" });

    expect(inbox.windowReady(7)).toEqual({ kind: "route", route: "/sessions" });
    expect(inbox.windowReady(7)).toBeNull();
  });
});

describe("compose navigation", () => {
  it("accepts compose links from launch arguments and queues them until ready", () => {
    const target = parseDesktopDeepLinkFromArgv([
      "Paseo",
      "paseo://compose?cwd=/repo&file=Button.tsx&line=42",
    ]);
    expect(target).toEqual({
      kind: "compose",
      serverId: null,
      cwd: "/repo",
      file: "Button.tsx",
      line: 42,
      column: null,
    });
    if (!target) throw new Error("Expected compose target");
    const inbox = new InternalNavigationInbox<typeof target>();
    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.windowReady(7)).toBeNull();
    expect(inbox.deliverOrQueue(7, target)).toEqual(target);
    const first = new URL(buildDesktopNavigationRoute(target), "https://app");
    const second = new URL(buildDesktopNavigationRoute(target), "https://app");
    expect(first.pathname).toBe("/compose");
    expect(first.searchParams.get("cwd")).toBe("/repo");
    expect(first.searchParams.get("requestId")).not.toBe(second.searchParams.get("requestId"));
  });
});
