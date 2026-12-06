import fs from "node:fs/promises";
import path from "node:path";
import {
  readDeviceState,
  resolveSurfaceReleasesDir,
  type EditableHomePaths,
} from "@getpaseo/editable-core";

const DIGEST_DIR_RE = /^[a-f0-9]{64}$/;
const STALE_STAGING_PREFIXES = ["electron-", "daemon-", "ed-", "rebuild-"] as const;
const DEFAULT_KEEP_RELEASES = 5;
const DEFAULT_STAGING_MAX_AGE_MS = 60 * 60 * 1000;

type GcSurface = "electron-web" | "daemon";

interface GcReleaseEntry {
  surface: GcSurface;
  digest: string;
  path: string;
  bytes: number;
  createdAtMs: number;
  reasons: string[];
}

interface GcStagingEntry {
  name: string;
  path: string;
  bytes: number;
  mtimeMs: number;
  reason: string;
}

interface EditableGcOptions {
  paths: EditableHomePaths;
  dryRun?: boolean;
  keep?: number;
  includeApps?: boolean;
  stagingMaxAgeMs?: number;
  nowMs?: number;
}

interface EditableGcResult {
  ok: true;
  dryRun: boolean;
  keep: number;
  includeApps: boolean;
  keptReleases: GcReleaseEntry[];
  removedReleases: GcReleaseEntry[];
  keptStaging: GcStagingEntry[];
  removedStaging: GcStagingEntry[];
  bytesFreed: number;
  bytesKept: number;
}

interface ProtectedDigests {
  "electron-web": Map<string, Set<string>>;
  daemon: Map<string, Set<string>>;
}

function addProtected(
  map: ProtectedDigests,
  surface: GcSurface,
  digest: unknown,
  reason: string,
): void {
  if (typeof digest !== "string" || !DIGEST_DIR_RE.test(digest)) return;
  let reasons = map[surface].get(digest);
  if (!reasons) {
    reasons = new Set<string>();
    map[surface].set(digest, reasons);
  }
  reasons.add(reason);
}

async function readJsonSafe(filePath: string): Promise<unknown | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function extractChannelPointers(
  raw: unknown,
  label: string,
  protectedDigests: ProtectedDigests,
): void {
  if (!raw || typeof raw !== "object") return;
  const obj = raw as Record<string, unknown>;
  const payload =
    obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : obj;

  if (payload.surfaces && typeof payload.surfaces === "object") {
    const surfaces = payload.surfaces as Record<string, unknown>;
    const electron = surfaces["electron-web"] as Record<string, unknown> | undefined;
    const daemon = surfaces.daemon as Record<string, unknown> | undefined;
    addProtected(protectedDigests, "electron-web", electron?.releaseDigest, `channel:${label}`);
    addProtected(protectedDigests, "daemon", daemon?.releaseDigest, `channel:${label}`);
  }

  if (Array.isArray(payload.branches)) {
    for (const entry of payload.branches) {
      if (!entry || typeof entry !== "object") continue;
      const branch = entry as Record<string, unknown>;
      const slug = typeof branch.slug === "string" ? branch.slug : "wip";
      addProtected(protectedDigests, "electron-web", branch.releaseDigest, `wip-index:${slug}`);
      addProtected(protectedDigests, "daemon", branch.daemonReleaseDigest, `wip-index:${slug}`);
    }
  }
}

async function collectJsonDirDigests(
  dirPath: string,
  kind: "channel" | "branch" | "ship-state",
  protectedDigests: ProtectedDigests,
): Promise<void> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const raw = await readJsonSafe(path.join(dirPath, entry.name));
    if (!raw || typeof raw !== "object") continue;
    const label = entry.name.replace(/\.json$/, "");
    if (kind === "channel") {
      extractChannelPointers(raw, label, protectedDigests);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    addProtected(protectedDigests, "electron-web", obj.releaseDigest, `${kind}:${label}`);
    addProtected(protectedDigests, "electron-web", obj.electronReleaseDigest, `${kind}:${label}`);
    addProtected(protectedDigests, "daemon", obj.daemonReleaseDigest, `${kind}:${label}`);
  }
}

