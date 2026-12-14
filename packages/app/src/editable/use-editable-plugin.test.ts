import { describe, expect, it } from "vitest";
import * as serverContracts from "../../../../plugins/editable/shared/contracts";
import * as appContracts from "./plugin-contracts";
import type { EditableBranchesSnapshot, EditableDesktopStatus } from "./types";
import { mergeDesktopAndPluginBranches, shouldAutoLoadProdAfterShip } from "./use-editable-plugin";

describe("editable plugin contracts parity", () => {
  it("matches plugins/editable/shared/contracts.ts method names and schemas", () => {
    expect(appContracts.EDITABLE_PLUGIN_ID).toBe(serverContracts.EDITABLE_PLUGIN_ID);
    expect(appContracts.editableUpstreamRpc.name).toBe(serverContracts.editableUpstreamRpc.name);
    expect(appContracts.editableStatusRpc.name).toBe(serverContracts.editableStatusRpc.name);
    expect(appContracts.editableWipsListRpc.name).toBe(serverContracts.editableWipsListRpc.name);
    expect(appContracts.editableWipCreateRpc.name).toBe(serverContracts.editableWipCreateRpc.name);
    expect(appContracts.editableWipUpdateMetaRpc.name).toBe(
      serverContracts.editableWipUpdateMetaRpc.name,
    );
    expect(appContracts.editableWipDiscardRpc.name).toBe(
      serverContracts.editableWipDiscardRpc.name,
    );
    expect(appContracts.editableJobStartRpc.name).toBe(serverContracts.editableJobStartRpc.name);
    expect(appContracts.editableJobListRpc.name).toBe(serverContracts.editableJobListRpc.name);
    expect(appContracts.editableJobWatchSub.name).toBe(serverContracts.editableJobWatchSub.name);

    const sampleStart = {
      kind: "ship" as const,
      slug: "pill-polish",
      workspaceId: "ws_123",
      expectSha: "a".repeat(40),
      expectUiDigest: "b".repeat(64),
      upload: true,
      push: true,
    };
    expect(serverContracts.editableJobStartRpc.input.parse(sampleStart)).toEqual(
      appContracts.editableJobStartRpc.input.parse(sampleStart),
    );
  });
});

