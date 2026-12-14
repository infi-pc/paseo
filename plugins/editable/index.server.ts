import fs from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  editableJobListRpc,
  editableJobStartRpc,
  editableJobWatchSub,
  editableStatusRpc,
  editableUpstreamRpc,
  editableWipCreateRpc,
  editableWipDiscardRpc,
  editableWipUpdateMetaRpc,
  editableWipsListRpc,
  type EditableWorkspaceMeta,
} from "./shared/contracts.js";
import { resolveEditableHome, resolvePinnedEditableCli, runEditableCli } from "./server/cli.js";
import { EditableJobManager } from "./server/jobs.js";
import {
  ensureEditableWorkspace,
  extractEditableMeta,
  findWorkspaceForWip,
  listEditableWips,
  type PluginPaseoApi,
  readPluginEditableConfig,
} from "./server/workspaces.js";

import { createUpstreamHandler, verifyUpstreamShip } from "./server/upstream.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,47}$/;

function defaultWorkspaceMeta(input: {
  slug: string;
  branch: string;
  sourceSha: string;
  title?: string;
  icon?: string;
  summary?: string;
  agentId?: string;
}): EditableWorkspaceMeta {
  return {
    schemaVersion: 1,
    slug: input.slug,
    branch: input.branch,
    channel: `wip-${input.slug}`,
    title: input.title?.trim().slice(0, 120) || null,
    icon: input.icon?.trim().slice(0, 32) || null,
    status: "working",
    summary: input.summary ?? "",
    releaseDigest: null,
    daemonReleaseDigest: null,
    services: [],
    sourceSha: input.sourceSha,
    generation: null,
    uploadedToCloud: false,
    requiresDaemon: false,
    requiresNative: false,
    agentId: input.agentId ?? null,
    error: null,
    updatedAt: new Date().toISOString(),
  };
}

function mergeCreateMetadata(
  existingMeta: EditableWorkspaceMeta | null,
  input: {
    slug: string;
    branch: string;
    baseSha: string;
    title?: string;
    icon?: string;
    summary?: string;
    agentId?: string;
  },
): EditableWorkspaceMeta {
  if (!existingMeta) {
    return defaultWorkspaceMeta({
      slug: input.slug,
      branch: input.branch,
      sourceSha: input.baseSha,
      title: input.title,
      icon: input.icon,
      summary: input.summary,
      agentId: input.agentId,
    });
  }
  return {
    ...existingMeta,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.title ? { title: input.title.trim().slice(0, 120) || null } : {}),
    ...(input.icon ? { icon: input.icon.trim().slice(0, 32) || null } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    updatedAt: new Date().toISOString(),
  };
}

async function ensureWipWorktreeOnDisk(input: {
  editableHome: string;
  worktreePath: string;
  slug: string;
  summary?: string;
  agentId?: string;
}): Promise<{ ok: true; branch: string; baseSha: string } | { ok: false; error: string }> {
  const exists = await fs
    .access(input.worktreePath)
    .then(() => true)
    .catch(() => false);
  if (exists) {
    return { ok: true, branch: `ed/wip/${input.slug}`, baseSha: "" };
  }
  const args = ["wip", "create", input.slug];
  if (input.summary) args.push("--summary", input.summary.slice(0, 120));
  if (input.agentId) args.push("--agent-id", input.agentId);
  args.push("--json");
  const res = await runEditableCli({ args, editableHome: input.editableHome });
  if (res.code !== 0) {
    const jsonErr = typeof res.json?.error === "string" ? res.json.error : null;
    return {
      ok: false,
      error: jsonErr ?? (res.stderr.trim() || `Failed to create worktree ${input.slug}`),
    };
  }
  return {
    ok: true,
    branch: typeof res.json?.branch === "string" ? res.json.branch : `ed/wip/${input.slug}`,
    baseSha: typeof res.json?.baseSha === "string" ? res.json.baseSha : "",
  };
}