async function collectProtectedDigests(paths: EditableHomePaths): Promise<ProtectedDigests> {
  const protectedDigests: ProtectedDigests = {
    "electron-web": new Map(),
    daemon: new Map(),
  };

  // Fail closed if device-state.json exists but is corrupt or incompatible.
  const deviceState = await readDeviceState(paths.deviceStatePath);
  addProtected(protectedDigests, "electron-web", deviceState.activeDigest, "device:active");
  addProtected(
    protectedDigests,
    "electron-web",
    deviceState.lastKnownGoodDigest,
    "device:lastKnownGood",
  );
  addProtected(protectedDigests, "daemon", deviceState.activeDaemonDigest, "device:activeDaemon");
  addProtected(
    protectedDigests,
    "daemon",
    deviceState.lastKnownGoodDaemonDigest,
    "device:lastKnownGoodDaemon",
  );

  const defaultChannelRaw = await readJsonSafe(paths.electronChannelPath);
  extractChannelPointers(defaultChannelRaw, "default", protectedDigests);

  await Promise.all([
    collectJsonDirDigests(paths.electronChannelsDir, "channel", protectedDigests),
    collectJsonDirDigests(paths.branchesDir, "branch", protectedDigests),
    collectJsonDirDigests(path.join(paths.home, "ship-state"), "ship-state", protectedDigests),
  ]);

  return protectedDigests;
}

async function computePathBytes(targetPath: string): Promise<number> {
  let stat;
  try {
    stat = await fs.lstat(targetPath);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;

  const entries = await fs.readdir(targetPath, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    const childPath = path.join(targetPath, entry.name);
    if (entry.isSymbolicLink()) {
      const linkStat = await fs.lstat(childPath).catch(() => null);
      total += linkStat?.size ?? 0;
    } else if (entry.isDirectory()) {
      total += await computePathBytes(childPath);
    } else {
      const fileStat = await fs.lstat(childPath).catch(() => null);
      total += fileStat?.size ?? 0;
    }
  }
  return total;
}

async function readReleaseCreatedAtMs(
  releaseDir: string,
  fallbackMtimeMs: number,
): Promise<number> {
  const manifestRaw = await readJsonSafe(path.join(releaseDir, "manifest.json"));
  if (!manifestRaw || typeof manifestRaw !== "object") return fallbackMtimeMs;
  const obj = manifestRaw as Record<string, unknown>;
  const payload =
    obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : obj;
  if (typeof payload.createdAt === "string") {
    const parsed = Date.parse(payload.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMtimeMs;
}

async function gcSurfaceReleases(input: {
  paths: EditableHomePaths;
  surface: GcSurface;
  keep: number;
  dryRun: boolean;
  protectedMap: Map<string, Set<string>>;
}): Promise<{ kept: GcReleaseEntry[]; removed: GcReleaseEntry[] }> {
  const surfaceDir = resolveSurfaceReleasesDir(input.paths, input.surface);
  const dirEntries = await fs.readdir(surfaceDir, { withFileTypes: true }).catch(() => []);

  const candidates: Array<{ digest: string; fullPath: string; createdAtMs: number }> = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory() || !DIGEST_DIR_RE.test(entry.name)) continue;
    const fullPath = path.join(surfaceDir, entry.name);
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (!stat) continue;
    const createdAtMs = await readReleaseCreatedAtMs(fullPath, stat.mtimeMs);
    candidates.push({ digest: entry.name, fullPath, createdAtMs });
  }

  candidates.sort((a, b) => b.createdAtMs - a.createdAtMs);

  const kept: GcReleaseEntry[] = [];
  const removed: GcReleaseEntry[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const reasons = new Set<string>(input.protectedMap.get(candidate.digest) ?? []);
    if (i < input.keep) {
      reasons.add(`recent:${i + 1}/${input.keep}`);
    }
    const bytes = await computePathBytes(candidate.fullPath);
    const record: GcReleaseEntry = {
      surface: input.surface,
      digest: candidate.digest,
      path: candidate.fullPath,
      bytes,
      createdAtMs: candidate.createdAtMs,
      reasons: Array.from(reasons).sort(),
    };
    if (record.reasons.length > 0) {
      kept.push(record);
    } else {
      if (!input.dryRun) {
        await fs.rm(candidate.fullPath, { recursive: true, force: true });
      }
      removed.push(record);
    }
  }

  return { kept, removed };
}

function isManagedStagingTempName(name: string): boolean {
  return STALE_STAGING_PREFIXES.some((prefix) => name.startsWith(prefix));
}

async function gcStagingDirectory(input: {
  paths: EditableHomePaths;
  dryRun: boolean;
  keep: number;
  includeApps: boolean;
  stagingMaxAgeMs: number;
  nowMs: number;
}): Promise<{ kept: GcStagingEntry[]; removed: GcStagingEntry[] }> {
  const stagingDir = path.join(input.paths.home, "staging");
  const entries = await fs.readdir(stagingDir, { withFileTypes: true }).catch(() => []);
  const kept: GcStagingEntry[] = [];
  const removed: GcStagingEntry[] = [];

  const appEntries: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

  for (const entry of entries) {
    const fullPath = path.join(stagingDir, entry.name);
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (!stat) continue;

    if (entry.name.endsWith(".app")) {
      appEntries.push({ name: entry.name, fullPath, mtimeMs: stat.mtimeMs });
      continue;
    }

    const bytes = await computePathBytes(fullPath);
    const ageMs = input.nowMs - stat.mtimeMs;
    if (isManagedStagingTempName(entry.name) && ageMs >= input.stagingMaxAgeMs) {
      if (!input.dryRun) {
        await fs.rm(fullPath, { recursive: true, force: true });
      }
      removed.push({
        name: entry.name,
        path: fullPath,
        bytes,
        mtimeMs: stat.mtimeMs,
        reason: "stale-temp-staging",
      });
    } else {
      kept.push({
        name: entry.name,
        path: fullPath,
        bytes,
        mtimeMs: stat.mtimeMs,
        reason: isManagedStagingTempName(entry.name) ? "recent-temp-staging" : "unmanaged-staging",
      });
    }
  }

  appEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = 0; i < appEntries.length; i++) {
    const app = appEntries[i]!;
    const bytes = await computePathBytes(app.fullPath);
    const ageMs = input.nowMs - app.mtimeMs;
    const preserveLatest = input.keep > 0 && i === 0;
    const shouldRemove = input.includeApps && !preserveLatest && ageMs >= input.stagingMaxAgeMs;
    if (shouldRemove) {
      if (!input.dryRun) {
        await fs.rm(app.fullPath, { recursive: true, force: true });
      }
      removed.push({
        name: app.name,
        path: app.fullPath,
        bytes,
        mtimeMs: app.mtimeMs,
        reason: "stale-staged-app",
      });
    } else {
      kept.push({
        name: app.name,
        path: app.fullPath,
        bytes,
        mtimeMs: app.mtimeMs,
        reason: input.includeApps ? "latest-staged-app" : "staged-app-preserved",
      });
    }
  }

  return { kept, removed };
}

