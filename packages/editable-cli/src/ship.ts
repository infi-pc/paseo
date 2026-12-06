import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DAEMON_RUNTIME_VERSION,
  classifyPaseoImpact,
  readAndVerifyChannel,
  resolveChannelFilePath,
  wipChannelName,
  type EditableConfig,
  type EditableHomePaths,
} from "@getpaseo/editable-core";
import {
  deleteBranchMetadata,
  publishWipIndex,
  readBranchMetadata,
  writeBranchMetadata,
  type LocalBranchMetadata,
} from "./branches.js";
import {
  cancelWorktreeDepsBootstrap,
  commitWorktreeIfDirty,
  ensureWorktreeDependencies,
  fastForwardBaseBranchCas,
  getChangedFiles,
  getHeadSha,
  isAncestor,
  mergeBaseIntoWip,
  pushLandedSha,
  refreshBaseRepoDepsIfLockfileChanged,
  removeWipWorktree,
  resolveSyncedBaseSha,
  runGit,
} from "./git.js";
import { emitProgress } from "./progress.js";
import {
  buildDaemonArtifact,
  buildElectronArtifact,
  loadExistingStagedRelease,
  publishChannelSurfaces,
  runScopedVerify,
  signAndStageReleaseLocal,
  uploadPublishedSurfacesToCloud,
  type HotSwappableSurface,
  type StagedSurfaceRelease,
} from "./runner.js";
import {
  deleteShipState,
  readShipState,
  writeShipState,
  type ResumableShipState,
} from "./ship-state.js";
import { invalidateWarmPool, spawnBackgroundWarmPool } from "./warm-pool.js";

interface ShipCommandOptions {
  paths: EditableHomePaths;
  config: EditableConfig;
  slug: string | null;
  target: string;
  worktreeDir: string;
  summaryFlag?: string;
  explicitPush: boolean;
  noPush: boolean;
  wantsUpload: boolean;
  cloudShelfUrl: string | null;
  cloudUploadToken: string | null;
  keepWorktree: boolean;
  skipVerify: boolean;
  skipExport: boolean;
  forceElectron: boolean;
  forceDaemon: boolean;
  expectSha?: string;
  expectUiDigest?: string;
  expectDaemonDigest?: string;
  progress: boolean;
}

interface ShipCommandOutcome {
  exitCode: number;
  payload: Record<string, unknown>;
}

interface BindingError {
  code: "STALE_HEAD" | "STALE_ARTIFACT";
  error: string;
}

interface StagedChannelContext {
  sourceSha: string | null;
  uiDigest: string | null;
  daemonDigest: string | null;
  summary: string | null;
  isReady: boolean;
}

function firstDefined<T>(...values: Array<T | null | undefined>): T | null {
  for (const v of values) {
    if (v !== null && v !== undefined && v !== "") return v;
  }
  return null;
}

async function readVerifiedWipSurfaces(
  paths: EditableHomePaths,
  config: EditableConfig,
  slug: string | null,
) {
  if (!slug) return null;
  const pubKey = await fs.readFile(paths.publicKeyPath, "utf8").catch(() => null);
  if (!pubKey) return null;
  const channelPath = resolveChannelFilePath(paths, wipChannelName(slug), config.channel);
  const verified = await readAndVerifyChannel(channelPath, pubKey, 0);
  return verified.ok ? verified.envelope.payload.surfaces : null;
}

async function readStagedChannelContext(
  paths: EditableHomePaths,
  config: EditableConfig,
  slug: string | null,
  existingMeta: LocalBranchMetadata | null,
): Promise<StagedChannelContext> {
  const surfaces = await readVerifiedWipSurfaces(paths, config, slug);
  const channelUi = surfaces?.["electron-web"];
  const channelDaemon = surfaces?.daemon;
  const uiDigest = firstDefined(channelUi?.releaseDigest, existingMeta?.releaseDigest);
  const daemonDigest = firstDefined(
    channelDaemon?.releaseDigest,
    existingMeta?.daemonReleaseDigest,
  );
  const sourceSha = firstDefined(
    channelUi?.sourceSha,
    channelDaemon?.sourceSha,
    existingMeta?.sourceSha,
  );
  const summary = firstDefined(channelUi?.summary, channelDaemon?.summary, existingMeta?.summary);
  const isReady = Boolean(channelUi || channelDaemon || existingMeta?.status === "ready");
  return { sourceSha, uiDigest, daemonDigest, summary, isReady };
}

