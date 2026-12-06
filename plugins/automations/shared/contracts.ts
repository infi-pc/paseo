import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const AUTOMATIONS_PLUGIN_ID = "automations" as const;

export const automationsSettingsDefinition = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    paused: z.boolean().default(false),
    defaultProvider: z.string().default(""),
    maxRunHistory: z.number().int().min(20).max(500).default(200),
    pollCheckIntervalSeconds: z.number().int().min(5).max(300).default(15),
  }),
});

export const gitRefTriggerSchema = z.object({
  kind: z.literal("git-ref"),
  /** Git remote name (e.g. "origin", "upstream") or "local" to resolve a local ref directly. */
  remote: z.string().trim().default("origin"),
  /** Branch or ref name (e.g. "paseo-customizations", "main", "refs/heads/main"). */
  ref: z.string().trim().min(1),
  /** Minimum interval in seconds between background ls-remote polls. */
  pollIntervalSeconds: z.number().int().min(10).max(86_400).default(120),
});

export const cronTriggerSchema = z.object({
  kind: z.literal("cron"),
  /** Standard 5-field cron expression: minute hour day-of-month month day-of-week. */
  expression: z.string().trim().min(9),
  /** Git ref to check out into the isolated detached worktree when running (defaults to HEAD). */
  ref: z.string().trim().min(1).default("HEAD"),
  /** Optional git remote to fetch before resolving `ref`. */
  remote: z.string().trim().optional(),
  /** Optional IANA timezone (e.g. "Europe/Prague", "UTC"). Defaults to host local timezone. */
  timezone: z.string().trim().min(1).optional(),
});

export const automationTriggerSchema = z.discriminatedUnion("kind", [
  gitRefTriggerSchema,
  cronTriggerSchema,
]);

export const commandActionSchema = z.object({
  kind: z.literal("command"),
  command: z.string().trim().min(1),
  timeoutSeconds: z.number().int().min(5).max(7200).default(600),
  onFailure: z.enum(["notify", "spawn-agent"]).default("notify"),
  failurePrompt: z.string().trim().max(4000).optional(),
  provider: z.string().trim().optional(),
  modeId: z.string().trim().optional(),
});

export const agentActionSchema = z.object({
  kind: z.literal("agent"),
  prompt: z.string().trim().min(1).max(8000),
  provider: z.string().trim().optional(),
  modeId: z.string().trim().optional(),
});

export const automationActionSchema = z.discriminatedUnion("kind", [
  commandActionSchema,
  agentActionSchema,
]);

export const automationRuleSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(400).optional(),
  enabled: z.boolean().default(true),
  repoPath: z.string().trim().min(1),
  trigger: automationTriggerSchema,
  action: automationActionSchema,
  sourcePresetId: z.string().trim().min(1).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const automationRuleInputSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-_]{0,63}$/)
    .optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(400).optional(),
  enabled: z.boolean().default(true),
  repoPath: z.string().trim().min(1),
  trigger: automationTriggerSchema,
  action: automationActionSchema,
  sourcePresetId: z.string().trim().min(1).optional(),
  /** When true for a git-ref rule, records the current ref SHA as already seen so only future commits fire. */
  seedCurrentSha: z.boolean().optional(),
});

export const automationPresetSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,63}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(400).optional(),
  trigger: automationTriggerSchema,
  action: automationActionSchema,
});

export const discoveredPresetSchema = z.object({
  repoPath: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string(),
  preset: automationPresetSchema,
  enabledRuleId: z.string().nullable(),
});

export const automationRunStatusSchema = z.enum(["running", "passed", "failed", "skipped"]);

export const automationRunSchema = z.object({
  runId: z.string(),
  ruleId: z.string(),
  ruleName: z.string(),
  repoPath: z.string(),
  triggerKind: z.enum(["git-ref", "cron", "manual"]),
  actionKind: z.enum(["command", "agent"]),
  targetRef: z.string().nullable(),
  targetSha: z.string().nullable(),
  status: automationRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  exitCode: z.number().int().nullable(),
  logTail: z.string(),
  notification: z.string().nullable(),
  workspaceId: z.string().nullable(),
  agentId: z.string().nullable(),
  error: z.string().nullable(),
});

export const automationRunEventSchema = z.object({
  type: z.enum(["started", "updated", "completed", "rules_changed"]),
  run: automationRunSchema.optional(),
  timestamp: z.string(),
});