/**
 * Garbage-collects unreferenced releases under `~/.editable-paseo/releases/` and stale staging
 * directories while strictly preserving `active*`, `lastKnownGood*`, all signed channel pointers,
 * in-flight `ship-state` artifacts, and the newest `keep` releases per surface.
 */
export async function runEditableGc(options: EditableGcOptions): Promise<EditableGcResult> {
  const dryRun = options.dryRun === true;
  const keep =
    typeof options.keep === "number" && Number.isInteger(options.keep) && options.keep >= 0
      ? options.keep
      : DEFAULT_KEEP_RELEASES;
  const includeApps = options.includeApps === true;
  const stagingMaxAgeMs = options.stagingMaxAgeMs ?? DEFAULT_STAGING_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();

  const protectedDigests = await collectProtectedDigests(options.paths);
  const [electronRes, daemonRes, stagingRes] = await Promise.all([
    gcSurfaceReleases({
      paths: options.paths,
      surface: "electron-web",
      keep,
      dryRun,
      protectedMap: protectedDigests["electron-web"],
    }),
    gcSurfaceReleases({
      paths: options.paths,
      surface: "daemon",
      keep,
      dryRun,
      protectedMap: protectedDigests.daemon,
    }),
    gcStagingDirectory({
      paths: options.paths,
      dryRun,
      keep,
      includeApps,
      stagingMaxAgeMs,
      nowMs,
    }),
  ]);

  const keptReleases = [...electronRes.kept, ...daemonRes.kept];
  const removedReleases = [...electronRes.removed, ...daemonRes.removed];
  const bytesFreed =
    removedReleases.reduce((acc, r) => acc + r.bytes, 0) +
    stagingRes.removed.reduce((acc, s) => acc + s.bytes, 0);
  const bytesKept =
    keptReleases.reduce((acc, r) => acc + r.bytes, 0) +
    stagingRes.kept.reduce((acc, s) => acc + s.bytes, 0);

  return {
    ok: true,
    dryRun,
    keep,
    includeApps,
    keptReleases,
    removedReleases,
    keptStaging: stagingRes.kept,
    removedStaging: stagingRes.removed,
    bytesFreed,
    bytesKept,
  };
}