function checkFreshShipBindings(input: {
  headSha: string;
  isDirty: boolean;
  staged: StagedChannelContext;
  expectSha?: string;
  expectUiDigest?: string;
  expectDaemonDigest?: string;
}): BindingError | null {
  if (input.expectSha) {
    if (input.isDirty) {
      return {
        code: "STALE_HEAD",
        error:
          "WIP worktree has uncommitted edits since you reviewed it. Re-stage before shipping.",
      };
    }
    if (input.headSha !== input.expectSha) {
      return {
        code: "STALE_HEAD",
        error: `WIP branch moved (${input.expectSha.slice(0, 8)} -> ${input.headSha.slice(0, 8)}). Reload and review before shipping.`,
      };
    }
  }
  if (input.expectUiDigest && input.staged.uiDigest !== input.expectUiDigest) {
    return {
      code: "STALE_ARTIFACT",
      error: "Staged UI artifact digest no longer matches what you reviewed.",
    };
  }
  if (input.expectDaemonDigest && input.staged.daemonDigest !== input.expectDaemonDigest) {
    return {
      code: "STALE_ARTIFACT",
      error: "Staged Daemon artifact digest no longer matches what you reviewed.",
    };
  }
  return null;
}

async function verifyWipCommit(input: {
  paths: EditableHomePaths;
  slug: string | null;
  worktreeDir: string;
  wipSha: string;
  isDirtyBeforeLand: boolean;
  staged: StagedChannelContext;
  impact: ReturnType<typeof classifyPaseoImpact>;
  skipVerify: boolean;
  forceReverify: boolean;
}) {
  if (input.skipVerify) return { ok: true as const, checks: [] };
  const alreadyVerified =
    !input.forceReverify &&
    !input.isDirtyBeforeLand &&
    input.staged.isReady &&
    input.staged.sourceSha === input.wipSha;
  if (alreadyVerified) return { ok: true as const, checks: [] };
  if (input.slug) {
    await ensureWorktreeDependencies({
      repoDir: input.paths.repoDir,
      worktreeDir: input.worktreeDir,
      editableHome: input.paths.home,
      slug: input.slug,
    });
  }
  return runScopedVerify(input.worktreeDir, input.impact);
}

async function markBranchArtifactStale(
  paths: EditableHomePaths,
  existingMeta: LocalBranchMetadata | null,
  mergedSha: string,
): Promise<LocalBranchMetadata | null> {
  if (!existingMeta) return null;
  const stale: LocalBranchMetadata = {
    ...existingMeta,
    status: "working",
    sourceSha: mergedSha,
    releaseDigest: null,
    daemonReleaseDigest: null,
    electronArchivePath: null,
    daemonArchivePath: null,
    error: null,
    updatedAt: new Date().toISOString(),
  };
  await writeBranchMetadata(paths, stale);
  return stale;
}

async function recordVerifyFailure(
  paths: EditableHomePaths,
  existingMeta: LocalBranchMetadata | null,
  sha: string,
): Promise<void> {
  if (!existingMeta) return;
  await writeBranchMetadata(paths, {
    ...existingMeta,
    status: "failed",
    sourceSha: sha,
    error: "Verification failed before landing",
    updatedAt: new Date().toISOString(),
  });
}

async function verifyAndLandFresh(
  opts: ShipCommandOptions,
  existingMeta: LocalBranchMetadata | null,
  staged: StagedChannelContext,
  summary: string,
): Promise<
  | {
      ok: true;
      state: ResumableShipState;
      meta: LocalBranchMetadata | null;
      staged: StagedChannelContext;
    }
  | { ok: false; outcome: ShipCommandOutcome }
