import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const EDITABLE_PLUGIN_ID = "editable" as const;

export const editableServiceSchema = z.enum(["ui", "daemon", "desktop", "ios"]);
export type EditableService = z.infer<typeof editableServiceSchema>;

const diffLineStatSchema = z.object({
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});

export const editableDiffStatSchema = z.object({
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  breakdown: z
    .object({
      code: diffLineStatSchema,
      components: diffLineStatSchema,
      styles: diffLineStatSchema,
      ci: diffLineStatSchema,
      config: diffLineStatSchema,
      tooling: diffLineStatSchema,
      otherCode: diffLineStatSchema,
      comments: diffLineStatSchema,
      docs: diffLineStatSchema,
      tests: diffLineStatSchema,
      generated: diffLineStatSchema,
      formatting: diffLineStatSchema,
      blank: diffLineStatSchema,
      other: diffLineStatSchema,
      commentsIncluded: diffLineStatSchema,
    })
    .optional(),
});
export type EditablePluginDiffStat = z.infer<typeof editableDiffStatSchema>;

export const editableShipStateSchema = z.object({
  schemaVersion: z.literal(1),
  slug: z.string(),
  wipSha: z.string(),
  landedSha: z.string(),
  fastForwarded: z.boolean(),
  summary: z.string(),
  pushed: z.boolean(),
  pushWarning: z.string().nullable(),
  publishedLocal: z.boolean(),
  publishedCloud: z.boolean(),
  publishWarning: z.string().nullable(),
  electronReleaseDigest: z.string().nullable(),
  daemonReleaseDigest: z.string().nullable(),
  generation: z.number().int().nullable(),
  updatedAt: z.string(),
});
export type EditableShipState = z.infer<typeof editableShipStateSchema>;

export const editableWorkspaceMetaSchema = z.object({
  schemaVersion: z.literal(1),
  slug: z.string(),
  branch: z.string(),
  channel: z.string(),
  title: z.string().nullable().default(null),
  icon: z.string().nullable().default(null),
  status: z.enum(["working", "ready", "failed"]).default("working"),
  summary: z.string().default(""),
  releaseDigest: z.string().nullable().default(null),
  daemonReleaseDigest: z.string().nullable().default(null),
  services: z.array(editableServiceSchema).default([]),
  sourceSha: z.string().default(""),
  generation: z.number().int().nullable().default(null),
  uploadedToCloud: z.boolean().default(false),
  requiresDaemon: z.boolean().default(false),
  requiresNative: z.boolean().default(false),
  agentId: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  updatedAt: z.string().default(""),
});
export type EditableWorkspaceMeta = z.infer<typeof editableWorkspaceMetaSchema>;

export const editableJobKindSchema = z.enum(["verify", "stage", "ship", "sync", "git-sync"]);
export type EditableJobKind = z.infer<typeof editableJobKindSchema>;

