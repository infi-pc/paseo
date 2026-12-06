import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { syncChannelFromCloudShelf, syncWipIndexFromCloudShelf } from "./cloud-sync.js";
import { resolveRegularFile, verifySignedEnvelope } from "./crypto.js";
import type { EditableDaemonController, EditableDaemonRuntimeState } from "./daemon-swap.js";
import type { EditableReleaseStore, RendererRelease } from "./release-store.js";
import {
  checkOnDiskVersion,
  EDITABLE_READER_VERSION,
  wipIndexSchema,
  type EditableService,
  type WipBranchPointer,
} from "./schema.js";

const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const editableConfigSchema = z.object({
  baseBranch: z.string().min(1).default("paseo-customizations"),
  channel: z.string().min(1).default("prod"),
});

export interface EditableBranchEntry {
  slug: string;
  channel: string;
  branch: string;
  isMain: boolean;
  title: string | null;
  icon: string | null;
  status: "ready" | "working" | "draft" | "idle" | "shipping" | "failed";
  summary: string | null;
  diffStat: null;
  releaseDigest: string | null;
  daemonReleaseDigest: string | null;
  services: EditableService[];
  generation: number | null;
  sourceSha: string | null;
  hasChanges: boolean;
  behindMain: boolean;
  canFastForward: boolean;
  requiresDaemon: boolean;
  hasUpdate: boolean;
  hasUiUpdate: boolean;
  hasDaemonUpdate: boolean;
  requiresDaemonRestartOnLoad: boolean;
  loaded: boolean;
  remoteOnly: boolean;
  agentId: string | null;
  error: string | null;
  updatedAt: string | null;
}

export interface EditableBranchesSnapshot {
  loadedChannel: string;
  loadedDigest: string | null;
  loadedDaemonDigest: string | null;
  daemonRunning: boolean;
  daemonListen: string | null;
  mainDaemonGeneration: number | null;
  safeRenderer: boolean;
  main: EditableBranchEntry;
  branches: EditableBranchEntry[];
}

export interface LoadBranchResult {
  release: RendererRelease;
  channel: string;
  uiChanged: boolean;
  daemonSwapped: boolean;
}

function readLocalConfig(configHome: string): { baseBranch: string; channel: string } {
  const file = path.join(configHome, "config.json");
  if (!existsSync(file)) return { baseBranch: "paseo-customizations", channel: "prod" };
  try {
    return editableConfigSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return { baseBranch: "paseo-customizations", channel: "prod" };
  }
}

function readVerifiedWipIndex(homes: string[], publicKey: () => string): WipBranchPointer[] {
  let key: string;
  try {
    key = publicKey();
  } catch {
    return [];
  }
  let bestGen = 0;
  let best: WipBranchPointer[] = [];
  for (const dir of homes) {
    const file = resolveRegularFile(dir, "releases/electron-web/channels/wip-index.json");
    if (!file) continue;
    try {
      const envelope = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!verifySignedEnvelope(envelope, key)) continue;
      if (!checkOnDiskVersion(envelope.payload, EDITABLE_READER_VERSION).ok) continue;
      const parsed = wipIndexSchema.parse(envelope.payload);
      if (parsed.generation >= bestGen) {
        bestGen = parsed.generation;
        best = parsed.branches;
      }
    } catch {
      // Ignore unreadable or invalid cache
    }
  }
  return best;
}

export interface EditableBranchManagerDeps {
  home: string;
  configHome: string;
  store: EditableReleaseStore;
  daemonController?: EditableDaemonController;
  fetchImpl?: typeof fetch;
}

interface SnapshotContext {
  loadedChannel: string;
  loadedDigest: string | null;
  safeRenderer: boolean;
  prodDaemonDigest: string | null;
  daemonState: EditableDaemonRuntimeState;
}

function pickPrimaryPointer(
  uiPtr: ReturnType<EditableReleaseStore["getChannelPointer"]>,
  daemonPtr: ReturnType<EditableReleaseStore["getDaemonChannelPointer"]>,
) {
  if (uiPtr && daemonPtr) {
    return daemonPtr.updatedAt > uiPtr.updatedAt ? daemonPtr : uiPtr;
  }
  return uiPtr ?? daemonPtr;
}