> {
  const headBeforeLand = await getHeadSha(opts.worktreeDir);
  const isDirtyBeforeLand = (await runGit(["status", "--porcelain"], opts.worktreeDir)).length > 0;
  const bindingErr = checkFreshShipBindings({
    headSha: headBeforeLand,
    isDirty: isDirtyBeforeLand,
    staged,
    expectSha: opts.expectSha,
    expectUiDigest: opts.expectUiDigest,
    expectDaemonDigest: opts.expectDaemonDigest,
  });
  if (bindingErr) {
    return {
      ok: false,
      outcome: { exitCode: 1, payload: { ok: false, ...bindingErr } },
    };
  }

  const { headSha: initialWipSha } = await commitWorktreeIfDirty(opts.worktreeDir, summary);
  const { baseSha } = await resolveSyncedBaseSha(opts.paths.repoDir, opts.config.baseBranch);
  const baseIsAncestor = await isAncestor(opts.paths.repoDir, baseSha, initialWipSha);

  let targetSha = initialWipSha;
  let fastForwarded = baseIsAncestor;
  let activeMeta = existingMeta;
  let activeStaged = staged;

  if (!baseIsAncestor) {
    emitProgress(opts.progress, {
      step: "merge",
      message: `Merging latest ${opts.config.baseBranch} into WIP…`,
      pct: 15,
      slug: opts.slug ?? undefined,
    });
    const { mergedSha } = await mergeBaseIntoWip({
      worktreeDir: opts.worktreeDir,
      baseSha,
      baseBranch: opts.config.baseBranch,
      summary,
    });
    targetSha = mergedSha;
    fastForwarded = false;
    activeMeta = await markBranchArtifactStale(opts.paths, existingMeta, mergedSha);
    activeStaged = {
      sourceSha: mergedSha,
      uiDigest: null,
      daemonDigest: null,
      summary,
      isReady: false,
    };
  }

  const changedFiles = await getChangedFiles(opts.worktreeDir, baseSha);
  const impact = classifyPaseoImpact(changedFiles);

  emitProgress(opts.progress, {
    step: "verify",
    message: fastForwarded ? "Verifying WIP commit…" : "Re-verifying merged WIP commit…",
    pct: 30,
    slug: opts.slug ?? undefined,
  });
  const verified = await verifyWipCommit({
    paths: opts.paths,
    slug: opts.slug,
    worktreeDir: opts.worktreeDir,
    wipSha: targetSha,
    isDirtyBeforeLand,
    staged: activeStaged,
    impact,
    skipVerify: opts.skipVerify,
    forceReverify: !fastForwarded,
  });
  if (!verified.ok) {
    await recordVerifyFailure(opts.paths, activeMeta, targetSha);
    return {
      ok: false,
      outcome: {
        exitCode: 1,
        payload: {
          ok: false,
          stage: "verify",
          fastForwarded,
          mergedSha: fastForwarded ? null : targetSha,
          impact,
          checks: verified.checks,
        },
      },
    };
  }

  emitProgress(opts.progress, {
    step: "land",
    message: `Fast-forwarding ${opts.config.baseBranch}…`,
    pct: 50,
    slug: opts.slug ?? undefined,
  });
  await fastForwardBaseBranchCas({
    repoDir: opts.paths.repoDir,
    baseBranch: opts.config.baseBranch,
    expectedBaseSha: baseSha,
    targetSha,
  });

  const state: ResumableShipState = {
    schemaVersion: 1,
    slug: opts.slug ?? opts.target,
    wipSha: initialWipSha,
    landedSha: targetSha,
    fastForwarded,
    summary,
    changedFiles,
    wantsElectron: impact.canPublishElectronRenderer || opts.forceElectron,
    wantsDaemon: impact.canPublishDaemon || opts.forceDaemon,
    pushed: false,
    pushWarning: null,
    publishedLocal: false,
    publishedCloud: false,
    publishWarning: null,
    electronReleaseDigest: null,
    daemonReleaseDigest: null,
    electronArchivePath: null,
    daemonArchivePath: null,
    generation: null,
    reusedElectron: false,
    reusedDaemon: false,
    updatedAt: new Date().toISOString(),
  };
  if (opts.slug) {
    await writeShipState(opts.paths.home, state);
  }
  return { ok: true, state, meta: activeMeta, staged: activeStaged };
}

