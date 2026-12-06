import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  automationsPollRpc,
  automationsPresetsDiscoverRpc,
  automationsPresetsEnableRpc,
  automationsRuleDeleteRpc,
  automationsRuleRunRpc,
  automationsRuleSaveRpc,
  automationsRuleToggleRpc,
  automationsRulesListRpc,
  automationsRunsListRpc,
  automationsRunsWatchSub,
  automationsSettingsDefinition,
  automationsStatusRpc,
  automationsTriggerRpc,
  type AutomationRule,
} from "./shared/contracts.js";
import { discoverAutomationPresets, readRepoAutomationPresets } from "./server/presets.js";
import {
  AutomationsEngine,
  slugifyRuleId,
  validateRuleTrigger,
  type AutomationsRuntimeSettings,
} from "./server/runner.js";
import { AutomationsStore, resolveAutomationsPaseoHome } from "./server/store.js";

const DEFAULT_SETTINGS: AutomationsRuntimeSettings = {
  paused: false,
  defaultProvider: "",
  maxRunHistory: 200,
  pollCheckIntervalSeconds: 15,
};

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(automationsSettingsDefinition);
  const paseoHome = resolveAutomationsPaseoHome(server.paseoHome);
  const store = new AutomationsStore(paseoHome);

  const readRuntimeSettings = async (): Promise<AutomationsRuntimeSettings> => {
    try {
      const state = await settings.read();
      if (state.status === "ready") {
        return {
          paused: state.values.paused,
          defaultProvider: state.values.defaultProvider,
          maxRunHistory: state.values.maxRunHistory,
          pollCheckIntervalSeconds: state.values.pollCheckIntervalSeconds,
        };
      }
    } catch {
      // Fall back to defaults when settings directory is unavailable
    }
    return DEFAULT_SETTINGS;
  };

  const engine = new AutomationsEngine(store, readRuntimeSettings, server.paseo);
  engine.startScheduler();

  server.handle(automationsStatusRpc, async (_input, context) => {
    engine.setPaseoApi(context.paseo);
    const [state, cfg] = await Promise.all([store.read(), readRuntimeSettings()]);
    return {
      paseoHome: store.paseoHome,
      storePath: store.filePath,
      paused: cfg.paused,
      ruleCount: state.rules.length,
      enabledRuleCount: state.rules.filter((r) => r.enabled).length,
      activeRuleIds: engine.activeRuleIds(),
      runCount: state.runs.length,
    };
  });

  server.handle(automationsRulesListRpc, async (_input, context) => {
    engine.setPaseoApi(context.paseo);
    const state = await store.read();
    return {
      rules: state.rules,
      lastSeenShaByRule: state.lastSeenShaByRule,
      activeRuleIds: engine.activeRuleIds(),
    };
  });

  server.handle(automationsRuleSaveRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    validateRuleTrigger({ trigger: input.trigger });

    const state = await store.read();
    const existing = input.id ? state.rules.find((r) => r.id === input.id) : undefined;
    const now = new Date().toISOString();
    const rule: AutomationRule = {
      id: existing?.id ?? input.id ?? slugifyRuleId(input.name),
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      enabled: input.enabled,
      repoPath: path.resolve(input.repoPath),
      trigger: input.trigger,
      action: input.action,
      ...(input.sourcePresetId ? { sourcePresetId: input.sourcePresetId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    let seededSha: string | null = null;
    if (input.seedCurrentSha && rule.trigger.kind === "git-ref") {
      seededSha = await engine.resolveCurrentRefSha(rule);
    }

    await store.upsertRule(rule, seededSha);
    engine.emitEvent({ type: "rules_changed" });
    return { ok: true, rule, seededSha };
  });

  server.handle(automationsRuleToggleRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const { result } = await store.update((state) => {
      const target = state.rules.find((r) => r.id === input.ruleId);
      if (!target) return null;
      target.enabled = input.enabled;
      target.updatedAt = new Date().toISOString();
      return target;
    });
    if (result) engine.emitEvent({ type: "rules_changed" });
    return { ok: Boolean(result), rule: result };
  });

  server.handle(automationsRuleDeleteRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const deleted = await store.deleteRule(input.ruleId);
    if (deleted) engine.emitEvent({ type: "rules_changed" });
    return { ok: true, deleted };
  });

  server.handle(automationsRuleRunRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const state = await store.read();
    const rule = state.rules.find((r) => r.id === input.ruleId);
    if (!rule) {
      return { ok: false, triggered: false, reason: "rule-not-found", run: null };
    }
    if (rule.trigger.kind === "git-ref") {
      const res = await engine.pollGitRefRule(rule, input.wait, input.sha, input.force);
      return { ok: true, triggered: res.triggered, reason: res.reason, run: res.run };
    }
    const res = await engine.startRuleExecution({
      rule,
      triggerKind: "manual",
      targetSha: input.sha,
      force: true,
      wait: input.wait,
    });
    return { ok: true, triggered: res.triggered, reason: res.reason, run: res.run };
  });

  server.handle(automationsTriggerRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const res = await engine.triggerMatchingRules({
      ruleId: input.ruleId,
      repoPath: input.repoPath,
      ref: input.ref,
      sha: input.sha,
      force: input.force,
      wait: input.wait,
    });
    return { ok: true, ...res };
  });

  server.handle(automationsPollRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const res = await engine.pollAllGitRefRules({
      ruleId: input.ruleId,
      wait: input.wait,
    });
    return { ok: true, ...res };
  });

  server.handle(automationsRunsListRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const state = await store.read();
    const filtered = input.ruleId
      ? state.runs.filter((r) => r.ruleId === input.ruleId)
      : state.runs;
    return { runs: filtered.slice(0, input.limit) };
  });

  server.handle(automationsPresetsDiscoverRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const state = await store.read();
    const presets = await discoverAutomationPresets({
      paseo: context.paseo,
      existingRules: state.rules,
      extraRepoPaths: input.repoPaths,
    });
    return { presets };
  });

  server.handle(automationsPresetsEnableRpc, async (input, context) => {
    engine.setPaseoApi(context.paseo);
    const repoPath = path.resolve(input.repoPath);
    const presets = await readRepoAutomationPresets(repoPath);
    const preset = presets.find((p) => p.id === input.presetId);
    if (!preset) {
      throw new Error(
        `Preset "${input.presetId}" not found in ${path.join(repoPath, "paseo.json")}`,
      );
    }
    validateRuleTrigger({ trigger: preset.trigger });

    const state = await store.read();
    const existing = state.rules.find(
      (r) => path.resolve(r.repoPath) === repoPath && r.sourcePresetId === preset.id,
    );
    const now = new Date().toISOString();
    const rule: AutomationRule = {
      id: existing?.id ?? preset.id,
      name: preset.name,
      ...(preset.description ? { description: preset.description } : {}),
      enabled: true,
      repoPath,
      trigger: preset.trigger,
      action: preset.action,
      sourcePresetId: preset.id,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    let seededSha: string | null = null;
    if (input.seedCurrentSha && rule.trigger.kind === "git-ref") {
      seededSha = await engine.resolveCurrentRefSha(rule);
    }

    await store.upsertRule(rule, seededSha);
    engine.emitEvent({ type: "rules_changed" });
    return { ok: true, rule, seededSha };
  });

  server.handle(automationsRunsWatchSub, (input, context) => {
    engine.setPaseoApi(context.paseo);
    const unsubscribe = engine.subscribe((event) => {
      if (context.signal.aborted) return;
      if (input.ruleId && event.run && event.run.ruleId !== input.ruleId) return;
      void context.push(event).catch(() => undefined);
    });
    context.signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    engine.stop();
  };
}
