import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  type AutomationRule,
  type AutomationRun,
  type AutomationRunEvent,
} from "../shared/contracts.js";
import {
  formatCronMinuteKey,
  matchesCronExpression,
  parseCronExpression,
  validateCronTimezone,
} from "./cron.js";
import {
  canonicalPath,
  createIsolatedDetachedWorktree,
  readCommitDiffSummary,
  removeIsolatedWorktree,
  resolveTargetRefSha,
} from "./git-worktree.js";
import type { AutomationsStore } from "./store.js";

type PluginPaseoApi = PluginHandlerContext["paseo"];

const MAX_LOG_BYTES = 16_384;
const CLEAN_ENV_DROP_KEYS = [
  "PASEO_HOME",
  "PASEO_LISTEN",
  "E2E_PASEO_HOME",
  "E2E_FORK_PASEO_HOME_FROM",
] as const;

export interface AutomationsRuntimeSettings {
  paused: boolean;
  defaultProvider: string;
  maxRunHistory: number;
  pollCheckIntervalSeconds: number;
}

type RunEventListener = (event: AutomationRunEvent) => void;

function appendBoundedLog(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_LOG_BYTES) return combined;
  return combined.slice(combined.length - MAX_LOG_BYTES);
}

function buildCommandEnv(input: {
  rule: AutomationRule;
  runId: string;
  targetSha: string;
  targetRef: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEAN_ENV_DROP_KEYS) {
    delete env[key];
  }
  const nodeBin = path.dirname(process.execPath);
  const existingPath = env.PATH ?? "";
  if (!existingPath.split(path.delimiter).includes(nodeBin)) {
    env.PATH = existingPath ? `${nodeBin}${path.delimiter}${existingPath}` : nodeBin;
  }
  env.PASEO_AUTOMATION_RULE_ID = input.rule.id;
  env.PASEO_AUTOMATION_RUN_ID = input.runId;
  env.PASEO_AUTOMATION_SHA = input.targetSha;
  env.PASEO_AUTOMATION_REF = input.targetRef;
  env.PASEO_AUTOMATION_REPO = input.rule.repoPath;
  return env;
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    // Process already exited
  }
}

async function executeShellCommand(input: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSeconds: number;
  signal: AbortSignal;
}): Promise<{ exitCode: number; logTail: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let logTail = "";
    let timedOut = false;
    let settled = false;

    const isWin = process.platform === "win32";
    const shell = isWin ? "cmd.exe" : "/bin/sh";
    const shellArgs = isWin ? ["/d", "/s", "/c", input.command] : ["-lc", input.command];

    const child = spawn(shell, shellArgs, {
      cwd: input.cwd,
      env: input.env,
      detached: !isWin,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const cleanup = () => {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      logTail = appendBoundedLog(
        logTail,
        "\n[automations] Run aborted because plugin is stopping.\n",
      );
      signalProcessGroup(child.pid, "SIGTERM");
      setTimeout(() => signalProcessGroup(child.pid, "SIGKILL"), 3000).unref();
    };
    input.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      logTail = appendBoundedLog(
        logTail,
        `\n[automations] Timed out after ${input.timeoutSeconds}s.\n`,
      );
      signalProcessGroup(child.pid, "SIGTERM");
      setTimeout(() => signalProcessGroup(child.pid, "SIGKILL"), 5000).unref();
    }, input.timeoutSeconds * 1000);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      logTail = appendBoundedLog(logTail, chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      logTail = appendBoundedLog(logTail, chunk.toString("utf8"));
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      logTail = appendBoundedLog(
        logTail,
        `\n[automations] Failed to spawn command: ${err.message}\n`,
      );
      resolve({ exitCode: 1, logTail, timedOut });
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), logTail, timedOut });
    });
  });
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => vars[key] ?? "");
}

function buildDefaultFailurePrompt(input: {
  rule: AutomationRule;
  command: string;
  targetRef: string;
  targetSha: string;
  exitCode: number;
  diffStat: string;
  logTail: string;
}): string {
  return [
    `Automation "${input.rule.name}" failed on commit ${input.targetSha.slice(0, 10)} (${input.targetRef}).`,
    "",
    `Command: \`${input.command}\``,
    `Exit code: ${input.exitCode}`,
    "",
    "Commit summary:",
    "```",
    input.diffStat,
    "```",
    "",
    "Failing output (tail):",
    "```",
    input.logTail.trim() || "(no output captured)",
    "```",
    "",
    "Investigate the failure in this isolated worktree, identify the root cause, and prepare a fix or report the exact issue.",
  ].join("\n");
}