async function tryResumeExistingShip(
  opts: ShipCommandOptions,
): Promise<
  | { kind: "none" }
  | { kind: "resumed"; state: ResumableShipState }
  | { kind: "error"; outcome: ShipCommandOutcome }
> {
  if (!opts.slug) return { kind: "none" };
  const saved = await readShipState(opts.paths.home, opts.slug);
  if (!saved) return { kind: "none" };
  const landedPresent = await isAncestor(
    opts.paths.repoDir,
    saved.landedSha,
    `refs/heads/${opts.config.baseBranch}`,
  );
  if (!landedPresent) {
    await deleteShipState(opts.paths.home, opts.slug);
    return { kind: "none" };
  }
  if (opts.expectSha && opts.expectSha !== saved.wipSha && opts.expectSha !== saved.landedSha) {
    return {
      kind: "error",
      outcome: {
        exitCode: 1,
        payload: {
          ok: false,
          code: "STALE_HEAD",
          error: `Paused ship is for ${saved.landedSha.slice(0, 8)}, not ${opts.expectSha.slice(0, 8)}.`,
        },
      },
    };
  }
  emitProgress(opts.progress, {
    step: "resume",
    message: `Resuming ship for landed commit ${saved.landedSha.slice(0, 8)}…`,
    pct: 55,
    slug: opts.slug,
  });
  return { kind: "resumed", state: saved };
}

async function runPushPhase(opts: ShipCommandOptions, state: ResumableShipState): Promise<void> {
  const softPush = !opts.explicitPush && opts.config.autoPush === true && !opts.noPush;
  if (state.pushed || (!opts.explicitPush && !softPush)) return;
  emitProgress(opts.progress, {
    step: "push",
    message: `Pushing ${opts.config.baseBranch} to origin…`,
    pct: 60,
    slug: opts.slug ?? undefined,
  });
  try {
    await pushLandedSha({
      repoDir: opts.paths.repoDir,
      baseBranch: opts.config.baseBranch,
      landedSha: state.landedSha,
    });
    state.pushed = true;
    state.pushWarning = null;
  } catch (err) {
    state.pushWarning = err instanceof Error ? err.message : String(err);
  }
  if (opts.slug) {
    await writeShipState(opts.paths.home, state);
  }
}

function resolveSurfaceBuildConfig(
  opts: ShipCommandOptions,
  surface: HotSwappableSurface,
  existingMeta: LocalBranchMetadata | null,
  staged: StagedChannelContext,
) {
  const isDaemon = surface === "daemon";
  return {
    isDaemon,
    runtimeVersion: isDaemon
      ? (opts.config.daemonRuntimeVersion ?? DAEMON_RUNTIME_VERSION)
      : opts.config.desktopRuntimeVersion,
    existingDigest: isDaemon ? staged.daemonDigest : staged.uiDigest,
    existingArchive: isDaemon ? existingMeta?.daemonArchivePath : existingMeta?.electronArchivePath,
    step: isDaemon ? "build-daemon" : "build-ui",
    message: isDaemon ? "Building signed daemon release…" : "Building signed UI release…",
    pct: isDaemon ? 75 : 70,
    prefix: isDaemon ? "daemon-" : "",
  };
}