export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;
export type AutomationAction = z.infer<typeof automationActionSchema>;
export type AutomationRule = z.infer<typeof automationRuleSchema>;
export type AutomationRuleInput = z.infer<typeof automationRuleInputSchema>;
export type AutomationPreset = z.infer<typeof automationPresetSchema>;
export type DiscoveredPreset = z.infer<typeof discoveredPresetSchema>;
export type AutomationRun = z.infer<typeof automationRunSchema>;
export type AutomationRunEvent = z.infer<typeof automationRunEventSchema>;

export const automationsStatusRpc = defineRpc({
  name: "automations.status",
  input: z.object({}),
  output: z.object({
    paseoHome: z.string(),
    storePath: z.string(),
    paused: z.boolean(),
    ruleCount: z.number().int().nonnegative(),
    enabledRuleCount: z.number().int().nonnegative(),
    activeRuleIds: z.array(z.string()),
    runCount: z.number().int().nonnegative(),
  }),
});

export const automationsRulesListRpc = defineRpc({
  name: "automations.rules.list",
  input: z.object({}),
  output: z.object({
    rules: z.array(automationRuleSchema),
    lastSeenShaByRule: z.record(z.string(), z.string()),
    activeRuleIds: z.array(z.string()),
  }),
});

export const automationsRuleSaveRpc = defineRpc({
  name: "automations.rule.save",
  input: automationRuleInputSchema,
  output: z.object({
    ok: z.boolean(),
    rule: automationRuleSchema,
    seededSha: z.string().nullable(),
  }),
});

export const automationsRuleToggleRpc = defineRpc({
  name: "automations.rule.toggle",
  input: z.object({
    ruleId: z.string().min(1),
    enabled: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    rule: automationRuleSchema.nullable(),
  }),
});

export const automationsRuleDeleteRpc = defineRpc({
  name: "automations.rule.delete",
  input: z.object({
    ruleId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    deleted: z.boolean(),
  }),
});

export const automationsRuleRunRpc = defineRpc({
  name: "automations.rule.run",
  input: z.object({
    ruleId: z.string().min(1),
    force: z.boolean().default(true),
    sha: z.string().optional(),
    wait: z.boolean().default(false),
  }),
  output: z.object({
    ok: z.boolean(),
    triggered: z.boolean(),
    reason: z.string().optional(),
    run: automationRunSchema.nullable(),
  }),
});

export const automationsTriggerRpc = defineRpc({
  name: "automations.trigger",
  input: z.object({
    ruleId: z.string().optional(),
    repoPath: z.string().optional(),
    ref: z.string().optional(),
    sha: z.string().optional(),
    force: z.boolean().default(false),
    wait: z.boolean().default(false),
  }),
  output: z.object({
    ok: z.boolean(),
    matchedRuleIds: z.array(z.string()),
    runs: z.array(automationRunSchema),
    skipped: z.array(z.object({ ruleId: z.string(), reason: z.string() })),
  }),
});

export const automationsPollRpc = defineRpc({
  name: "automations.poll",
  input: z.object({
    ruleId: z.string().optional(),
    wait: z.boolean().default(true),
  }),
  output: z.object({
    ok: z.boolean(),
    checkedRuleIds: z.array(z.string()),
    runs: z.array(automationRunSchema),
    skipped: z.array(z.object({ ruleId: z.string(), reason: z.string() })),
  }),
});

export const automationsRunsListRpc = defineRpc({
  name: "automations.runs.list",
  input: z.object({
    ruleId: z.string().optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
  output: z.object({
    runs: z.array(automationRunSchema),
  }),
});

export const automationsPresetsDiscoverRpc = defineRpc({
  name: "automations.presets.discover",
  input: z.object({
    repoPaths: z.array(z.string()).optional(),
  }),
  output: z.object({
    presets: z.array(discoveredPresetSchema),
  }),
});

export const automationsPresetsEnableRpc = defineRpc({
  name: "automations.presets.enable",
  input: z.object({
    repoPath: z.string().min(1),
    presetId: z.string().min(1),
    seedCurrentSha: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    rule: automationRuleSchema,
    seededSha: z.string().nullable(),
  }),
});

export const automationsRunsWatchSub = defineSubscription({
  name: "automations.runs.watch",
  input: z.object({
    ruleId: z.string().optional(),
  }),
  event: automationRunEventSchema,
});
