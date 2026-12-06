import { randomUUID } from "node:crypto";
import path from "node:path";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type {
  EditableJobEvent,
  EditableJobKind,
  EditableJobSummary,
  EditableService,
  EditableWorkspaceMeta,
} from "../shared/contracts.js";
import { resolveEditableHome, runEditableCli } from "./cli.js";
import {
  extractEditableMeta,
  findWorkspaceForWip,
  readPluginEditableConfig,
  type PluginPaseoApi,
} from "./workspaces.js";

const MAX_RETAINED_JOBS = 30;

interface StartJobInput {
  kind: EditableJobKind;
  slug?: string;
  workspaceId?: string;
  summary?: string;
  expectSha?: string;
  expectUiDigest?: string;
  expectDaemonDigest?: string;
  upload?: boolean;
  push?: boolean;
  skipVerify?: boolean;
  skipExport?: boolean;
}

interface TrackedJob {
  summary: EditableJobSummary;
  events: EditableJobEvent[];
  listeners: Set<(event: EditableJobEvent) => void>;
  abortController: AbortController;
}

function buildShipCliArgs(input: StartJobInput): string[] {
  if (!input.slug) throw new Error("ship job requires slug");
  const args = ["ship", input.slug];
  const pairs: Array<[string, string | undefined]> = [
    ["--summary", input.summary],
    ["--expect-sha", input.expectSha],
    ["--expect-ui-digest", input.expectUiDigest],
    ["--expect-daemon-digest", input.expectDaemonDigest],
  ];
  for (const [flag, val] of pairs) {
    if (val) args.push(flag, val);
  }
  if (input.upload) args.push("--upload");
  if (input.push) args.push("--push");
  if (input.skipVerify) args.push("--skip-verify");
  if (input.skipExport) args.push("--skip-export");
  args.push("--progress", "--json");
  return args;
}

function buildCliArgs(input: StartJobInput): string[] {
  if (input.kind === "verify") {
    if (!input.slug) throw new Error("verify job requires slug");
    return ["verify", input.slug, "--progress", "--json"];
  }
  if (input.kind === "stage") {
    if (!input.slug) throw new Error("stage job requires slug");
    const args = ["stage", input.slug, "--summary", input.summary || `Stage ${input.slug}`];
    if (input.upload) args.push("--upload");
    if (input.skipVerify) args.push("--skip-verify");
    if (input.skipExport) args.push("--skip-export");
    args.push("--progress", "--json");
    return args;
  }
  if (input.kind === "ship") return buildShipCliArgs(input);
  if (input.kind === "sync") return ["sync", "--json"];
  return ["git-sync", "--json"];
}

function parseServices(raw: unknown): EditableService[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (s): s is EditableService => s === "ui" || s === "daemon" || s === "desktop" || s === "ios",
  );
}

function resolveStagedDigest(
  publishedDigest: unknown,
  succeeded: boolean,
  previous: string | null | undefined,
): string | null {
  if (typeof publishedDigest === "string") return publishedDigest;
  if (succeeded) return null;
  return previous ?? null;
}

function resolveResultError(
  succeeded: boolean,
  errorField: unknown,
  fallback: string,
): string | null {
  if (succeeded) return null;
  return typeof errorField === "string" ? errorField : fallback;
}

interface StagePublishSurface {
  releaseDigest?: string;
  generation?: number;
  uploadedToCloud?: boolean;
}

function buildBaseStageMeta(
  slug: string,
  prev: EditableWorkspaceMeta | null,
  wsTitle: string | null | undefined,
) {
  return {
    schemaVersion: 1 as const,
    slug,
    branch: prev?.branch ?? `ed/wip/${slug}`,
    channel: prev?.channel ?? `wip-${slug}`,
    title: prev?.title ?? wsTitle ?? null,
    icon: prev?.icon ?? null,
    agentId: prev?.agentId ?? null,
  };
}

interface StageImpactSummary {
  services?: unknown;
  requiresDaemonRelease?: boolean;
  requiresNativeRebuild?: boolean;
}

function extractStageImpactFields(
  impact: StageImpactSummary | undefined,
  prev: EditableWorkspaceMeta | null,
) {
  return {
    services: parseServices(impact?.services ?? prev?.services),
    requiresDaemon: Boolean(impact?.requiresDaemonRelease ?? prev?.requiresDaemon),
    requiresNative: Boolean(impact?.requiresNativeRebuild ?? prev?.requiresNative),
  };
}

function extractStagePublishFields(
  electron: StagePublishSurface | null | undefined,
  daemon: StagePublishSurface | null | undefined,
  prev: EditableWorkspaceMeta | null,
  succeeded: boolean,
) {
  return {
    releaseDigest: resolveStagedDigest(electron?.releaseDigest, succeeded, prev?.releaseDigest),
    daemonReleaseDigest: resolveStagedDigest(
      daemon?.releaseDigest,
      succeeded,
      prev?.daemonReleaseDigest,
    ),
    generation: electron?.generation ?? daemon?.generation ?? prev?.generation ?? null,
    uploadedToCloud: Boolean(electron?.uploadedToCloud || daemon?.uploadedToCloud),
  };
}

