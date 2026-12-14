import { createHash, verify } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PluginPaseoApi = PluginHandlerContext["paseo"];
type PluginPaseoWorkspace = Awaited<
  ReturnType<PluginPaseoApi["workspaces"]["list"]>
>["entries"][number];
import { z } from "zod";
import {
  editableShipStateSchema,
  editableWorkspaceMetaSchema,
  type EditableJobSummary,
  type EditablePluginDiffStat,
  type EditableService,
  type EditableShipState,
  type EditableWipEntry,
  type EditableWorkspaceMeta,
} from "../shared/contracts.js";
import { resolveEditableHome, runGit } from "./cli.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,47}$/;

const configSchema = z.object({
  baseBranch: z.string().min(1).default("paseo-customizations"),
  channel: z.string().min(1).default("prod"),
});

interface EditablePluginConfig {
  initialized: boolean;
  home: string;
  repoDir: string;
  worktreesDir: string;
  baseBranch: string;
  channel: string;
}

export async function readPluginEditableConfig(
  editableHome = resolveEditableHome(),
): Promise<EditablePluginConfig> {
  const repoDir = path.join(editableHome, "repo");
  const worktreesDir = path.join(editableHome, "worktrees");
  const configPath = path.join(editableHome, "config.json");
  try {
    const raw = JSON.parse(await fs.readFile(configPath, "utf8")) as unknown;
    const parsed = configSchema.parse(raw);
    return {
      initialized: true,
      home: editableHome,
      repoDir,
      worktreesDir,
      baseBranch: parsed.baseBranch,
      channel: parsed.channel,
    };
  } catch {
    return {
      initialized: false,
      home: editableHome,
      repoDir,
      worktreesDir,
      baseBranch: "paseo-customizations",
      channel: "prod",
    };
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function verifySignedEnvelope(
  envelope: unknown,
  publicKeyPem: string,
): Record<string, unknown> | null {
  if (!envelope || typeof envelope !== "object") return null;
  const record = envelope as { payload?: unknown; signature?: unknown };
  if (
    !record.payload ||
    typeof record.payload !== "object" ||
    typeof record.signature !== "string"
  ) {
    return null;
  }
  try {
    const ok = verify(
      null,
      Buffer.from(canonicalJson(record.payload)),
      publicKeyPem,
      Buffer.from(record.signature, "base64"),
    );
    return ok ? (record.payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface VerifiedWipChannelPointers {
  uiDigest: string | null;
  daemonDigest: string | null;
  sourceSha: string | null;
  summary: string | null;
  generation: number | null;
  updatedAt: string | null;
}

interface RawSurfacePointer {
  releaseDigest?: string;
  sourceSha?: string;
  summary?: string;
  updatedAt?: string;
}

function pickPrimarySurface(
  ui: RawSurfacePointer | undefined,
  daemon: RawSurfacePointer | undefined,
): RawSurfacePointer | undefined {
  if (ui && daemon) {
    return (daemon.updatedAt ?? "") > (ui.updatedAt ?? "") ? daemon : ui;
  }
  return ui ?? daemon;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

async function readVerifiedWipChannel(
  editableHome: string,
  channel: string,
  publicKeyPem: string | null,
): Promise<VerifiedWipChannelPointers | null> {
  if (!publicKeyPem) return null;
  const filePath = path.join(
    editableHome,
    "releases",
    "electron-web",
    "channels",
    `${channel}.json`,
  );
  try {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    const payload = verifySignedEnvelope(raw, publicKeyPem);
    if (!payload) return null;
    const surfaces = payload.surfaces as Record<string, RawSurfacePointer> | undefined;
    const ui = surfaces?.["electron-web"];
    const daemon = surfaces?.daemon;
    const primary = pickPrimarySurface(ui, daemon);
    return {
      uiDigest: asStringOrNull(ui?.releaseDigest),
      daemonDigest: asStringOrNull(daemon?.releaseDigest),
      sourceSha: asStringOrNull(primary?.sourceSha),
      summary: asStringOrNull(primary?.summary),
      generation: typeof payload.generation === "number" ? payload.generation : null,
      updatedAt: asStringOrNull(primary?.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function readShipStateFile(
  editableHome: string,
  slug: string,
): Promise<EditableShipState | null> {
  const filePath = path.join(editableHome, "ship-state", `${slug}.json`);
  try {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    const parsed = editableShipStateSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function canonicalDir(dirPath: string): Promise<string> {
  try {
    return await fs.realpath(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

async function listActiveWorkspaces(paseo: PluginPaseoApi): Promise<PluginPaseoWorkspace[]> {
  const all: PluginPaseoWorkspace[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({
      page: { limit: 200, cursor },
    });
    all.push(...page.entries);
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return all;
}

async function findWorkshopProjectId(
  paseo: PluginPaseoApi,
  repoDir: string,
): Promise<string | null> {
  try {
    const target = await canonicalDir(repoDir);
    const { projects } = await paseo.projects.list();
    for (const proj of projects) {
      if ((await canonicalDir(proj.projectRootPath)) === target) {
        return proj.projectId;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function extractEditableMeta(workspace: PluginPaseoWorkspace): EditableWorkspaceMeta | null {
  const raw = workspace.metadata?.editable;
  if (!raw || typeof raw !== "object") return null;
  const parsed = editableWorkspaceMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function findWorkspaceForWip(
  paseo: PluginPaseoApi,
  input: { workspaceId?: string; slug?: string; worktreePath?: string },
): Promise<PluginPaseoWorkspace | null> {
  const workspaces = await listActiveWorkspaces(paseo);
  if (input.workspaceId) {
    const byId = workspaces.find((ws) => ws.id === input.workspaceId);
    if (byId) return byId;
  }
  const canonicalTarget = input.worktreePath ? await canonicalDir(input.worktreePath) : null;
  for (const ws of workspaces) {
    const meta = extractEditableMeta(ws);
    if (input.slug && meta?.slug === input.slug) return ws;
    if (canonicalTarget && ws.workspaceDirectory) {
      if ((await canonicalDir(ws.workspaceDirectory)) === canonicalTarget) return ws;
    }
  }
  return null;
}

export async function ensureEditableWorkspace(
  paseo: PluginPaseoApi,
  input: {
    repoDir: string;
    worktreePath: string;
    slug: string;
    metadata: EditableWorkspaceMeta;
  },
): Promise<{ workspaceId: string; created: boolean }> {
  const existing = await findWorkspaceForWip(paseo, {
    slug: input.slug,
    worktreePath: input.worktreePath,
  });
  if (existing) {
    await paseo.workspaces.ref(existing.id).setMetadata({ editable: input.metadata });
    return { workspaceId: existing.id, created: false };
  }
  const projectId = await findWorkshopProjectId(paseo, input.repoDir);
  const handle = await paseo.workspaces.create({
    source: {
      kind: "directory",
      path: input.worktreePath,
      ...(projectId ? { projectId } : {}),
    },
  });
  await handle.setMetadata({ editable: input.metadata });
  if (input.metadata.title) {
    await handle.setTitle(input.metadata.title).catch(() => undefined);
  }
  return { workspaceId: handle.id, created: true };
}

function mergeLegacyIntoWorkspaceMeta(
  current: EditableWorkspaceMeta | null,
  legacy: EditableWorkspaceMeta,
): EditableWorkspaceMeta {
  if (!current) return legacy;
  const legacyNewer = (legacy.updatedAt || "") >= (current.updatedAt || "");
  if (!legacyNewer) return current;
  return {
    ...current,
    ...legacy,
    title: current.title ?? legacy.title,
    icon: current.icon ?? legacy.icon,
    agentId: current.agentId ?? legacy.agentId,
  };
}

/**
 * One-time / incremental migration of `~/.editable-paseo/branches/<slug>.json` files
 * into real Meta-Daemon workspace `metadata.editable`, archiving legacy files under
 * `branches/.migrated/` without destroying data.
 */
async function syncLegacyBranchFilesToWorkspaces(
  paseo: PluginPaseoApi,
  cfg: EditablePluginConfig,
  workspaces: PluginPaseoWorkspace[],
): Promise<{ migratedCount: number; workspaces: PluginPaseoWorkspace[] }> {
  const branchesDir = path.join(cfg.home, "branches");
  const files = await fs.readdir(branchesDir).catch(() => [] as string[]);
  const jsonFiles = files.filter((f) => f.endsWith(".json")).sort();
  if (jsonFiles.length === 0) return { migratedCount: 0, workspaces };

  const byCanonicalDir = new Map<string, PluginPaseoWorkspace>();
  for (const ws of workspaces) {
    if (ws.workspaceDirectory) {
      byCanonicalDir.set(await canonicalDir(ws.workspaceDirectory), ws);
    }
  }

  let migratedCount = 0;
  let mutated = false;
  const migratedDir = path.join(branchesDir, ".migrated");

  for (const file of jsonFiles) {
    const filePath = path.join(branchesDir, file);
    const slug = file.slice(0, -".json".length);
    if (!SLUG_RE.test(slug)) continue;
    const worktreePath = path.join(cfg.worktreesDir, slug);
    const wtExists = await fs
      .access(worktreePath)
      .then(() => true)
      .catch(() => false);
    if (!wtExists) continue;

    try {
      const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
      const parsed = editableWorkspaceMetaSchema.safeParse(raw);
      if (!parsed.success) continue;

      const canonicalWt = await canonicalDir(worktreePath);
      const existingWs = byCanonicalDir.get(canonicalWt) ?? null;
      const existingMeta = existingWs ? extractEditableMeta(existingWs) : null;
      const merged = mergeLegacyIntoWorkspaceMeta(existingMeta, parsed.data);

      await ensureEditableWorkspace(paseo, {
        repoDir: cfg.repoDir,
        worktreePath,
        slug,
        metadata: merged,
      });
      await fs.mkdir(migratedDir, { recursive: true });
      await fs.rename(filePath, path.join(migratedDir, file)).catch(() => undefined);
      migratedCount += 1;
      mutated = true;
    } catch {
      // Leave unreadable legacy file intact rather than losing data
    }
  }

  return {
    migratedCount,
    workspaces: mutated ? await listActiveWorkspaces(paseo) : workspaces,
  };
}

interface GitWorktreeInspection {
  slug: string;
  worktreePath: string;
  branch: string;
  headSha: string;
  dirty: boolean;
  dirtySig: string;
  aheadOfMain: number;
  behindMain: number;
}

async function inspectWorktreeGit(
  repoDir: string,
  worktreePath: string,
  baseBranch: string,
  slug: string,
): Promise<GitWorktreeInspection | null> {
  try {
    const [headSha, branchName, statusOut] = await Promise.all([
      runGit(["rev-parse", "HEAD"], worktreePath),
      runGit(["symbolic-ref", "--short", "HEAD"], worktreePath).catch(() => `ed/wip/${slug}`),
      runGit(["status", "--porcelain"], worktreePath),
    ]);
    const counts = await runGit(
      ["rev-list", "--left-right", "--count", `${baseBranch}...${headSha}`],
      repoDir,
    ).catch(() => "0\t0");
    const [behindStr, aheadStr] = counts.split(/\s+/);
    const dirty = statusOut.length > 0;
    const dirtySig = dirty ? createHash("sha1").update(statusOut).digest("hex").slice(0, 12) : "";
    return {
      slug,
      worktreePath,
      branch: branchName,
      headSha,
      dirty,
      dirtySig,
      aheadOfMain: Number(aheadStr ?? 0) || 0,
      behindMain: Number(behindStr ?? 0) || 0,
    };
  } catch {
    return null;
  }
}

async function computeQuickDiffStat(
  worktreePath: string,
  baseBranch: string,
): Promise<EditablePluginDiffStat | null> {
  try {
    const mergeBase = await runGit(["merge-base", "HEAD", baseBranch], worktreePath);
    if (!mergeBase) return null;
    const out = await runGit(["diff", "--numstat", mergeBase], worktreePath);
    let additions = 0;
    let deletions = 0;
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [addStr, delStr] = line.split("\t");
      if (addStr && addStr !== "-") additions += Number(addStr) || 0;
      if (delStr && delStr !== "-") deletions += Number(delStr) || 0;
    }
    if (additions === 0 && deletions === 0) return null;
    return { additions, deletions };
  } catch {
    return null;
  }
}

function inferServices(input: {
  explicit: EditableService[];
  releaseDigest: string | null;
  daemonReleaseDigest: string | null;
  requiresDaemon: boolean;
  requiresNative: boolean;
}): EditableService[] {
  if (input.explicit.length > 0) return input.explicit;
  const services: EditableService[] = [];
  if (input.releaseDigest) services.push("ui");
  if (input.daemonReleaseDigest || input.requiresDaemon) services.push("daemon");
  if (input.requiresNative) services.push("desktop");
  return services;
}

function resolveWipStatus(input: {
  activeJob: EditableJobSummary | null;
  shipState: EditableShipState | null;
  meta: EditableWorkspaceMeta | null;
  hasChanges: boolean;
  stagedMatchesHead: boolean;
  hasAnyRelease: boolean;
}): EditableWipEntry["status"] {
  if (input.activeJob?.status === "running") {
    return input.activeJob.kind === "ship" ? "shipping" : "working";
  }
  if (input.shipState) return "failed";
  if (input.meta?.status === "failed") return "failed";
  if (
    input.hasChanges &&
    (input.stagedMatchesHead || (input.meta?.status === "ready" && input.hasAnyRelease))
  ) {
    return "ready";
  }
  if (input.hasChanges) return "draft";
  return "idle";
}

function pickFirstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const v of values) {
    if (v) return v;
  }
  return null;
}

function computeStagedReleaseInfo(input: {
  hasChanges: boolean;
  info: GitWorktreeInspection;
  meta: EditableWorkspaceMeta | null;
  channelPtr: VerifiedWipChannelPointers | null;
}) {
  const { hasChanges, info, meta, channelPtr } = input;
  const releaseDigest = hasChanges
    ? pickFirstNonEmpty(channelPtr?.uiDigest, meta?.releaseDigest)
    : null;
  const daemonReleaseDigest = hasChanges
    ? pickFirstNonEmpty(channelPtr?.daemonDigest, meta?.daemonReleaseDigest)
    : null;
  const releaseSha = pickFirstNonEmpty(channelPtr?.sourceSha, meta?.sourceSha);
  const requiresDaemon = Boolean(meta?.requiresDaemon || daemonReleaseDigest);
  const requiresNative = Boolean(meta?.requiresNative);
  const hasAnyRelease = Boolean(releaseDigest || daemonReleaseDigest);
  const matchesDigest = hasAnyRelease && releaseSha === info.headSha;
  // Native-only stages intentionally have no hot-swappable release.
  const matchesMetadata =
    !hasAnyRelease && meta?.status === "ready" && meta.sourceSha === info.headSha;
  const stagedMatchesHead = hasChanges && !info.dirty && (matchesDigest || matchesMetadata);
  return {
    releaseDigest,
    daemonReleaseDigest,
    requiresDaemon,
    requiresNative,
    hasAnyRelease,
    stagedMatchesHead,
  };
}

function resolveWipGeneration(
  hasChanges: boolean,
  channelPtr: VerifiedWipChannelPointers | null,
  meta: EditableWorkspaceMeta | null,
): number | null {
  if (!hasChanges) return null;
  return channelPtr?.generation ?? meta?.generation ?? null;
}

function buildWipIdentityFields(
  info: GitWorktreeInspection,
  workspace: PluginPaseoWorkspace | null,
  meta: EditableWorkspaceMeta | null,
) {
  return {
    workspaceId: workspace?.id ?? null,
    slug: info.slug,
    branch: info.branch,
    channel: meta?.channel ?? `wip-${info.slug}`,
    worktreePath: info.worktreePath,
    title: pickFirstNonEmpty(meta?.title, workspace?.title),
    icon: meta?.icon ?? null,
    agentId: meta?.agentId ?? null,
  };
}

function buildWipEntry(input: {
  info: GitWorktreeInspection;
  workspace: PluginPaseoWorkspace | null;
  meta: EditableWorkspaceMeta | null;
  channelPtr: VerifiedWipChannelPointers | null;
  shipState: EditableShipState | null;
  diffStat: EditablePluginDiffStat | null;
  activeJob: EditableJobSummary | null;
}): EditableWipEntry {
  const { info, workspace, meta, channelPtr, shipState, diffStat, activeJob } = input;
  const hasChanges = info.aheadOfMain > 0 || info.dirty || Boolean(shipState);
  const rel = computeStagedReleaseInfo({ hasChanges, info, meta, channelPtr });
  const status = resolveWipStatus({
    activeJob,
    shipState,
    meta,
    hasChanges,
    stagedMatchesHead: rel.stagedMatchesHead,
    hasAnyRelease: rel.hasAnyRelease,
  });
  const errorText = pickFirstNonEmpty(
    shipState?.publishWarning,
    shipState?.pushWarning,
    meta?.error,
    activeJob?.error,
  );
  const services = hasChanges
    ? inferServices({
        explicit: meta?.services ?? [],
        releaseDigest: rel.releaseDigest,
        daemonReleaseDigest: rel.daemonReleaseDigest,
        requiresDaemon: rel.requiresDaemon,
        requiresNative: rel.requiresNative,
      })
    : [];

  return {
    ...buildWipIdentityFields(info, workspace, meta),
    status,
    summary: pickFirstNonEmpty(channelPtr?.summary, meta?.summary),
    diffStat: hasChanges ? diffStat : null,
    releaseDigest: rel.releaseDigest,
    daemonReleaseDigest: rel.daemonReleaseDigest,
    services,
    generation: resolveWipGeneration(hasChanges, channelPtr, meta),
    sourceSha: info.headSha,
    headSha: info.headSha,
    dirty: info.dirty,
    hasChanges,
    aheadOfMain: info.aheadOfMain,
    behindMain: info.behindMain,
    canFastForward: hasChanges && info.behindMain === 0 && !info.dirty && rel.stagedMatchesHead,
    requiresDaemon: rel.requiresDaemon,
    requiresNative: rel.requiresNative,
    error: errorText,
    updatedAt: pickFirstNonEmpty(channelPtr?.updatedAt, meta?.updatedAt),
    shipState,
    activeJob,
  };
}

export async function listEditableWips(
  paseo: PluginPaseoApi,
  activeJobsBySlug: Map<string, EditableJobSummary>,
  editableHome = resolveEditableHome(),
): Promise<{
  initialized: boolean;
  baseBranch: string;
  channel: string;
  repoDir: string;
  wips: EditableWipEntry[];
  migratedCount: number;
}> {
  const cfg = await readPluginEditableConfig(editableHome);
  if (!cfg.initialized) {
    return {
      initialized: false,
      baseBranch: cfg.baseBranch,
      channel: cfg.channel,
      repoDir: cfg.repoDir,
      wips: [],
      migratedCount: 0,
    };
  }

  const initialWorkspaces = await listActiveWorkspaces(paseo);
  const { migratedCount, workspaces } = await syncLegacyBranchFilesToWorkspaces(
    paseo,
    cfg,
    initialWorkspaces,
  );

  const publicKeyPem = await fs
    .readFile(path.join(cfg.home, "keys", "signing.public.pem"), "utf8")
    .catch(() => null);

  const wsByCanonicalDir = new Map<string, PluginPaseoWorkspace>();
  for (const ws of workspaces) {
    if (ws.workspaceDirectory) {
      wsByCanonicalDir.set(await canonicalDir(ws.workspaceDirectory), ws);
    }
  }

  const wtEntries = await fs
    .readdir(cfg.worktreesDir, { withFileTypes: true })
    .catch(() => [] as { isDirectory: () => boolean; name: string }[]);
  const slugs = wtEntries
    .filter((entry) => entry.isDirectory() && SLUG_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  const wips = (
    await Promise.all(
      slugs.map(async (slug) => {
        const worktreePath = path.join(cfg.worktreesDir, slug);
        const info = await inspectWorktreeGit(cfg.repoDir, worktreePath, cfg.baseBranch, slug);
        if (!info) return null;
        const canonicalWt = await canonicalDir(worktreePath);
        const workspace = wsByCanonicalDir.get(canonicalWt) ?? null;
        const meta = workspace ? extractEditableMeta(workspace) : null;
        const channel = meta?.channel ?? `wip-${slug}`;
        const [channelPtr, shipState, diffStat] = await Promise.all([
          readVerifiedWipChannel(cfg.home, channel, publicKeyPem),
          readShipStateFile(cfg.home, slug),
          info.aheadOfMain > 0 || info.dirty
            ? computeQuickDiffStat(worktreePath, cfg.baseBranch)
            : Promise.resolve(null),
        ]);
        const hasChanges = info.aheadOfMain > 0 || info.dirty || Boolean(shipState);
        if (!hasChanges && !meta && !workspace) return null;
        return buildWipEntry({
          info,
          workspace,
          meta,
          channelPtr,
          shipState,
          diffStat,
          activeJob: activeJobsBySlug.get(slug) ?? null,
        });
      }),
    )
  ).filter((entry): entry is EditableWipEntry => entry !== null);

  wips.sort(
    (a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.slug.localeCompare(b.slug),
  );

  return {
    initialized: true,
    baseBranch: cfg.baseBranch,
    channel: cfg.channel,
    repoDir: cfg.repoDir,
    wips,
    migratedCount,
  };
}