function listPresentServices(hasUi: boolean, hasDaemon: boolean): EditableService[] {
  const services: EditableService[] = [];
  if (hasUi) services.push("ui");
  if (hasDaemon) services.push("daemon");
  return services;
}

function firstNonNull<T>(...values: Array<T | null | undefined>): T | null {
  for (const v of values) {
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

function inferBranchServices(input: {
  explicit?: EditableService[];
  releaseDigest: string | null;
  daemonReleaseDigest: string | null;
  requiresDaemon: boolean;
  requiresNative?: boolean;
}): EditableService[] {
  if (input.explicit && input.explicit.length > 0) return input.explicit;
  const services = listPresentServices(
    Boolean(input.releaseDigest),
    Boolean(input.daemonReleaseDigest || input.requiresDaemon),
  );
  if (input.requiresNative) services.push("desktop");
  return services;
}

/**
 * Plugin-independent Desktop release switcher and Cloud Shelf synchronizer.
 *
 * Local WIP worktree inspection, metadata, staging, and shipping live in the
 * built-in `plugins/editable` plugin on the isolated Meta-Daemon (`:6769`).
 * Desktop only reads signed local/Cloud Shelf channel pointers and manages
 * renderer/daemon loading so Recovery Mode and channel switching never depend
 * on plugins or git subprocesses.
 */
export class EditableBranchManager {
  private syncing: Promise<{ updated: boolean }> | null = null;

  constructor(private readonly deps: EditableBranchManagerDeps) {}

  private hasDigestUpdate(
    loaded: boolean,
    digest: string | null,
    loadedDigest: string | null,
  ): boolean {
    return Boolean(
      loaded && digest && digest !== loadedDigest && !this.deps.store.isQuarantined(digest),
    );
  }

  private hasDaemonDigestUpdate(
    loaded: boolean,
    targetDaemonDigest: string | null,
    daemonState: EditableDaemonRuntimeState,
  ): boolean {
    if (!loaded || !targetDaemonDigest || this.deps.store.isDaemonQuarantined(targetDaemonDigest)) {
      return false;
    }
    const currentDigest = daemonState.running
      ? daemonState.runningDigest
      : this.deps.store.activeDaemonDigest;
    return targetDaemonDigest !== currentDigest;
  }

  private willRestartDaemonOnLoad(
    targetDaemonDigest: string | null,
    daemonState: EditableDaemonRuntimeState,
  ): boolean {
    if (!daemonState.running) return false;
    return daemonState.runningDigest !== targetDaemonDigest;
  }

  private usableProdDaemonPointer() {
    const ptr = this.deps.store.getDaemonChannelPointer("prod");
    if (!ptr || this.deps.store.isDaemonQuarantined(ptr.digest)) return null;
    return ptr;
  }

  private buildMainEntry(baseBranch: string, ctx: SnapshotContext): EditableBranchEntry {
    const prodPtr = this.deps.store.getChannelPointer("prod");
    const prodDaemonPtr = this.usableProdDaemonPointer();
    const primary = pickPrimaryPointer(prodPtr, prodDaemonPtr);
    const uiDigest = prodPtr?.digest ?? null;
    const daemonDigest = prodDaemonPtr?.digest ?? null;
    const loaded = !ctx.safeRenderer && ctx.loadedChannel === "prod";
    const hasUiUpdate = this.hasDigestUpdate(loaded, uiDigest, ctx.loadedDigest);
    const hasDaemonUpdate = this.hasDaemonDigestUpdate(loaded, daemonDigest, ctx.daemonState);
    const generation = Math.max(prodPtr?.generation ?? 0, prodDaemonPtr?.generation ?? 0) || null;

    return {
      slug: "main",
      channel: "prod",
      branch: baseBranch,
      isMain: true,
      title: null,
      icon: null,
      status: "ready",
      summary: primary?.summary ?? null,
      diffStat: null,
      releaseDigest: uiDigest,
      daemonReleaseDigest: daemonDigest,
      services: listPresentServices(Boolean(uiDigest), Boolean(daemonDigest)),
      generation,
      sourceSha: primary?.sourceSha ?? null,
      hasChanges: false,
      behindMain: false,
      canFastForward: false,
      requiresDaemon: false,
      hasUpdate: hasUiUpdate || hasDaemonUpdate,
      hasUiUpdate,
      hasDaemonUpdate,
      requiresDaemonRestartOnLoad: this.willRestartDaemonOnLoad(daemonDigest, ctx.daemonState),
      loaded,
      remoteOnly: false,
      agentId: null,
      error: null,
      updatedAt: primary?.updatedAt ?? null,
    };
  }

  private buildIndexedWipEntry(ptr: WipBranchPointer, ctx: SnapshotContext): EditableBranchEntry {
    const channelPtr = this.deps.store.getChannelPointer(ptr.channel);
    const channelDaemonPtr = this.deps.store.getDaemonChannelPointer(ptr.channel);
    const primary = pickPrimaryPointer(channelPtr, channelDaemonPtr);
    const digest = firstNonNull(channelPtr?.digest, ptr.releaseDigest);
    const daemonDigest = firstNonNull(channelDaemonPtr?.digest, ptr.daemonReleaseDigest);
    const loaded = !ctx.safeRenderer && ctx.loadedChannel === ptr.channel;
    const targetDaemon = daemonDigest ?? ctx.prodDaemonDigest;
    const hasUiUpdate = this.hasDigestUpdate(loaded, digest, ctx.loadedDigest);
    const hasDaemonUpdate = this.hasDaemonDigestUpdate(loaded, targetDaemon, ctx.daemonState);
    const hasArtifact = Boolean(digest || daemonDigest);

    return {
      slug: ptr.slug,
      channel: ptr.channel,
      branch: ptr.branch,
      isMain: false,
      title: ptr.title ?? null,
      icon: ptr.icon ?? null,
      status: hasArtifact ? "ready" : "idle",
      summary: firstNonNull(primary?.summary, ptr.summary || null),
      diffStat: null,
      releaseDigest: digest,
      daemonReleaseDigest: daemonDigest,
      services: inferBranchServices({
        explicit: ptr.services,
        releaseDigest: digest,
        daemonReleaseDigest: daemonDigest,
        requiresDaemon: ptr.requiresDaemon,
        requiresNative: ptr.requiresNative,
      }),
      generation: primary?.generation ?? null,
      sourceSha: firstNonNull(primary?.sourceSha, ptr.sourceSha),
      hasChanges: hasArtifact,
      behindMain: false,
      canFastForward: false,
      requiresDaemon: ptr.requiresDaemon || Boolean(daemonDigest),
      hasUpdate: hasUiUpdate || hasDaemonUpdate,
      hasUiUpdate,
      hasDaemonUpdate,
      requiresDaemonRestartOnLoad: this.willRestartDaemonOnLoad(targetDaemon, ctx.daemonState),
      loaded,
      remoteOnly: true,
      agentId: null,
      error: null,
      updatedAt: firstNonNull(primary?.updatedAt, ptr.updatedAt),
    };
  }

  private buildLoadedChannelFallback(
    channel: string,
    ctx: SnapshotContext,
  ): EditableBranchEntry | null {
    if (!channel.startsWith("wip-") || !CHANNEL_RE.test(channel)) return null;
    const slug = channel.slice(4);
    const channelPtr = this.deps.store.getChannelPointer(channel);
    const channelDaemonPtr = this.deps.store.getDaemonChannelPointer(channel);
    if (!channelPtr && !channelDaemonPtr) return null;
    const primary = pickPrimaryPointer(channelPtr, channelDaemonPtr);
    const digest = channelPtr?.digest ?? null;
    const daemonDigest = channelDaemonPtr?.digest ?? null;
    const loaded = !ctx.safeRenderer && ctx.loadedChannel === channel;
    const targetDaemon = daemonDigest ?? ctx.prodDaemonDigest;
    const hasUiUpdate = this.hasDigestUpdate(loaded, digest, ctx.loadedDigest);
    const hasDaemonUpdate = this.hasDaemonDigestUpdate(loaded, targetDaemon, ctx.daemonState);

    return {
      slug,
      channel,
      branch: `ed/wip/${slug}`,
      isMain: false,
      title: null,
      icon: null,
      status: "ready",
      summary: primary?.summary ?? null,
      diffStat: null,
      releaseDigest: digest,
      daemonReleaseDigest: daemonDigest,
      services: listPresentServices(Boolean(digest), Boolean(daemonDigest)),
      generation: primary?.generation ?? null,
      sourceSha: primary?.sourceSha ?? null,
      hasChanges: true,
      behindMain: false,
      canFastForward: false,
      requiresDaemon: Boolean(daemonDigest),
      hasUpdate: hasUiUpdate || hasDaemonUpdate,
      hasUiUpdate,
      hasDaemonUpdate,
      requiresDaemonRestartOnLoad: this.willRestartDaemonOnLoad(targetDaemon, ctx.daemonState),
      loaded,
      remoteOnly: false,
      agentId: null,
      error: null,
      updatedAt: primary?.updatedAt ?? null,
    };
  }

  async getSnapshot(input: {
    loadedChannel: string;
    loadedDigest: string | null;
    safeRenderer: boolean;
  }): Promise<EditableBranchesSnapshot> {
    const config = readLocalConfig(this.deps.configHome);
    const daemonState: EditableDaemonRuntimeState = this.deps.daemonController
      ? await this.deps.daemonController.getRunningState()
      : {
          running: false,
          listen: null,
          pid: null,
          runningDigest: this.deps.store.activeDaemonDigest,
          runningChannel: null,
        };
    const prodDaemonPtr = this.usableProdDaemonPointer();
    const ctx: SnapshotContext = {
      ...input,
      prodDaemonDigest: prodDaemonPtr?.digest ?? null,
      daemonState,
    };
    const main = this.buildMainEntry(config.baseBranch, ctx);
    const bySlug = new Map<string, EditableBranchEntry>();

    const indexed = readVerifiedWipIndex([this.deps.home, this.deps.configHome], () =>
      this.deps.store.publicKey(),
    );
    for (const ptr of indexed) {
      bySlug.set(ptr.slug, this.buildIndexedWipEntry(ptr, ctx));
    }

    if (input.loadedChannel.startsWith("wip-")) {
      const loadedSlug = input.loadedChannel.slice(4);
      if (!bySlug.has(loadedSlug)) {
        const fallback = this.buildLoadedChannelFallback(input.loadedChannel, ctx);
        if (fallback) bySlug.set(loadedSlug, fallback);
      }
    }

    const branches = Array.from(bySlug.values()).sort((a, b) => {
      if (a.loaded !== b.loaded) return a.loaded ? -1 : 1;
      return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.slug.localeCompare(b.slug);
    });

    return {
      loadedChannel: input.loadedChannel,
      loadedDigest: input.loadedDigest,
      loadedDaemonDigest: daemonState.running
        ? daemonState.runningDigest
        : this.deps.store.activeDaemonDigest,
      daemonRunning: daemonState.running,
      daemonListen: daemonState.listen,
      mainDaemonGeneration: prodDaemonPtr?.generation ?? null,
      safeRenderer: input.safeRenderer,
      main,
      branches,
    };
  }

  async syncAll(options: { loadedChannel: string }): Promise<{ updated: boolean }> {
    if (this.deps.store.safe) return { updated: false };
    this.syncing ??= this.runSyncAll(options.loadedChannel).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private syncOptions() {
    return {
      home: this.deps.home,
      configHome: this.deps.configHome,
      publicKey: () => this.deps.store.publicKey(),
      isQuarantined: (digest: string) => this.deps.store.isQuarantined(digest),
      hasInstalledRelease: (digest: string) => this.deps.store.hasInstalledRelease(digest),
      isDaemonQuarantined: (digest: string) => this.deps.store.isDaemonQuarantined(digest),
      hasInstalledDaemonRelease: (digest: string) =>
        this.deps.store.hasInstalledDaemonRelease(digest),
      fetchImpl: this.deps.fetchImpl,
    };
  }

  private async runSyncAll(loadedChannel: string): Promise<{ updated: boolean }> {
    let anyUpdated = false;
    const common = this.syncOptions();

    try {
      const prodRes = await syncChannelFromCloudShelf({ ...common, channel: "prod" });
      if (prodRes?.updated) anyUpdated = true;
    } catch {
      // Offline or unconfigured Cloud Shelf — local releases still work
    }

    let wipPointers: WipBranchPointer[] = [];
    try {
      wipPointers = await syncWipIndexFromCloudShelf({
        home: this.deps.home,
        configHome: this.deps.configHome,
        publicKey: common.publicKey,
        fetchImpl: this.deps.fetchImpl,
      });
    } catch {
      wipPointers = [];
    }

    const channelsToSync = new Set<string>();
    if (loadedChannel !== "prod" && CHANNEL_RE.test(loadedChannel)) {
      channelsToSync.add(loadedChannel);
    }
    for (const ptr of wipPointers) {
      if (ptr.releaseDigest || ptr.daemonReleaseDigest) channelsToSync.add(ptr.channel);
    }

    for (const channel of channelsToSync) {
      try {
        const res = await syncChannelFromCloudShelf({ ...common, channel });
        if (res?.updated) anyUpdated = true;
      } catch {
        // Ignore individual WIP channel fetch failures
      }
    }

    return { updated: anyUpdated };
  }

  private async ensureChannelSynced(channel: string): Promise<void> {
    const uiPtr = this.deps.store.getChannelPointer(channel);
    const daemonPtr = this.deps.store.getDaemonChannelPointer(channel);
    const missingUi = uiPtr && !this.deps.store.hasInstalledRelease(uiPtr.digest);
    const missingDaemon = daemonPtr && !this.deps.store.hasInstalledDaemonRelease(daemonPtr.digest);
    if (!uiPtr || !daemonPtr || missingUi || missingDaemon) {
      await syncChannelFromCloudShelf({ ...this.syncOptions(), channel }).catch(() => null);
    }
  }

  private async applyTargetDaemon(
    targetDaemonDigest: string | null,
    channel: string,
    generation?: number,
  ): Promise<boolean> {
    if (this.deps.daemonController) {
      const swapRes = await this.deps.daemonController.applyDaemonTarget({
        targetDigest: targetDaemonDigest,
        channel,
        generation,
      });
      if (!swapRes.ok) {
        throw new Error(swapRes.error ?? "Failed to swap Paseo daemon");
      }
      return swapRes.swapped;
    }
    if (targetDaemonDigest !== this.deps.store.activeDaemonDigest) {
      this.deps.store.switchDaemonRelease(targetDaemonDigest, generation, channel);
    }
    return false;
  }

  async loadBranch(
    channel: string,
    options?: { currentLoadedDigest?: string | null },
  ): Promise<LoadBranchResult> {
    if (!CHANNEL_RE.test(channel)) {
      throw new Error(`Invalid branch channel: ${channel}`);
    }
    await this.ensureChannelSynced(channel);
    if (channel !== "prod") {
      await this.ensureChannelSynced("prod");
    }

    const channelUiPtr = this.deps.store.getChannelPointer(channel);
    const channelDaemonPtr = this.deps.store.getDaemonChannelPointer(channel);
    if (channel !== "prod" && !channelUiPtr && !channelDaemonPtr) {
      throw new Error(`No signed UI or Daemon build is ready for ${channel} yet`);
    }

    const prodUiPtr = this.deps.store.getChannelPointer("prod");
    const prodDaemonPtr = this.usableProdDaemonPointer();
    const targetUiPtr = channelUiPtr ?? prodUiPtr;
    const targetDaemonDigest = (channelDaemonPtr ?? prodDaemonPtr)?.digest ?? null;
    const daemonSwapped = await this.applyTargetDaemon(
      targetDaemonDigest,
      channel,
      channel === "prod" ? prodDaemonPtr?.generation : undefined,
    );

    const prevUiDigest =
      options?.currentLoadedDigest !== undefined
        ? options.currentLoadedDigest
        : this.deps.store.activeRelease.releaseDigest;
    const release = this.deps.store.switchToChannel(
      channel,
      targetUiPtr?.digest ?? null,
      channel === "prod" ? prodUiPtr?.generation : undefined,
    );
    return {
      release,
      channel,
      uiChanged: release.releaseDigest !== prevUiDigest,
      daemonSwapped,
    };
  }
}