function buildNextStageMeta(input: {
  slug: string;
  summary?: string;
  wsTitle: string | null | undefined;
  prev: EditableWorkspaceMeta | null;
  result: Record<string, unknown>;
}): EditableWorkspaceMeta {
  const { slug, prev, result } = input;
  const succeeded = result.ok === true;
  const electron = result.electronPublish as StagePublishSurface | null | undefined;
  const daemon = result.daemonPublish as StagePublishSurface | null | undefined;
  const impact = result.impact as StageImpactSummary | undefined;
  const sourceSha =
    typeof result.sourceSha === "string" ? result.sourceSha : (prev?.sourceSha ?? "");
  return {
    ...buildBaseStageMeta(slug, prev, input.wsTitle),
    ...extractStagePublishFields(electron, daemon, prev, succeeded),
    ...extractStageImpactFields(impact, prev),
    status: succeeded ? "ready" : "failed",
    summary: input.summary ?? prev?.summary ?? "",
    sourceSha,
    error: resolveResultError(succeeded, result.error, "Stage failed"),
    updatedAt: new Date().toISOString(),
  };
}

async function syncWorkspaceAfterStage(
  paseo: PluginPaseoApi,
  input: StartJobInput,
  result: Record<string, unknown>,
  editableHome: string,
): Promise<void> {
  if (!input.slug) return;
  const cfg = await readPluginEditableConfig(editableHome);
  const ws = await findWorkspaceForWip(paseo, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    worktreePath: path.join(cfg.worktreesDir, input.slug),
  });
  if (!ws) return;
  const next = buildNextStageMeta({
    slug: input.slug,
    summary: input.summary,
    wsTitle: ws.title,
    prev: extractEditableMeta(ws),
    result,
  });
  await paseo.workspaces
    .ref(ws.id)
    .setMetadata({ editable: next })
    .catch(() => undefined);
}

async function syncWorkspaceAfterShip(
  paseo: PluginPaseoApi,
  input: StartJobInput,
  result: Record<string, unknown>,
  editableHome: string,
): Promise<void> {
  if (!input.slug) return;
  const cfg = await readPluginEditableConfig(editableHome);
  const ws = await findWorkspaceForWip(paseo, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    worktreePath: path.join(cfg.worktreesDir, input.slug),
  });
  if (!ws) return;
  if (result.ok === true && result.cleanedWorktree === true) {
    await paseo.workspaces
      .ref(ws.id)
      .setMetadata({ editable: null })
      .catch(() => undefined);
    await paseo.workspaces.archive(ws.id).catch(() => undefined);
    return;
  }
  const prev = extractEditableMeta(ws);
  if (!prev) return;
  const succeeded = result.ok === true;
  const next: EditableWorkspaceMeta = {
    ...prev,
    status: succeeded ? "ready" : "failed",
    error: resolveResultError(succeeded, result.error, "Ship paused or failed"),
    updatedAt: new Date().toISOString(),
  };
  await paseo.workspaces
    .ref(ws.id)
    .setMetadata({ editable: next })
    .catch(() => undefined);
}

function resolveJobErrorMessage(
  kind: EditableJobKind,
  code: number,
  payload: Record<string, unknown>,
  stderr: string,
): string {
  if (typeof payload.error === "string" && payload.error.trim()) return payload.error.trim();
  if (Array.isArray(payload.checks)) {
    const failed = payload.checks.find(
      (item): item is { name?: string; ok?: boolean } =>
        Boolean(item) && typeof item === "object" && (item as { ok?: unknown }).ok === false,
    );
    if (failed) {
      return failed.name ? `Verification failed (${failed.name})` : "Verification failed";
    }
  }
  return stderr.trim() || `${kind} exited with code ${code}`;
}

export class EditableJobManager {
  private readonly jobs = new Map<string, TrackedJob>();

  listJobs(): EditableJobSummary[] {
    const out: EditableJobSummary[] = [];
    for (const job of this.jobs.values()) {
      out.push({ ...job.summary });
    }
    return out;
  }

  activeJobsBySlug(): Map<string, EditableJobSummary> {
    const map = new Map<string, EditableJobSummary>();
    for (const job of this.jobs.values()) {
      if (job.summary.status === "running" && job.summary.slug) {
        map.set(job.summary.slug, { ...job.summary });
      }
    }
    return map;
  }