async function prepareOneLocalSurface(input: {
  opts: ShipCommandOptions;
  state: ResumableShipState;
  surface: HotSwappableSurface;
  existingMeta: LocalBranchMetadata | null;
  staged: StagedChannelContext;
  ensureDepsOnce: () => Promise<void>;
}): Promise<{ staged: StagedSurfaceRelease; reused: boolean }> {
  const { opts, state, surface, existingMeta, staged: stagedCtx } = input;
  const cfg = resolveSurfaceBuildConfig(opts, surface, existingMeta, stagedCtx);
  const canReuse =
    state.fastForwarded && Boolean(cfg.existingDigest) && stagedCtx.sourceSha === state.landedSha;

  if (canReuse && cfg.existingDigest) {
    const staged = await loadExistingStagedRelease({
      paths: opts.paths,
      surface,
      releaseDigest: cfg.existingDigest,
      expectedSourceSha: state.landedSha,
      summary: state.summary,
      expectedRuntimeVersion: cfg.runtimeVersion,
      archivePath: cfg.existingArchive,
      cloudShelfUrl: opts.cloudShelfUrl,
      cloudUploadToken: opts.cloudUploadToken,
      uploadToCloud: false,
      alreadyUploadedToCloud: existingMeta?.uploadedToCloud,
    });
    return { staged, reused: true };
  }

  await input.ensureDepsOnce();
  emitProgress(opts.progress, {
    step: cfg.step,
    message: cfg.message,
    pct: cfg.pct,
    slug: opts.slug ?? undefined,
  });
  const outputDir = path.join(
    opts.paths.home,
    "staging",
    `${cfg.prefix}${state.landedSha.slice(0, 12)}-${Date.now()}`,
  );
  const buildArgs = {
    worktreeDir: opts.worktreeDir,
    sourceSha: state.landedSha,
    summary: state.summary,
    outputDir,
    runtimeVersion: cfg.runtimeVersion,
    skipExport: opts.skipExport,
  };
  const built = cfg.isDaemon
    ? await buildDaemonArtifact(buildArgs)
    : await buildElectronArtifact(buildArgs);
  const staged = await signAndStageReleaseLocal({
    paths: opts.paths,
    archivePath: built.archivePath,
    unsignedManifestPath: built.unsignedManifestPath,
    expectedSurface: surface,
    expectedRuntimeVersion: cfg.runtimeVersion,
    cloudShelfUrl: opts.cloudShelfUrl,
    cloudUploadToken: opts.cloudUploadToken,
    uploadToCloud: false,
  });
  return { staged, reused: false };
}

async function runLocalPublishPhase(
  opts: ShipCommandOptions,
  state: ResumableShipState,
  existingMeta: LocalBranchMetadata | null,
  staged: StagedChannelContext,
): Promise<void> {
  if (state.publishedLocal) return;
  let ensuredDeps = false;
  const ensureDepsOnce = async () => {
    if (ensuredDeps || opts.skipExport || !opts.slug) return;
    await ensureWorktreeDependencies({
      repoDir: opts.paths.repoDir,
      worktreeDir: opts.worktreeDir,
      editableHome: opts.paths.home,
      slug: opts.slug,
    });
    ensuredDeps = true;
  };

  const surfaces: StagedSurfaceRelease[] = [];
  if (state.wantsElectron) {
    const res = await prepareOneLocalSurface({
      opts,
      state,
      surface: "electron-web",
      existingMeta,
      staged,
      ensureDepsOnce,
    });
    surfaces.push(res.staged);
    state.electronReleaseDigest = res.staged.releaseDigest;
    state.electronArchivePath = res.staged.archivePath ?? null;
    state.reusedElectron = res.reused;
  }
  if (state.wantsDaemon) {
    const res = await prepareOneLocalSurface({
      opts,
      state,
      surface: "daemon",
      existingMeta,
      staged,
      ensureDepsOnce,
    });
    surfaces.push(res.staged);
    state.daemonReleaseDigest = res.staged.releaseDigest;
    state.daemonArchivePath = res.staged.archivePath ?? null;
    state.reusedDaemon = res.reused;
  }

  if (surfaces.length > 0) {
    const published = await publishChannelSurfaces({
      paths: opts.paths,
      channel: opts.config.channel,
      defaultChannel: opts.config.channel,
      surfaces,
      preserveExistingSurfaces: true,
      updateDeviceState: true,
      cloudShelfUrl: opts.cloudShelfUrl,
      cloudUploadToken: opts.cloudUploadToken,
      uploadToCloud: false,
    });
    state.generation = published.generation;
  }

  state.publishedLocal = true;
  if (opts.slug) {
    await writeShipState(opts.paths.home, state);
  }
}