async function resolveModelForProvider(
  paseo: PluginPaseoApi,
  provider: string,
): Promise<string | null> {
  try {
    const res = await paseo.providers.listModels(provider as never);
    const models = res.models ?? [];
    const chosen =
      models.find((m) => m.isDefault && m.isSelectable !== false) ??
      models.find((m) => m.isSelectable !== false) ??
      models[0];
    return chosen ? `${provider}/${chosen.id}` : null;
  } catch {
    return null;
  }
}

async function resolveProviderForAgent(
  paseo: PluginPaseoApi,
  explicitProvider: string | undefined,
  defaultProvider: string,
): Promise<string> {
  const configured = explicitProvider?.trim() || defaultProvider.trim();
  if (configured.includes("/")) return configured;

  const candidates: string[] = [];
  if (configured) {
    candidates.push(configured);
  } else {
    const available = await paseo.providers.listAvailable();
    const ready = available.providers.filter((p) => p.available).map((p) => p.provider);
    const all = available.providers.map((p) => p.provider);
    candidates.push(...(ready.length > 0 ? ready : all));
  }

  for (const provider of candidates) {
    const resolved = await resolveModelForProvider(paseo, provider);
    if (resolved) return resolved;
  }

  throw new Error(
    configured
      ? `No selectable models found for Paseo provider "${configured}". Specify "provider/model" explicitly.`
      : "No available Paseo provider/model found to spawn automation agent.",
  );
}

const PREFERRED_AUTO_MODES = ["auto-review", "auto", "acceptEdits"] as const;

async function resolveModeForAgent(
  paseo: PluginPaseoApi,
  resolvedProvider: string,
  explicitModeId: string | undefined,
): Promise<string | undefined> {
  const configured = explicitModeId?.trim();
  if (configured) return configured;

  const providerId = resolvedProvider.split("/")[0]?.trim();
  if (!providerId) return undefined;
  try {
    const res = await paseo.providers.listModes(providerId as never);
    const modeIds = new Set((res.modes ?? []).map((m) => m.id));
    for (const candidate of PREFERRED_AUTO_MODES) {
      if (modeIds.has(candidate)) return candidate;
    }
  } catch {
    // Fall back to provider default if mode catalog lookup fails
  }
  return undefined;
}