  private pushEvent(job: TrackedJob, event: EditableJobEvent): void {
    job.events.push(event);
    job.summary.step = event.step;
    job.summary.message = event.message;
    job.summary.pct = event.pct;
    if (event.event === "done") {
      job.summary.status = "done";
      job.summary.finishedAt = event.timestamp;
      job.summary.error = null;
    } else if (event.event === "error") {
      job.summary.status = "error";
      job.summary.finishedAt = event.timestamp;
      job.summary.error = event.error ?? event.message;
    }
    for (const listener of job.listeners) {
      listener(event);
    }
  }

  private pruneOldJobs(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.summary.status !== "running") {
        this.jobs.delete(id);
      }
    }
  }

  startJob(
    input: StartJobInput,
    paseo: PluginPaseoApi,
  ): { ok: true; jobId: string; startedAt: string } {
    const slug = input.slug ?? null;
    for (const existing of this.jobs.values()) {
      if (
        existing.summary.status === "running" &&
        existing.summary.kind === input.kind &&
        existing.summary.slug === slug
      ) {
        return { ok: true, jobId: existing.summary.jobId, startedAt: existing.summary.startedAt };
      }
    }

    const args = buildCliArgs(input);
    const jobId = `edjob_${randomUUID().slice(0, 12)}`;
    const startedAt = new Date().toISOString();
    const job: TrackedJob = {
      summary: {
        jobId,
        kind: input.kind,
        slug,
        status: "running",
        step: "starting",
        message: `Starting ${input.kind}…`,
        pct: 0,
        startedAt,
        finishedAt: null,
        error: null,
      },
      events: [],
      listeners: new Set(),
      abortController: new AbortController(),
    };
    this.jobs.set(jobId, job);
    this.pruneOldJobs();

    this.pushEvent(job, {
      jobId,
      kind: input.kind,
      slug,
      event: "progress",
      step: "starting",
      message: `Starting ${input.kind}…`,
      pct: 0,
      timestamp: startedAt,
    });

    void this.executeJob(job, input, args, paseo);
    return { ok: true, jobId, startedAt };
  }

  private async executeJob(
    job: TrackedJob,
    input: StartJobInput,
    args: string[],
    paseo: PluginPaseoApi,
  ): Promise<void> {
    const editableHome = resolveEditableHome();
    try {
      const res = await runEditableCli({
        args,
        editableHome,
        signal: job.abortController.signal,
        onProgress: (ev) => {
          this.pushEvent(job, {
            jobId: job.summary.jobId,
            kind: job.summary.kind,
            slug: job.summary.slug,
            event: "progress",
            step: ev.step,
            message: ev.message,
            pct: ev.pct ?? null,
            timestamp: ev.timestamp ?? new Date().toISOString(),
          });
        },
      });
      const payload = res.json ?? { ok: res.code === 0, stdout: res.stdout, stderr: res.stderr };
      if (input.kind === "stage") {
        await syncWorkspaceAfterStage(paseo, input, payload, editableHome);
      } else if (input.kind === "ship") {
        await syncWorkspaceAfterShip(paseo, input, payload, editableHome);
      }
      const succeeded = res.code === 0 && payload.ok !== false;
      const errMessage = resolveJobErrorMessage(input.kind, res.code, payload, res.stderr);
      this.pushEvent(job, {
        jobId: job.summary.jobId,
        kind: job.summary.kind,
        slug: job.summary.slug,
        event: succeeded ? "done" : "error",
        step: succeeded ? "done" : "failed",
        message: succeeded ? `${input.kind} completed.` : errMessage,
        pct: succeeded ? 100 : job.summary.pct,
        result: payload,
        error: succeeded ? null : errMessage,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.pushEvent(job, {
        jobId: job.summary.jobId,
        kind: job.summary.kind,
        slug: job.summary.slug,
        event: "error",
        step: "failed",
        message,
        pct: job.summary.pct,
        result: null,
        error: message,
        timestamp: new Date().toISOString(),
      });
    }
  }

  async watchJob(
    jobId: string,
    context: PluginSubscriptionContext<EditableJobEvent>,
  ): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown editable job: ${jobId}`);
    }

    // Replay buffered events so subscribers joining after job.start never miss progress or completion.
    const snapshot = [...job.events];
    for (const ev of snapshot) {
      if (context.signal.aborted) return;
      await context.push(ev);
      if (ev.event === "done" || ev.event === "error") return;
    }

    if (job.summary.status !== "running") return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        job.listeners.delete(onEvent);
        context.signal.removeEventListener("abort", finish);
        resolve();
      };
      const onEvent = (event: EditableJobEvent) => {
        void context
          .push(event)
          .then(() => {
            if (event.event === "done" || event.event === "error") finish();
            return undefined;
          })
          .catch(finish);
      };
      job.listeners.add(onEvent);
      if (context.signal.aborted) {
        finish();
      } else {
        context.signal.addEventListener("abort", finish, { once: true });
      }
    });
  }

  dispose(): void {
    for (const job of this.jobs.values()) {
      if (job.summary.status === "running") {
        job.abortController.abort();
      }
    }
    this.jobs.clear();
  }
}