async function runCloudPublishPhase(
  opts: ShipCommandOptions,
  state: ResumableShipState,
): Promise<void> {
  const hasSurfaces = Boolean(state.electronReleaseDigest || state.daemonReleaseDigest);
  if (!opts.wantsUpload || !opts.cloudShelfUrl || !opts.cloudUploadToken || !hasSurfaces) {
    return;
  }
  if (state.publishedCloud) return;

  emitProgress(opts.progress, {
    step: "publish",
    message: "Uploading signed release to Cloud Shelf…",
    pct: 85,
    slug: opts.slug ?? undefined,
  });
  const toUpload: Array<{
    surface: HotSwappableSurface;
    releaseDigest: string;
    archivePath: string | null;
  }> = [];
  if (state.electronReleaseDigest) {
    toUpload.push({
      surface: "electron-web",
      releaseDigest: state.electronReleaseDigest,
      archivePath: state.electronArchivePath,
    });
  }
  if (state.daemonReleaseDigest) {
    toUpload.push({
      surface: "daemon",
      releaseDigest: state.daemonReleaseDigest,
      archivePath: state.daemonArchivePath,
    });
  }

  try {
    await uploadPublishedSurfacesToCloud({
      paths: opts.paths,
      channel: opts.config.channel,
      defaultChannel: opts.config.channel,
      cloudShelfUrl: opts.cloudShelfUrl,
      cloudUploadToken: opts.cloudUploadToken,
      surfaces: toUpload,
    });
    state.publishedCloud = true;
    state.publishWarning = null;
  } catch (err) {
    state.publishWarning = err instanceof Error ? err.message : String(err);
  }
  if (opts.slug) {
    await writeShipState(opts.paths.home, state);
  }
}

async function cleanupAfterShipComplete(
  opts: ShipCommandOptions,
  state: ResumableShipState,
): Promise<boolean> {
  let cleanedWorktree = false;
  if (opts.slug) {
    await deleteShipState(opts.paths.home, opts.slug);
  }
  if (opts.slug && !opts.keepWorktree) {
    emitProgress(opts.progress, {
      step: "cleanup",
      message: "Cleaning up WIP worktree…",
      pct: 95,
      slug: opts.slug,
    });
    await cancelWorktreeDepsBootstrap(opts.paths.home, opts.slug);
    await removeWipWorktree({
      repoDir: opts.paths.repoDir,
      worktreesDir: opts.paths.worktreesDir,
      slug: opts.slug,
      deleteBranch: true,
    }).catch(() => undefined);
    await deleteBranchMetadata(opts.paths, opts.slug);
    await publishWipIndex({
      paths: opts.paths,
      cloudShelfUrl: opts.cloudShelfUrl,
      cloudUploadToken: opts.cloudUploadToken,
    }).catch(() => undefined);
    cleanedWorktree = true;
  }

  const baseDepsRefreshed = await refreshBaseRepoDepsIfLockfileChanged({
    repoDir: opts.paths.repoDir,
    landedSha: state.landedSha,
    changedFiles: state.changedFiles,
  }).catch(() => false);
  if (baseDepsRefreshed) {
    await invalidateWarmPool(opts.paths.home, opts.paths.repoDir).catch(() => undefined);
  }
  void spawnBackgroundWarmPool({
    editableHome: opts.paths.home,
    cliEntrypoint: fileURLToPath(new URL("./index.js", import.meta.url)),
  }).catch(() => undefined);
  return cleanedWorktree;
}

function buildShipSurfaceSummary(state: ResumableShipState) {
  const electronPublish =
    state.electronReleaseDigest && state.generation !== null
      ? {
          releaseDigest: state.electronReleaseDigest,
          generation: state.generation,
          uploadedToCloud: state.publishedCloud,
          reusedStagedRelease: state.reusedElectron,
        }
      : null;
  const daemonPublish =
    state.daemonReleaseDigest && state.generation !== null
      ? {
          releaseDigest: state.daemonReleaseDigest,
          generation: state.generation,
          uploadedToCloud: state.publishedCloud,
          reusedStagedRelease: state.reusedDaemon,
        }
      : null;
  return { electronPublish, daemonPublish };
}

