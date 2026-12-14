import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { callPluginRpc, subscribePluginRpc } from "@getpaseo/plugin/client/host";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPluginSubscribe } from "@/plugins/subscriptions";
import {
  getHostRuntimeStore,
  isHostRuntimeConnected,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import {
  EDITABLE_PLUGIN_ID,
  editableUpstreamRpc,
  type UpstreamSnapshot,
  editableJobStartRpc,
  editableJobWatchSub,
  editableWipCreateRpc,
  editableWipDiscardRpc,
  editableWipUpdateMetaRpc,
  editableWipsListRpc,
  type EditableJobEvent,
  type EditableJobKind,
  type EditableJobSummary,
  type EditableWipEntry,
} from "./plugin-contracts";
import type {
  EditableBranchEntry,
  EditableBranchesSnapshot,
  EditableDesktopBridge,
  EditableDesktopStatus,
  EditableShipRequest,
  EditableWorkshopDaemonStatus,
} from "./types";

type PluginCapableClient = Pick<DaemonClient, "invokePluginRpc" | "observePluginRpc">;

export interface EditablePluginCreateWipResult {
  ok: boolean;
  slug?: string;
  branch?: string;
  worktreePath?: string;
  workspaceId?: string | null;
  error?: string;
}

export interface EditablePluginStartJobInput {
  kind: EditableJobKind;
  slug?: string;
  workspaceId?: string;
  summary?: string;
  expectSha?: string;
  expectUiDigest?: string;
  expectDaemonDigest?: string;
  upload?: boolean;
  push?: boolean;
}

export interface EditablePluginController {
  wips: EditableWipEntry[];
  baseBranch: string | null;
  repoDir: string | null;
  pluginReady: boolean;
  metaOffline: boolean;
  pluginError: string | null;
  activeJobsBySlug: Record<string, EditableJobSummary>;
  refreshWips: (overrideServerId?: string) => Promise<void>;
  createWip: (
    input: { slug: string; summary?: string; title?: string; icon?: string; agentId?: string },
    overrideServerId?: string,
  ) => Promise<EditablePluginCreateWipResult>;
  updateWipMeta: (
    slug: string,
    patch: {
      title?: string | null;
      icon?: string | null;
      agentId?: string | null;
      summary?: string;
    },
    workspaceId?: string | null,
    overrideServerId?: string,
  ) => Promise<void>;
  discardWip: (
    slug: string,
    options?: { workspaceId?: string | null; archiveAgent?: boolean },
    overrideServerId?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  startJob: (
    input: EditablePluginStartJobInput,
    overrideServerId?: string,
  ) => Promise<EditableJobEvent>;
  upstream: (action: "status" | "refresh" | "start") => Promise<UpstreamSnapshot>;
  triggerGitSync: (overrideServerId?: string) => void;
}

function getConnectedMetaClient(serverId: string | null): PluginCapableClient | null {
  if (!serverId) return null;
  const runtime = getHostRuntimeStore();
  if (!isHostRuntimeConnected(runtime.getSnapshot(serverId))) return null;
  const client = runtime.getClient(serverId);
  if (!client || typeof client.invokePluginRpc !== "function") return null;
  return client as PluginCapableClient;
}

function makeInvoker(client: PluginCapableClient) {
  return (method: string, input: unknown) =>
    client.invokePluginRpc(EDITABLE_PLUGIN_ID, method, input);
}

function isDigestQuarantined(digest: string | null, status: EditableDesktopStatus | null): boolean {
  if (!digest || !status) return false;
  return status.quarantinedDigests.includes(digest);
}

function readLoadedRuntimeContext(
  desktopBranches: EditableBranchesSnapshot | null,
  desktopStatus: EditableDesktopStatus | null,
) {
  return {
    safe: Boolean(desktopBranches?.safeRenderer ?? desktopStatus?.safeRenderer),
    loadedChannel: desktopBranches?.loadedChannel ?? desktopStatus?.activeChannel ?? "prod",
    loadedDigest: desktopBranches?.loadedDigest ?? desktopStatus?.releaseDigest ?? null,
    loadedDaemonDigest:
      desktopBranches?.loadedDaemonDigest ?? desktopStatus?.activeDaemonDigest ?? null,
    prodDaemonDigest: desktopBranches?.main.daemonReleaseDigest ?? null,
    daemonRunning: Boolean(desktopBranches?.daemonRunning),
  };
}

function resolveWipLoadedUpdates(input: {
  wip: EditableWipEntry;
  desktopBranches: EditableBranchesSnapshot | null;
  desktopStatus: EditableDesktopStatus | null;
}) {
  const { wip, desktopBranches, desktopStatus } = input;
  const ctx = readLoadedRuntimeContext(desktopBranches, desktopStatus);
  const loaded = !ctx.safe && ctx.loadedChannel === wip.channel;
  const targetDaemon = wip.daemonReleaseDigest ?? ctx.prodDaemonDigest;
  const hasUiUpdate = Boolean(
    loaded &&
    wip.hasChanges &&
    wip.releaseDigest &&
    wip.releaseDigest !== ctx.loadedDigest &&
    !isDigestQuarantined(wip.releaseDigest, desktopStatus),
  );
  const hasDaemonUpdate = Boolean(
    loaded && wip.hasChanges && targetDaemon && targetDaemon !== ctx.loadedDaemonDigest,
  );
  const requiresDaemonRestartOnLoad = Boolean(
    ctx.daemonRunning && targetDaemon !== ctx.loadedDaemonDigest,
  );
  return {
    loaded,
    hasUiUpdate,
    hasDaemonUpdate,
    hasUpdate: hasUiUpdate || hasDaemonUpdate,
    requiresDaemonRestartOnLoad,
  };
}

function toMergedBranchEntry(input: {
  wip: EditableWipEntry;
  liveJob: EditableJobSummary | undefined;
  desktopBranches: EditableBranchesSnapshot | null;
  desktopStatus: EditableDesktopStatus | null;
}): EditableBranchEntry {
  const { wip, liveJob, desktopBranches, desktopStatus } = input;
  const activeJob = liveJob?.status === "running" ? liveJob : wip.activeJob;
  const status =
    activeJob?.status === "running" && activeJob.kind === "ship" ? "shipping" : wip.status;
  const flags = resolveWipLoadedUpdates({ wip, desktopBranches, desktopStatus });

  return {
    slug: wip.slug,
    channel: wip.channel,
    branch: wip.branch,
    isMain: false,
    title: wip.title,
    icon: wip.icon,
    status,
    summary: wip.summary,
    diffStat: wip.diffStat,
    releaseDigest: wip.releaseDigest,
    daemonReleaseDigest: wip.daemonReleaseDigest,
    services: wip.services,
    generation: wip.generation,
    sourceSha: wip.sourceSha ?? wip.headSha,
    hasChanges: wip.hasChanges,
    behindMain: wip.behindMain > 0,
    canFastForward: wip.canFastForward,
    requiresDaemon: wip.requiresDaemon,
    hasUpdate: flags.hasUpdate,
    hasUiUpdate: flags.hasUiUpdate,
    hasDaemonUpdate: flags.hasDaemonUpdate,
    requiresDaemonRestartOnLoad: flags.requiresDaemonRestartOnLoad,
    loaded: flags.loaded,
    remoteOnly: false,
    agentId: wip.agentId,
    error: wip.error,
    updatedAt: wip.updatedAt,
    workspaceId: wip.workspaceId,
    worktreePath: wip.worktreePath,
    headSha: wip.headSha,
    dirty: wip.dirty,
    shipState: wip.shipState,
    activeJob,
  };
}

function buildFallbackMainEntry(
  desktopStatus: EditableDesktopStatus | null,
  pluginBaseBranch: string | null,
): EditableBranchEntry {
  const activeGen =
    desktopStatus && desktopStatus.activeGeneration > 0 ? desktopStatus.activeGeneration : null;
  const loaded =
    !desktopStatus?.safeRenderer && (desktopStatus?.activeChannel ?? "prod") === "prod";
  return {
    slug: "main",
    channel: "prod",
    branch: pluginBaseBranch ?? "paseo-customizations",
    isMain: true,
    title: null,
    icon: null,
    status: "ready",
    summary: desktopStatus?.releaseSummary ?? null,
    diffStat: null,
    releaseDigest: desktopStatus?.releaseDigest ?? null,
    daemonReleaseDigest: desktopStatus?.activeDaemonDigest ?? null,
    services: [],
    generation: activeGen,
    sourceSha: null,
    hasChanges: false,
    behindMain: false,
    canFastForward: false,
    requiresDaemon: false,
    hasUpdate: false,
    hasUiUpdate: false,
    hasDaemonUpdate: false,
    requiresDaemonRestartOnLoad: false,
    loaded,
    remoteOnly: false,
    agentId: null,
    error: null,
    updatedAt: null,
  };
}

export function mergeDesktopAndPluginBranches(input: {
  desktopBranches: EditableBranchesSnapshot | null;
  desktopStatus: EditableDesktopStatus | null;
  pluginWips: ReadonlyArray<EditableWipEntry>;
  pluginBaseBranch: string | null;
  activeJobsBySlug: Record<string, EditableJobSummary>;
}): EditableBranchesSnapshot | null {
  const { desktopBranches, desktopStatus, pluginWips, pluginBaseBranch, activeJobsBySlug } = input;
  if (!desktopBranches && pluginWips.length === 0) return null;

  const bySlug = new Map<string, EditableBranchEntry>();
  for (const remote of desktopBranches?.branches ?? []) {
    bySlug.set(remote.slug, remote);
  }
  for (const wip of pluginWips) {
    bySlug.set(
      wip.slug,
      toMergedBranchEntry({
        wip,
        liveJob: activeJobsBySlug[wip.slug],
        desktopBranches,
        desktopStatus,
      }),
    );
  }

  const branches = Array.from(bySlug.values()).sort((a, b) => {
    if (a.loaded !== b.loaded) return a.loaded ? -1 : 1;
    return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.slug.localeCompare(b.slug);
  });

  const main: EditableBranchEntry = desktopBranches?.main
    ? { ...desktopBranches.main, branch: pluginBaseBranch ?? desktopBranches.main.branch }
    : buildFallbackMainEntry(desktopStatus, pluginBaseBranch);
  const loadedCtx = readLoadedRuntimeContext(desktopBranches, desktopStatus);

  return {
    loadedChannel: loadedCtx.loadedChannel,
    loadedDigest: loadedCtx.loadedDigest,
    loadedDaemonDigest: loadedCtx.loadedDaemonDigest,
    daemonRunning: loadedCtx.daemonRunning,
    daemonListen: desktopBranches?.daemonListen ?? null,
    mainDaemonGeneration: desktopBranches?.mainDaemonGeneration ?? null,
    safeRenderer: loadedCtx.safe,
    main,
    branches,
  };
}

function buildShipJobInput(req: EditableShipRequest): EditablePluginStartJobInput {
  const input: EditablePluginStartJobInput = {
    kind: "ship",
    slug: req.slug,
    upload: true,
  };
  if (req.workspaceId) input.workspaceId = req.workspaceId;
  if (req.expectSha) input.expectSha = req.expectSha;
  if (!req.isRetry && req.expectUiDigest) input.expectUiDigest = req.expectUiDigest;
  if (!req.isRetry && req.expectDaemonDigest) input.expectDaemonDigest = req.expectDaemonDigest;
  if (req.push) input.push = true;
  return input;
}

export async function runBoundShipJob(input: {
  req: EditableShipRequest;
  editablePlugin: Pick<EditablePluginController, "startJob">;
  bridge: EditableDesktopBridge | undefined;
  branches: EditableBranchesSnapshot | null;
  loadedChannel: string;
}): Promise<{ ok: boolean; autoLoaded: boolean; error?: string }> {
  const { req, editablePlugin, bridge, branches, loadedChannel } = input;
  const terminal = await editablePlugin.startJob(buildShipJobInput(req));
  if (terminal.event === "error") {
    return { ok: false, autoLoaded: false, error: terminal.error ?? undefined };
  }
  await bridge?.syncNow?.().catch(() => undefined);
  const electron = terminal.result?.electronPublish as
    | { releaseDigest?: string }
    | null
    | undefined;
  const daemon = terminal.result?.daemonPublish as { releaseDigest?: string } | null | undefined;
  const autoLoad = shouldAutoLoadProdAfterShip({
    slug: req.slug,
    loadedChannel,
    fastForwarded: terminal.result?.fastForwarded === true,
    publishedUiDigest: typeof electron?.releaseDigest === "string" ? electron.releaseDigest : null,
    publishedDaemonDigest: typeof daemon?.releaseDigest === "string" ? daemon.releaseDigest : null,
    branches,
  });
  if (autoLoad && bridge?.loadBranch) {
    await bridge.loadBranch("prod");
    return { ok: true, autoLoaded: true };
  }
  return { ok: true, autoLoaded: false };
}

export function shouldAutoLoadProdAfterShip(input: {
  slug: string;
  loadedChannel: string;
  fastForwarded: boolean;
  publishedUiDigest: string | null;
  publishedDaemonDigest: string | null;
  branches: EditableBranchesSnapshot | null;
}): boolean {
  if (!input.fastForwarded) return false;
  const onWip = input.loadedChannel === `wip-${input.slug}`;
  if (input.loadedChannel !== "prod" && !onWip) return false;
  if (
    input.publishedDaemonDigest &&
    input.branches?.daemonRunning &&
    input.branches.loadedDaemonDigest !== input.publishedDaemonDigest
  ) {
    return false;
  }
  return Boolean(input.publishedUiDigest || (input.publishedDaemonDigest && onWip));
}

function buildLiveJobSummary(
  prev: EditableJobSummary | undefined,
  event: EditableJobEvent,
): EditableJobSummary {
  return {
    jobId: event.jobId,
    kind: event.kind,
    slug: event.slug,
    status: event.event === "progress" ? "running" : event.event,
    step: event.step,
    message: event.message,
    pct: event.pct,
    startedAt: prev?.startedAt ?? event.timestamp,
    finishedAt: event.event === "progress" ? null : event.timestamp,
    error: event.error ?? null,
  };
}

export function useEditablePlugin(options: {
  workshopServerId: string | null;
  workshopDaemon: EditableWorkshopDaemonStatus | null;
  managedWorkshop: boolean;
}): EditablePluginController {
  const { workshopServerId, workshopDaemon, managedWorkshop } = options;
  const isConnected = useHostRuntimeIsConnected(workshopServerId ?? "");
  const [wips, setWips] = useState<EditableWipEntry[]>([]);
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [repoDir, setRepoDir] = useState<string | null>(null);
  const [pluginReady, setPluginReady] = useState(false);
  const [pluginError, setPluginError] = useState<string | null>(null);
  const [activeJobsBySlug, setActiveJobsBySlug] = useState<Record<string, EditableJobSummary>>({});

  const mountedRef = useRef(true);
  const lifetimeRef = useRef<AbortController>(new AbortController());
  const watchedJobIdsRef = useRef<Set<string>>(new Set());

  const metaOffline =
    managedWorkshop && (!workshopServerId || workshopDaemon?.status !== "running" || !isConnected);

  useEffect(() => {
    mountedRef.current = true;
    const lifetime = new AbortController();
    const watchedJobIds = watchedJobIdsRef.current;
    lifetimeRef.current = lifetime;
    watchedJobIds.clear();
    return () => {
      mountedRef.current = false;
      lifetime.abort();
      watchedJobIds.clear();
    };
  }, [workshopServerId]);

  const watchJobInternal = useCallback(
    (
      client: PluginCapableClient,
      jobId: string,
      slug: string | null,
      onTerminal?: () => void,
    ): Promise<EditableJobEvent> => {
      return new Promise<EditableJobEvent>((resolve, reject) => {
        if (typeof client.observePluginRpc !== "function") {
          reject(new Error("Workshop client does not support plugin subscriptions"));
          return;
        }
        watchedJobIdsRef.current.add(jobId);
        let settled = false;
        const subscribe = createPluginSubscribe({
          client,
          pluginId: EDITABLE_PLUGIN_ID,
          lifetime: lifetimeRef.current.signal,
        });
        let unsubscribe: (() => void) | null = null;
        const finish = (
          outcome: { ok: true; event: EditableJobEvent } | { ok: false; err: Error },
        ) => {
          if (settled) return;
          settled = true;
          watchedJobIdsRef.current.delete(jobId);
          unsubscribe?.();
          if (mountedRef.current && slug) {
            setActiveJobsBySlug((prev) => {
              if (prev[slug]?.jobId !== jobId) return prev;
              const next = { ...prev };
              delete next[slug];
              return next;
            });
          }
          onTerminal?.();
          if (outcome.ok) resolve(outcome.event);
          else reject(outcome.err);
        };

        const handle = subscribePluginRpc(
          editableJobWatchSub,
          subscribe,
          { jobId },
          (event) => {
            if (mountedRef.current && event.slug) {
              setActiveJobsBySlug((prev) => ({
                ...prev,
                [event.slug!]: buildLiveJobSummary(prev[event.slug!], event),
              }));
            }
            if (event.event === "done" || event.event === "error") {
              finish({ ok: true, event });
            }
          },
          {
            onClosed: (closed) => {
              if (!settled) {
                finish({
                  ok: false,
                  err: closed.error ?? new Error("Workshop job stream closed unexpectedly"),
                });
              }
            },
          },
        );
        unsubscribe = handle;
      });
    },
    [],
  );

  const refreshWips = useCallback(
    async (overrideServerId?: string) => {
      const targetServerId = overrideServerId ?? workshopServerId;
      const client = getConnectedMetaClient(targetServerId);
      if (!client) {
        if (mountedRef.current) {
          setPluginReady(false);
          setWips([]);
        }
        return;
      }
      try {
        const res = await callPluginRpc(editableWipsListRpc, makeInvoker(client), {});
        if (!mountedRef.current) return;
        setWips(res.wips);
        setBaseBranch(res.baseBranch);
        setRepoDir(res.repoDir);
        setPluginReady(true);
        setPluginError(null);
        // Re-attach live stream watchers for any in-flight jobs on Meta-Daemon.
        for (const wip of res.wips) {
          const job = wip.activeJob;
          if (job && job.status === "running" && !watchedJobIdsRef.current.has(job.jobId)) {
            setActiveJobsBySlug((prev) => ({ ...prev, [wip.slug]: job }));
            void watchJobInternal(client, job.jobId, wip.slug, () => {
              void refreshWips(targetServerId ?? undefined);
            }).catch(() => undefined);
          }
        }
      } catch (error) {
        if (!mountedRef.current) return;
        setPluginReady(false);
        setPluginError(error instanceof Error ? error.message : String(error));
      }
    },
    [workshopServerId, watchJobInternal],
  );

  useEffect(() => {
    if (!workshopServerId || !isConnected) {
      setPluginReady(false);
      setWips([]);
      setActiveJobsBySlug({});
      return;
    }
    void refreshWips();
  }, [workshopServerId, isConnected, refreshWips]);

  const createWip = useCallback(
    async (
      input: { slug: string; summary?: string; title?: string; icon?: string; agentId?: string },
      overrideServerId?: string,
    ): Promise<EditablePluginCreateWipResult> => {
      const targetServerId = overrideServerId ?? workshopServerId;
      const client = getConnectedMetaClient(targetServerId);
      if (!client) {
        return { ok: false, error: "Workshop daemon is offline" };
      }
      const res = await callPluginRpc(editableWipCreateRpc, makeInvoker(client), input);
      if (res.ok) {
        void refreshWips(targetServerId ?? undefined);
      }
      return res;
    },
    [workshopServerId, refreshWips],
  );

  const updateWipMeta = useCallback(
    async (
      slug: string,
      patch: {
        title?: string | null;
        icon?: string | null;
        agentId?: string | null;
        summary?: string;
      },
      workspaceId?: string | null,
      overrideServerId?: string,
    ) => {
      const targetServerId = overrideServerId ?? workshopServerId;
      const client = getConnectedMetaClient(targetServerId);
      if (!client) return;
      await callPluginRpc(editableWipUpdateMetaRpc, makeInvoker(client), {
        slug,
        ...(workspaceId ? { workspaceId } : {}),
        patch,
      });
    },
    [workshopServerId],
  );

  const discardWip = useCallback(
    async (
      slug: string,
      opts?: { workspaceId?: string | null; archiveAgent?: boolean },
      overrideServerId?: string,
    ): Promise<{ ok: boolean; error?: string }> => {
      const targetServerId = overrideServerId ?? workshopServerId;
      const client = getConnectedMetaClient(targetServerId);
      if (!client) {
        return { ok: false, error: "Workshop daemon is offline" };
      }
      const res = await callPluginRpc(editableWipDiscardRpc, makeInvoker(client), {
        slug,
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        archiveAgent: opts?.archiveAgent ?? true,
      });
      await refreshWips(targetServerId ?? undefined);
      return res;
    },
    [workshopServerId, refreshWips],
  );

  const startJob = useCallback(
    async (
      input: EditablePluginStartJobInput,
      overrideServerId?: string,
    ): Promise<EditableJobEvent> => {
      const targetServerId = overrideServerId ?? workshopServerId;
      const client = getConnectedMetaClient(targetServerId);
      if (!client) {
        throw new Error("Workshop daemon is offline");
      }
      const started = await callPluginRpc(editableJobStartRpc, makeInvoker(client), input);
      if (!started.ok || !started.jobId) {
        throw new Error(started.error ?? `Failed to start ${input.kind} job`);
      }
      if (mountedRef.current && input.slug) {
        setActiveJobsBySlug((prev) => ({
          ...prev,
          [input.slug!]: {
            jobId: started.jobId!,
            kind: input.kind,
            slug: input.slug!,
            status: "running",
            step: "start",
            message: input.kind === "ship" ? "Starting ship…" : `Starting ${input.kind}…`,
            pct: 5,
            startedAt: started.startedAt ?? new Date().toISOString(),
            finishedAt: null,
            error: null,
          },
        }));
      }
      const terminal = await watchJobInternal(client, started.jobId, input.slug ?? null, () => {
        void refreshWips(targetServerId ?? undefined);
      });
      await refreshWips(targetServerId ?? undefined);
      return terminal;
    },
    [workshopServerId, watchJobInternal, refreshWips],
  );

  const upstream = useCallback(
    async (action: "status" | "refresh" | "start") => {
      const client = getConnectedMetaClient(workshopServerId);
      if (!client) throw new Error("Workshop daemon is offline");
      try {
        const result = await callPluginRpc(editableUpstreamRpc, makeInvoker(client), { action });
        if (action === "start") await refreshWips();
        return result;
      } catch (error) {
        if (action === "start") void refreshWips();
        if (
          error instanceof Error &&
          /does not contribute RPC editable\.upstream|unknown (rpc )?method|no handler|method .*not (registered|found)/i.test(
            error.message,
          )
        ) {
          throw new Error("Update the Workshop daemon to use upstream sync.", { cause: error });
        }
        throw error;
      }
    },
    [workshopServerId, refreshWips],
  );

  const triggerGitSync = useCallback(
    (overrideServerId?: string) => {
      const targetServerId = overrideServerId ?? workshopServerId;
      const client = getConnectedMetaClient(targetServerId);
      if (!client) return;
      void callPluginRpc(editableJobStartRpc, makeInvoker(client), { kind: "git-sync" }).catch(
        () => undefined,
      );
    },
    [workshopServerId],
  );

  return {
    wips,
    baseBranch,
    repoDir,
    pluginReady,
    metaOffline,
    pluginError,
    activeJobsBySlug,
    refreshWips,
    createWip,
    updateWipMeta,
    discardWip,
    startJob,
    upstream,
    triggerGitSync,
  };
}