export const editableJobSummarySchema = z.object({
  jobId: z.string(),
  kind: editableJobKindSchema,
  slug: z.string().nullable(),
  status: z.enum(["running", "done", "error"]),
  step: z.string(),
  message: z.string(),
  pct: z.number().min(0).max(100).nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type EditableJobSummary = z.infer<typeof editableJobSummarySchema>;

export const editableWipEntrySchema = z.object({
  workspaceId: z.string().nullable(),
  slug: z.string(),
  branch: z.string(),
  channel: z.string(),
  worktreePath: z.string(),
  title: z.string().nullable(),
  icon: z.string().nullable(),
  status: z.enum(["ready", "working", "draft", "idle", "shipping", "failed"]),
  summary: z.string().nullable(),
  diffStat: editableDiffStatSchema.nullable(),
  releaseDigest: z.string().nullable(),
  daemonReleaseDigest: z.string().nullable(),
  services: z.array(editableServiceSchema),
  generation: z.number().int().nullable(),
  sourceSha: z.string().nullable(),
  headSha: z.string(),
  dirty: z.boolean(),
  hasChanges: z.boolean(),
  aheadOfMain: z.number().int().nonnegative(),
  behindMain: z.number().int().nonnegative(),
  canFastForward: z.boolean(),
  requiresDaemon: z.boolean(),
  requiresNative: z.boolean(),
  agentId: z.string().nullable(),
  error: z.string().nullable(),
  updatedAt: z.string().nullable(),
  shipState: editableShipStateSchema.nullable(),
  activeJob: editableJobSummarySchema.nullable(),
});
export type EditableWipEntry = z.infer<typeof editableWipEntrySchema>;

// FORK(editable): upstream reads stay local unless the user requests a fetch.
export const editableUpstreamRpc = defineRpc({
  name: "editable.upstream",
  input: z.object({ action: z.enum(["status", "refresh", "start"]) }),
  output: z.object({
    behind: z.number().int().nonnegative().nullable(),
    targetSha: z.string().nullable(),
    checkedAt: z.string().nullable(),
    requiresRebuild: z.boolean(),
    slug: z.string().nullable(),
    agentId: z.string().nullable(),
  }),
});

export const editableStatusRpc = defineRpc({
  name: "editable.status",
  input: z.object({}).optional().default({}),
  output: z.object({
    initialized: z.boolean(),
    home: z.string(),
    repoDir: z.string(),
    baseBranch: z.string(),
    channel: z.string(),
    cliPath: z.string(),
    activeJobs: z.array(editableJobSummarySchema),
  }),
});

export const editableWipsListRpc = defineRpc({
  name: "editable.wips.list",
  input: z.object({}).optional().default({}),
  output: z.object({
    initialized: z.boolean(),
    baseBranch: z.string(),
    channel: z.string(),
    repoDir: z.string(),
    wips: z.array(editableWipEntrySchema),
    migratedCount: z.number().int().nonnegative(),
  }),
});

export const editableWipCreateRpc = defineRpc({
  name: "editable.wip.create",
  input: z.object({
    slug: z.string().min(1).max(48),
    summary: z.string().max(200).optional(),
    title: z.string().max(120).optional(),
    icon: z.string().max(32).optional(),
    agentId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    slug: z.string().optional(),
    branch: z.string().optional(),
    worktreePath: z.string().optional(),
    workspaceId: z.string().nullable().optional(),
    metadata: editableWorkspaceMetaSchema.nullable().optional(),
    error: z.string().optional(),
  }),
});

export const editableWipUpdateMetaRpc = defineRpc({
  name: "editable.wip.update_meta",
  input: z.object({
    slug: z.string().min(1).max(48),
    workspaceId: z.string().optional(),
    patch: z.object({
      title: z.string().nullable().optional(),
      icon: z.string().nullable().optional(),
      agentId: z.string().nullable().optional(),
      summary: z.string().optional(),
      status: z.enum(["working", "ready", "failed"]).optional(),
      error: z.string().nullable().optional(),
    }),
  }),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string().nullable().optional(),
    error: z.string().optional(),
  }),
});

export const editableWipDiscardRpc = defineRpc({
  name: "editable.wip.discard",
  input: z.object({
    slug: z.string().min(1).max(48),
    workspaceId: z.string().optional(),
    archiveAgent: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    removed: z.string().optional(),
    archivedWorkspaceId: z.string().nullable().optional(),
    error: z.string().optional(),
  }),
});

export const editableJobStartRpc = defineRpc({
  name: "editable.job.start",
  input: z.object({
    kind: editableJobKindSchema,
    slug: z.string().min(1).max(48).optional(),
    workspaceId: z.string().optional(),
    summary: z.string().max(200).optional(),
    expectSha: z.string().optional(),
    expectUiDigest: z.string().optional(),
    expectDaemonDigest: z.string().optional(),
    upload: z.boolean().optional(),
    push: z.boolean().optional(),
    skipVerify: z.boolean().optional(),
    skipExport: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().optional(),
    kind: editableJobKindSchema,
    slug: z.string().nullable(),
    startedAt: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const editableJobListRpc = defineRpc({
  name: "editable.job.list",
  input: z.object({}).optional().default({}),
  output: z.object({
    jobs: z.array(editableJobSummarySchema),
  }),
});

export const editableJobEventSchema = z.object({
  jobId: z.string(),
  kind: editableJobKindSchema,
  slug: z.string().nullable(),
  event: z.enum(["progress", "done", "error"]),
  step: z.string(),
  message: z.string(),
  pct: z.number().min(0).max(100).nullable(),
  result: z.record(z.string(), z.unknown()).nullable().optional(),
  error: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type EditableJobEvent = z.infer<typeof editableJobEventSchema>;

export const editableJobWatchSub = defineSubscription({
  name: "editable.job.watch",
  input: z.object({
    jobId: z.string().min(1),
  }),
  event: editableJobEventSchema,
});