async function createWip(
  input: { slug: string; title?: string; icon?: string; summary?: string; agentId?: string },
  paseo: PluginPaseoApi,
) {
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid branch slug: ${input.slug}` };
  }
  const editableHome = resolveEditableHome();
  const cfg = await readPluginEditableConfig(editableHome);
  if (!cfg.initialized) {
    return { ok: false, error: "Editable home is not initialized" };
  }

  const worktreePath = path.join(cfg.worktreesDir, slug);
  const createdWt = await ensureWipWorktreeOnDisk({
    editableHome,
    worktreePath,
    slug,
    summary: input.summary,
    agentId: input.agentId,
  });
  if (!createdWt.ok) {
    return { ok: false, error: createdWt.error };
  }

  const existingWs = await findWorkspaceForWip(paseo, { slug, worktreePath });
  const existingMeta = existingWs ? extractEditableMeta(existingWs) : null;
  const metadata = mergeCreateMetadata(existingMeta, {
    slug,
    branch: createdWt.branch,
    baseSha: createdWt.baseSha,
    title: input.title,
    icon: input.icon,
    summary: input.summary,
    agentId: input.agentId,
  });

  const { workspaceId } = await ensureEditableWorkspace(paseo, {
    repoDir: cfg.repoDir,
    worktreePath,
    slug,
    metadata,
  });
  // Retire the legacy JSON file written by standalone `paseo-ed wip create` now that Meta workspace owns it.
  await fs
    .rm(path.join(cfg.home, "branches", `${slug}.json`), { force: true })
    .catch(() => undefined);

  return { ok: true, slug, branch: createdWt.branch, worktreePath, workspaceId, metadata };
}
export default function contribute(server: PluginServerContext) {
  const jobs = new EditableJobManager();

  server.handle(editableStatusRpc, async () => {
    const editableHome = resolveEditableHome();
    const [cfg, cliPath] = await Promise.all([
      readPluginEditableConfig(editableHome),
      resolvePinnedEditableCli(),
    ]);
    return {
      initialized: cfg.initialized,
      home: cfg.home,
      repoDir: cfg.repoDir,
      baseBranch: cfg.baseBranch,
      channel: cfg.channel,
      cliPath,
      activeJobs: jobs.listJobs().filter((j) => j.status === "running"),
    };
  });

  server.handle(editableWipsListRpc, async (_input, context) => {
    return listEditableWips(context.paseo, jobs.activeJobsBySlug());
  });

  server.handle(editableWipCreateRpc, (input, context) => createWip(input, context.paseo));
  const upstream = createUpstreamHandler(createWip);
  server.handle(editableUpstreamRpc, (input, context) => upstream(input.action, context.paseo));

  server.handle(editableWipUpdateMetaRpc, async (input, context) => {
    const slug = input.slug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      return { ok: false, error: `Invalid branch slug: ${input.slug}` };
    }
    const cfg = await readPluginEditableConfig();
    const worktreePath = path.join(cfg.worktreesDir, slug);
    const ws = await findWorkspaceForWip(context.paseo, {
      workspaceId: input.workspaceId,
      slug,
      worktreePath,
    });
    if (!ws) {
      return { ok: false, error: `Workspace not found for WIP ${slug}` };
    }
    const prev =
      extractEditableMeta(ws) ??
      defaultWorkspaceMeta({ slug, branch: `ed/wip/${slug}`, sourceSha: "" });
    const next: EditableWorkspaceMeta = {
      ...prev,
      ...(input.patch.title !== undefined
        ? { title: input.patch.title?.trim().slice(0, 120) || null }
        : {}),
      ...(input.patch.icon !== undefined
        ? { icon: input.patch.icon?.trim().slice(0, 32) || null }
        : {}),
      ...(input.patch.agentId !== undefined ? { agentId: input.patch.agentId } : {}),
      ...(input.patch.summary !== undefined ? { summary: input.patch.summary } : {}),
      ...(input.patch.status !== undefined ? { status: input.patch.status } : {}),
      ...(input.patch.error !== undefined ? { error: input.patch.error } : {}),
      updatedAt: new Date().toISOString(),
    };
    const handle = context.paseo.workspaces.ref(ws.id);
    await handle.setMetadata({ editable: next });
    if (input.patch.title !== undefined && next.title) {
      await handle.setTitle(next.title).catch(() => undefined);
    }
    return { ok: true, workspaceId: ws.id };
  });

  server.handle(editableWipDiscardRpc, async (input, context) => {
    const slug = input.slug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      return { ok: false, error: `Invalid branch slug: ${input.slug}` };
    }
    const editableHome = resolveEditableHome();
    const cfg = await readPluginEditableConfig(editableHome);
    const worktreePath = path.join(cfg.worktreesDir, slug);
    const ws = await findWorkspaceForWip(context.paseo, {
      workspaceId: input.workspaceId,
      slug,
      worktreePath,
    });
    const meta = ws ? extractEditableMeta(ws) : null;

    const res = await runEditableCli({
      args: ["wip", "rm", slug, "--delete-branch", "--upload", "--json"],
      editableHome,
    });
    if (res.code !== 0) {
      return {
        ok: false,
        error: res.stderr.trim() || `Failed to discard worktree ${slug}`,
      };
    }

    await fs
      .rm(path.join(editableHome, "releases", "electron-web", "channels", `wip-${slug}.json`), {
        force: true,
      })
      .catch(() => undefined);

    if (input.archiveAgent && meta?.agentId) {
      await context.paseo.agents
        .ref(meta.agentId)
        .archive()
        .catch(() => undefined);
    }
    let archivedWorkspaceId: string | null = null;
    if (ws) {
      await context.paseo.workspaces
        .ref(ws.id)
        .setMetadata({ editable: null })
        .catch(() => undefined);
      await context.paseo.workspaces.archive(ws.id).catch(() => undefined);
      archivedWorkspaceId = ws.id;
    }
    return { ok: true, removed: slug, archivedWorkspaceId };
  });

  server.handle(editableJobStartRpc, async (input, context) => {
    try {
      if (input.kind === "ship" && input.slug)
        await verifyUpstreamShip(input.slug, input.expectSha);
      const started = jobs.startJob(input, context.paseo);
      return {
        ok: true,
        jobId: started.jobId,
        kind: input.kind,
        slug: input.slug ?? null,
        startedAt: started.startedAt,
      };
    } catch (err) {
      return {
        ok: false,
        kind: input.kind,
        slug: input.slug ?? null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  server.handle(editableJobListRpc, () => ({
    jobs: jobs.listJobs(),
  }));

  server.handle(editableJobWatchSub, async (input, context) => {
    await jobs.watchJob(input.jobId, context);
  });

  return () => {
    jobs.dispose();
  };
}