async function findProjectIdForRepo(
  paseo: PluginPaseoApi,
  repoPath: string,
): Promise<string | null> {
  try {
    const target = await canonicalPath(repoPath);
    const { projects } = await paseo.projects.list();
    for (const proj of projects) {
      if ((await canonicalPath(proj.projectRootPath)) === target) {
        return proj.projectId;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function spawnAutomationWorkspaceAgent(input: {
  paseo: PluginPaseoApi;
  rule: AutomationRule;
  runId: string;
  triggerKind: "git-ref" | "cron" | "manual";
  targetSha: string;
  worktreeDir: string;
  prompt: string;
  provider?: string;
  modeId?: string;
  defaultProvider: string;
  reason: "action" | "command-failure";
}): Promise<{ workspaceId: string; agentId: string }> {
  const resolvedProvider = await resolveProviderForAgent(
    input.paseo,
    input.provider,
    input.defaultProvider,
  );
  const resolvedModeId = await resolveModeForAgent(input.paseo, resolvedProvider, input.modeId);
  const projectId = await findProjectIdForRepo(input.paseo, input.rule.repoPath);
  const shortSha = input.targetSha.slice(0, 8);
  const title = `[Auto] ${input.rule.name} (${shortSha})`;

  const workspace = await input.paseo.workspaces.create({
    source: {
      kind: "directory",
      path: input.worktreeDir,
      ...(projectId ? { projectId } : {}),
    },
  });
  await workspace.setTitle(title).catch(() => undefined);
  await workspace
    .setMetadata({
      automation: {
        ruleId: input.rule.id,
        ruleName: input.rule.name,
        runId: input.runId,
        targetSha: input.targetSha,
        triggerKind: input.triggerKind,
        reason: input.reason,
      },
    })
    .catch(() => undefined);

  const agent = await workspace.agents.create({
    config: {
      provider: resolvedProvider,
      ...(resolvedModeId ? { modeId: resolvedModeId } : {}),
    },
    title,
    prompt: input.prompt,
    labels: {
      automation: input.rule.id,
      automationRun: input.runId,
    },
    metadata: {
      automation: {
        ruleId: input.rule.id,
        runId: input.runId,
        targetSha: input.targetSha,
        reason: input.reason,
      },
    },
  });

  return { workspaceId: workspace.id, agentId: agent.id };
}

export function validateRuleTrigger(rule: { trigger: AutomationRule["trigger"] }): void {
  if (rule.trigger.kind === "cron") {
    parseCronExpression(rule.trigger.expression);
    validateCronTimezone(rule.trigger.timezone);
  }
}

export function slugifyRuleId(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 52);
  const suffix = randomUUID().slice(0, 6);
  return base ? `${base}-${suffix}` : `rule-${suffix}`;
}

export class AutomationsEngine {
  private readonly inFlightByRule = new Map<string, Promise<AutomationRun>>();
  private readonly lastPollAttemptAt = new Map<string, number>();
  private readonly listeners = new Set<RunEventListener>();
  private readonly abortController = new AbortController();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private tickRunning = false;
  private paseo: PluginPaseoApi | undefined;

  constructor(
    readonly store: AutomationsStore,
    private readonly getSettings: () => Promise<AutomationsRuntimeSettings>,
    initialPaseo?: PluginPaseoApi,
  ) {
    this.paseo = initialPaseo;
  }

  setPaseoApi(paseo: PluginPaseoApi | undefined): void {
    if (paseo) this.paseo = paseo;
  }

  activeRuleIds(): string[] {
    return Array.from(this.inFlightByRule.keys()).sort();
  }

  subscribe(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitEvent(event: Omit<AutomationRunEvent, "timestamp">): void {
    const payload: AutomationRunEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  startScheduler(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.runBackgroundTick();
    }, 10_000);
    this.tickTimer.unref();
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.abortController.abort();
    this.listeners.clear();
  }

  async resolveCurrentRefSha(
    rule: Pick<AutomationRule, "repoPath" | "trigger">,
  ): Promise<string | null> {
    try {
      const remote = rule.trigger.kind === "git-ref" ? rule.trigger.remote : rule.trigger.remote;
      const ref = rule.trigger.ref;
      return await resolveTargetRefSha({ repoPath: rule.repoPath, remote, ref });
    } catch {
      return null;
    }
  }

  private async runBackgroundTick(): Promise<void> {
    if (this.tickRunning || this.abortController.signal.aborted) return;
    this.tickRunning = true;
    try {
      const settings = await this.getSettings();
      if (settings.paused) return;

      const state = await this.store.read();
      const now = new Date();
      const nowMs = now.getTime();

      for (const rule of state.rules) {
        if (!rule.enabled || this.abortController.signal.aborted) continue;
        if (this.inFlightByRule.has(rule.id)) continue;

        if (rule.trigger.kind === "git-ref") {
          const lastAttempt = this.lastPollAttemptAt.get(rule.id) ?? 0;
          const minIntervalMs =
            Math.max(rule.trigger.pollIntervalSeconds, settings.pollCheckIntervalSeconds) * 1000;
          if (nowMs - lastAttempt < minIntervalMs) continue;
          this.lastPollAttemptAt.set(rule.id, nowMs);
          void this.pollGitRefRule(rule, false).catch(() => undefined);
        } else if (rule.trigger.kind === "cron") {
          const minuteKey = formatCronMinuteKey(now, rule.trigger.timezone);
          if (state.lastCronMinuteByRule[rule.id] === minuteKey) continue;
          if (!matchesCronExpression(rule.trigger.expression, now, rule.trigger.timezone)) continue;
          await this.store.setLastCronMinute(rule.id, minuteKey);
          void this.startRuleExecution({
            rule,
            triggerKind: "cron",
            force: true,
          }).catch(() => undefined);
        }
      }
    } finally {
      this.tickRunning = false;
    }
  }

  async pollGitRefRule(
    rule: AutomationRule,
    wait: boolean,
    explicitSha?: string,
    force = false,
  ): Promise<{ triggered: boolean; reason?: string; run: AutomationRun | null }> {
    if (this.inFlightByRule.has(rule.id)) {
      return { triggered: false, reason: "already-running", run: null };
    }
    const remote = rule.trigger.kind === "git-ref" ? rule.trigger.remote : rule.trigger.remote;
    const ref = rule.trigger.ref;
    const targetSha =
      explicitSha?.trim() || (await resolveTargetRefSha({ repoPath: rule.repoPath, remote, ref }));
    const state = await this.store.read();
    const lastSeen = state.lastSeenShaByRule[rule.id];
    if (!force && lastSeen === targetSha) {
      return { triggered: false, reason: "sha-already-processed", run: null };
    }

    // Record SHA immediately before launch so overlapping polls/triggers deduplicate cleanly.
    await this.store.setLastSeenSha(rule.id, targetSha);
    return this.startRuleExecution({
      rule,
      triggerKind: "git-ref",
      targetSha,
      force: true,
      wait,
    });
  }

  async pollAllGitRefRules(input: { ruleId?: string; wait: boolean }): Promise<{
    checkedRuleIds: string[];
    runs: AutomationRun[];
    skipped: Array<{ ruleId: string; reason: string }>;
  }> {
    const state = await this.store.read();
    const targets = state.rules.filter(
      (r) => r.enabled && r.trigger.kind === "git-ref" && (!input.ruleId || r.id === input.ruleId),
    );
    const checkedRuleIds: string[] = [];
    const runs: AutomationRun[] = [];
    const skipped: Array<{ ruleId: string; reason: string }> = [];

    for (const rule of targets) {
      checkedRuleIds.push(rule.id);
      try {
        const res = await this.pollGitRefRule(rule, input.wait);
        if (res.triggered && res.run) {
          runs.push(res.run);
        } else {
          skipped.push({ ruleId: rule.id, reason: res.reason ?? "skipped" });
        }
      } catch (err) {
        skipped.push({
          ruleId: rule.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { checkedRuleIds, runs, skipped };
  }

  async triggerMatchingRules(input: {
    ruleId?: string;
    repoPath?: string;
    ref?: string;
    sha?: string;
    force: boolean;
    wait: boolean;
  }): Promise<{
    matchedRuleIds: string[];
    runs: AutomationRun[];
    skipped: Array<{ ruleId: string; reason: string }>;
  }> {
    const state = await this.store.read();
    const targetRepoCanonical = input.repoPath ? await canonicalPath(input.repoPath) : null;
    const matched: AutomationRule[] = [];

    for (const rule of state.rules) {
      if (!rule.enabled && !input.ruleId) continue;
      if (input.ruleId && rule.id !== input.ruleId) continue;
      if (targetRepoCanonical && (await canonicalPath(rule.repoPath)) !== targetRepoCanonical) {
        continue;
      }
      if (input.ref) {
        const ruleRef = rule.trigger.ref;
        const normalizedInputRef = input.ref.replace(/^refs\/heads\//, "");
        const normalizedRuleRef = ruleRef.replace(/^refs\/heads\//, "");
        if (normalizedRuleRef !== normalizedInputRef) continue;
      }
      matched.push(rule);
    }

    const runs: AutomationRun[] = [];
    const skipped: Array<{ ruleId: string; reason: string }> = [];
    for (const rule of matched) {
      if (rule.trigger.kind === "git-ref") {
        const res = await this.pollGitRefRule(rule, input.wait, input.sha, input.force);
        if (res.triggered && res.run) runs.push(res.run);
        else skipped.push({ ruleId: rule.id, reason: res.reason ?? "skipped" });
      } else {
        const res = await this.startRuleExecution({
          rule,
          triggerKind: "manual",
          targetSha: input.sha,
          force: true,
          wait: input.wait,
        });
        if (res.triggered && res.run) runs.push(res.run);
        else skipped.push({ ruleId: rule.id, reason: res.reason ?? "skipped" });
      }
    }

    return {
      matchedRuleIds: matched.map((r) => r.id),
      runs,
      skipped,
    };
  }

  async startRuleExecution(input: {
    rule: AutomationRule;
    triggerKind: "git-ref" | "cron" | "manual";
    targetSha?: string;
    force?: boolean;
    wait?: boolean;
  }): Promise<{ triggered: boolean; reason?: string; run: AutomationRun | null }> {
    if (this.inFlightByRule.has(input.rule.id)) {
      return { triggered: false, reason: "already-running", run: null };
    }

    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const initialRun: AutomationRun = {
      runId,
      ruleId: input.rule.id,
      ruleName: input.rule.name,
      repoPath: input.rule.repoPath,
      triggerKind: input.triggerKind,
      actionKind: input.rule.action.kind,
      targetRef: input.rule.trigger.ref,
      targetSha: input.targetSha ?? null,
      status: "running",
      startedAt,
      finishedAt: null,
      durationMs: null,
      exitCode: null,
      logTail: "",
      notification: null,
      workspaceId: null,
      agentId: null,
      error: null,
    };

    const settings = await this.getSettings();
    await this.store.upsertRun(initialRun, settings.maxRunHistory);
    this.emitEvent({ type: "started", run: initialRun });

    const promise = this.executeRunBody(
      input.rule,
      initialRun,
      settings.maxRunHistory,
      settings.defaultProvider,
    ).finally(() => {
      this.inFlightByRule.delete(input.rule.id);
    });

    this.inFlightByRule.set(input.rule.id, promise);

    if (input.wait) {
      const completed = await promise;
      return { triggered: true, run: completed };
    }
    void promise.catch(() => undefined);
    return { triggered: true, run: initialRun };
  }

  private async executeRunBody(
    rule: AutomationRule,
    initialRun: AutomationRun,
    maxRunHistory: number,
    defaultProvider: string,
  ): Promise<AutomationRun> {
    const startMs = Date.now();
    let run: AutomationRun = { ...initialRun };
    let worktreeDir: string | null = null;
    let keepWorktree = false;

    try {
      const remote = rule.trigger.remote;
      const targetRef = rule.trigger.ref;
      const targetSha =
        run.targetSha ??
        (await resolveTargetRefSha({ repoPath: rule.repoPath, remote, ref: targetRef }));
      run = { ...run, targetSha };
      await this.store.upsertRun(run, maxRunHistory);

      worktreeDir = await createIsolatedDetachedWorktree({
        paseoHome: this.store.paseoHome,
        repoPath: rule.repoPath,
        remote,
        ref: targetRef,
        targetSha,
        ruleId: rule.id,
        runId: run.runId,
      });

      if (rule.action.kind === "command") {
        const outcome = await this.runCommandAction({
          rule,
          run,
          targetRef,
          targetSha,
          worktreeDir,
          defaultProvider,
        });
        run = outcome.run;
        keepWorktree = outcome.keepWorktree;
      } else {
        const outcome = await this.runAgentAction({
          rule,
          run,
          targetRef,
          targetSha,
          worktreeDir,
          defaultProvider,
        });
        run = outcome.run;
        keepWorktree = outcome.keepWorktree;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      run = {
        ...run,
        status: "failed",
        error: message,
        notification: `Automation "${rule.name}" errored: ${message}`,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
      };
    } finally {
      if (worktreeDir && !keepWorktree) {
        await removeIsolatedWorktree(rule.repoPath, worktreeDir);
      }
    }

    if (!run.finishedAt) {
      run = {
        ...run,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
      };
    }
    await this.store.upsertRun(run, maxRunHistory);
    this.emitEvent({ type: "completed", run });
    return run;
  }

  private async runCommandAction(input: {
    rule: AutomationRule;
    run: AutomationRun;
    targetRef: string;
    targetSha: string;
    worktreeDir: string;
    defaultProvider: string;
  }): Promise<{ run: AutomationRun; keepWorktree: boolean }> {
    const action = input.rule.action;
    if (action.kind !== "command") {
      throw new Error("Expected command action");
    }

    const cmdResult = await executeShellCommand({
      command: action.command,
      cwd: input.worktreeDir,
      env: buildCommandEnv({
        rule: input.rule,
        runId: input.run.runId,
        targetSha: input.targetSha,
        targetRef: input.targetRef,
      }),
      timeoutSeconds: action.timeoutSeconds,
      signal: this.abortController.signal,
    });

    if (cmdResult.exitCode === 0) {
      // Zero LLM tokens on green checks: silent record, remove isolated worktree.
      return {
        keepWorktree: false,
        run: {
          ...input.run,
          status: "passed",
          exitCode: 0,
          logTail: cmdResult.logTail,
          notification: null,
          error: null,
        },
      };
    }

    const shortSha = input.targetSha.slice(0, 8);
    const notification = `Automation "${input.rule.name}" failed on ${shortSha} (exit ${cmdResult.exitCode})`;
    let workspaceId: string | null = null;
    let agentId: string | null = null;
    let spawnError: string | null = null;
    let keepWorktree = false;

    if (action.onFailure === "spawn-agent") {
      if (!this.paseo) {
        spawnError = "Paseo SDK handle unavailable to spawn failure agent.";
      } else {
        try {
          const diffStat = await readCommitDiffSummary(input.worktreeDir, input.targetSha);
          const vars = {
            sha: input.targetSha,
            shortSha,
            ref: input.targetRef,
            repoPath: input.rule.repoPath,
            ruleName: input.rule.name,
            command: action.command,
            exitCode: String(cmdResult.exitCode),
            diffStat,
            logTail: cmdResult.logTail,
          };
          const prompt = action.failurePrompt
            ? renderTemplate(action.failurePrompt, vars)
            : buildDefaultFailurePrompt({
                rule: input.rule,
                command: action.command,
                targetRef: input.targetRef,
                targetSha: input.targetSha,
                exitCode: cmdResult.exitCode,
                diffStat,
                logTail: cmdResult.logTail,
              });

          const spawned = await spawnAutomationWorkspaceAgent({
            paseo: this.paseo,
            rule: input.rule,
            runId: input.run.runId,
            triggerKind: input.run.triggerKind,
            targetSha: input.targetSha,
            worktreeDir: input.worktreeDir,
            prompt,
            provider: action.provider,
            modeId: action.modeId,
            defaultProvider: input.defaultProvider,
            reason: "command-failure",
          });
          workspaceId = spawned.workspaceId;
          agentId = spawned.agentId;
          keepWorktree = true;
        } catch (err) {
          spawnError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return {
      keepWorktree,
      run: {
        ...input.run,
        status: "failed",
        exitCode: cmdResult.exitCode,
        logTail: cmdResult.logTail,
        notification,
        workspaceId,
        agentId,
        error: spawnError ?? `Command exited with status ${cmdResult.exitCode}`,
      },
    };
  }

  private async runAgentAction(input: {
    rule: AutomationRule;
    run: AutomationRun;
    targetRef: string;
    targetSha: string;
    worktreeDir: string;
    defaultProvider: string;
  }): Promise<{ run: AutomationRun; keepWorktree: boolean }> {
    const action = input.rule.action;
    if (action.kind !== "agent") {
      throw new Error("Expected agent action");
    }
    if (!this.paseo) {
      throw new Error("Paseo SDK handle unavailable to spawn automation agent.");
    }

    const diffStat = await readCommitDiffSummary(input.worktreeDir, input.targetSha);
    const shortSha = input.targetSha.slice(0, 8);
    const prompt = renderTemplate(action.prompt, {
      sha: input.targetSha,
      shortSha,
      ref: input.targetRef,
      repoPath: input.rule.repoPath,
      ruleName: input.rule.name,
      diffStat,
    });

    const spawned = await spawnAutomationWorkspaceAgent({
      paseo: this.paseo,
      rule: input.rule,
      runId: input.run.runId,
      triggerKind: input.run.triggerKind,
      targetSha: input.targetSha,
      worktreeDir: input.worktreeDir,
      prompt,
      provider: action.provider,
      modeId: action.modeId,
      defaultProvider: input.defaultProvider,
      reason: "action",
    });

    return {
      keepWorktree: true,
      run: {
        ...input.run,
        status: "passed",
        exitCode: 0,
        logTail: `Spawned agent ${spawned.agentId} in workspace ${spawned.workspaceId} at ${shortSha}.`,
        notification: `Automation "${input.rule.name}" spawned agent for ${shortSha}`,
        workspaceId: spawned.workspaceId,
        agentId: spawned.agentId,
        error: null,
      },
    };
  }
}