function buildPausedShipOutcome(
  state: ResumableShipState,
  cloudIncomplete: boolean,
): ShipCommandOutcome {
  const { electronPublish, daemonPublish } = buildShipSurfaceSummary(state);
  const impact = classifyPaseoImpact(state.changedFiles);
  return {
    exitCode: 1,
    payload: {
      ok: false,
      resumable: true,
      landedSha: state.landedSha,
      fastForwarded: state.fastForwarded,
      pushed: state.pushed,
      pushWarning: state.pushWarning,
      published: state.publishedLocal && !cloudIncomplete,
      publishedLocal: state.publishedLocal,
      publishedCloud: state.publishedCloud,
      publishWarning: state.publishWarning,
      cleanedWorktree: false,
      impact,
      electronPublish,
      daemonPublish,
      error: state.publishWarning ?? state.pushWarning ?? "Ship paused with pending remote steps",
    },
  };
}

function buildCompletedShipOutcome(
  state: ResumableShipState,
  cleanedWorktree: boolean,
): ShipCommandOutcome {
  const { electronPublish, daemonPublish } = buildShipSurfaceSummary(state);
  const impact = classifyPaseoImpact(state.changedFiles);
  return {
    exitCode: 0,
    payload: {
      ok: true,
      resumable: false,
      landedSha: state.landedSha,
      fastForwarded: state.fastForwarded,
      pushed: state.pushed,
      pushWarning: state.pushWarning,
      published: true,
      publishedLocal: state.publishedLocal,
      publishedCloud: state.publishedCloud,
      publishWarning: null,
      cleanedWorktree,
      impact,
      electronPublish,
      daemonPublish,
      nextAction: impact.requiresNativeRebuild
        ? "Desktop/native files changed: rebuild Paseo.app before expecting hot-swap delivery."
        : null,
    },
  };
}

export async function executeResumableShip(opts: ShipCommandOptions): Promise<ShipCommandOutcome> {
  const existingMeta = opts.slug ? await readBranchMetadata(opts.paths, opts.slug) : null;
  const initialStaged = await readStagedChannelContext(
    opts.paths,
    opts.config,
    opts.slug,
    existingMeta,
  );
  const summary =
    opts.summaryFlag ??
    initialStaged.summary ??
    existingMeta?.summary ??
    `Editable change ${opts.target}`;

  const resumed = await tryResumeExistingShip(opts);
  if (resumed.kind === "error") return resumed.outcome;

  let state: ResumableShipState;
  let activeMeta = existingMeta;
  let activeStaged = initialStaged;
  if (resumed.kind === "resumed") {
    state = resumed.state;
  } else {
    const landed = await verifyAndLandFresh(opts, existingMeta, initialStaged, summary);
    if (!landed.ok) return landed.outcome;
    state = landed.state;
    activeMeta = landed.meta;
    activeStaged = landed.staged;
  }

  await runPushPhase(opts, state);
  await runLocalPublishPhase(opts, state, activeMeta, activeStaged);
  await runCloudPublishPhase(opts, state);

  const hasSurfaces = Boolean(state.electronReleaseDigest || state.daemonReleaseDigest);
  const cloudRequired = Boolean(
    opts.wantsUpload && opts.cloudShelfUrl && opts.cloudUploadToken && hasSurfaces,
  );
  const pushIncomplete = opts.explicitPush && !state.pushed;
  const cloudIncomplete = cloudRequired && !state.publishedCloud;

  if (pushIncomplete || cloudIncomplete) {
    return buildPausedShipOutcome(state, cloudIncomplete);
  }

  const cleanedWorktree = await cleanupAfterShipComplete(opts, state);
  emitProgress(opts.progress, {
    step: "done",
    message: "Shipped cleanly.",
    pct: 100,
    slug: opts.slug ?? undefined,
  });
  return buildCompletedShipOutcome(state, cleanedWorktree);
}