describe("mergeDesktopAndPluginBranches", () => {
  const uiDigest = "a".repeat(64);
  const wipDigest = "b".repeat(64);
  const daemonDigest = "d".repeat(64);

  const desktopStatus: EditableDesktopStatus = {
    runtimeVersion: "desktop-1",
    activeDigest: uiDigest,
    releaseDigest: uiDigest,
    availableDigest: null,
    lastKnownGoodDigest: uiDigest,
    quarantinedDigests: [],
    previewUrl: null,
    activeGeneration: 4,
    safeRenderer: false,
  };

  const desktopBranches: EditableBranchesSnapshot = {
    loadedChannel: "wip-pill-polish",
    loadedDigest: uiDigest,
    loadedDaemonDigest: null,
    daemonRunning: true,
    daemonListen: "127.0.0.1:6767",
    mainDaemonGeneration: null,
    safeRenderer: false,
    main: {
      slug: "main",
      channel: "prod",
      branch: "paseo-customizations",
      isMain: true,
      title: null,
      icon: null,
      status: "ready",
      summary: "Main v4",
      diffStat: null,
      releaseDigest: uiDigest,
      daemonReleaseDigest: null,
      services: ["ui"],
      generation: 4,
      sourceSha: "1".repeat(40),
      hasChanges: false,
      behindMain: false,
      canFastForward: false,
      requiresDaemon: false,
      hasUpdate: false,
      hasUiUpdate: false,
      hasDaemonUpdate: false,
      requiresDaemonRestartOnLoad: false,
      loaded: false,
      remoteOnly: false,
      agentId: null,
      error: null,
      updatedAt: "2026-12-06T10:00:00.000Z",
    },
    branches: [
      {
        slug: "remote-mac",
        channel: "wip-remote-mac",
        branch: "ed/wip/remote-mac",
        isMain: false,
        title: "Remote Mac",
        icon: null,
        status: "ready",
        summary: "From another Mac",
        diffStat: null,
        releaseDigest: "c".repeat(64),
        daemonReleaseDigest: null,
        services: ["ui"],
        generation: 1,
        sourceSha: "9".repeat(40),
        hasChanges: true,
        behindMain: false,
        canFastForward: false,
        requiresDaemon: false,
        hasUpdate: false,
        hasUiUpdate: false,
        hasDaemonUpdate: false,
        requiresDaemonRestartOnLoad: false,
        loaded: false,
        remoteOnly: true,
        agentId: null,
        error: null,
        updatedAt: "2026-12-06T09:00:00.000Z",
      },
    ],
  };

  it("merges Meta-Daemon WIPs with Desktop loaded/daemon state and live streaming jobs", () => {
    const merged = mergeDesktopAndPluginBranches({
      desktopBranches,
      desktopStatus,
      pluginBaseBranch: "paseo-customizations",
      pluginWips: [
        {
          workspaceId: "ws_pill",
          slug: "pill-polish",
          branch: "ed/wip/pill-polish",
          channel: "wip-pill-polish",
          worktreePath: "/tmp/wt/pill-polish",
          title: "Pill Polish",
          icon: "✨",
          status: "ready",
          summary: "Polish status pill",
          diffStat: { additions: 10, deletions: 2 },
          releaseDigest: wipDigest,
          daemonReleaseDigest: daemonDigest,
          services: ["ui", "daemon"],
          generation: 2,
          sourceSha: "2".repeat(40),
          headSha: "2".repeat(40),
          dirty: false,
          hasChanges: true,
          aheadOfMain: 1,
          behindMain: 0,
          canFastForward: true,
          requiresDaemon: true,
          requiresNative: false,
          agentId: "agent-pill",
          error: null,
          updatedAt: "2026-12-06T10:15:00.000Z",
          shipState: null,
          activeJob: null,
        },
      ],
      activeJobsBySlug: {
        "pill-polish": {
          jobId: "job-1",
          kind: "ship",
          slug: "pill-polish",
          status: "running",
          step: "verify",
          message: "Verifying WIP commit…",
          pct: 35,
          startedAt: "2026-12-06T10:16:00.000Z",
          finishedAt: null,
          error: null,
        },
      },
    });

    expect(merged).not.toBeNull();
    expect(merged?.branches.map((b) => b.slug)).toEqual(["pill-polish", "remote-mac"]);
    const pill = merged?.branches[0];
    expect(pill).toMatchObject({
      slug: "pill-polish",
      workspaceId: "ws_pill",
      status: "shipping",
      loaded: true,
      hasUiUpdate: true,
      hasDaemonUpdate: true,
      hasUpdate: true,
      requiresDaemonRestartOnLoad: true,
      remoteOnly: false,
      activeJob: { jobId: "job-1", step: "verify", pct: 35 },
    });
    expect(merged?.branches[1]?.remoteOnly).toBe(true);
  });

  it("evaluates shouldAutoLoadProdAfterShip safely across fast-forward and daemon constraints", () => {
    expect(
      shouldAutoLoadProdAfterShip({
        slug: "pill-polish",
        loadedChannel: "prod",
        fastForwarded: true,
        publishedUiDigest: wipDigest,
        publishedDaemonDigest: null,
        branches: desktopBranches,
      }),
    ).toBe(true);

    // Slow merge must never auto-reload
    expect(
      shouldAutoLoadProdAfterShip({
        slug: "pill-polish",
        loadedChannel: "prod",
        fastForwarded: false,
        publishedUiDigest: wipDigest,
        publishedDaemonDigest: null,
        branches: desktopBranches,
      }),
    ).toBe(false);

    // Daemon digest mismatch on running daemon prevents surprise restart
    expect(
      shouldAutoLoadProdAfterShip({
        slug: "pill-polish",
        loadedChannel: "wip-pill-polish",
        fastForwarded: true,
        publishedUiDigest: wipDigest,
        publishedDaemonDigest: daemonDigest,
        branches: desktopBranches,
      }),
    ).toBe(false);
  });
});
