import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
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
  type AutomationRule,
  type AutomationRuleInput,
  type AutomationRun,
  type AutomationRunEvent,
  type DiscoveredPreset,
} from "../shared/contracts.js";
import { NewRuleModal } from "./RuleModal.js";
import { autoStyles, useAutomationsTheme, type AutomationsThemeStyles } from "./styles.js";

const EMPTY_SUB_INPUT = {};

function formatDuration(ms: number | null): string {
  if (ms === null) return "running…";
  if (ms < 1000) return `${ms}ms`;
  const sec = (ms / 1000).toFixed(1);
  return `${sec}s`;
}

function describeTrigger(rule: Pick<AutomationRule, "trigger">): string {
  if (rule.trigger.kind === "git-ref") {
    return `git-ref ${rule.trigger.remote}/${rule.trigger.ref} (every ${rule.trigger.pollIntervalSeconds}s)`;
  }
  const tz = rule.trigger.timezone ? ` (${rule.trigger.timezone})` : "";
  return `cron "${rule.trigger.expression}"${tz} @ ${rule.trigger.ref}`;
}

function describeAction(rule: Pick<AutomationRule, "action">): string {
  if (rule.action.kind === "command") {
    const failBehavior =
      rule.action.onFailure === "spawn-agent" ? "spawn agent on fail" : "notify on fail";
    return `cmd: ${rule.action.command} (${failBehavior})`;
  }
  return `agent: ${rule.action.prompt.slice(0, 72)}${rule.action.prompt.length > 72 ? "…" : ""}`;
}

interface RuleCardProps {
  rule: AutomationRule;
  lastSeenSha: string | undefined;
  isRunning: boolean;
  styles: AutomationsThemeStyles;
  onToggle: (ruleId: string, enabled: boolean) => void;
  onRun: (ruleId: string) => void;
  onDelete: (ruleId: string) => void;
}

function RuleCard({
  rule,
  lastSeenSha,
  isRunning,
  styles,
  onToggle,
  onRun,
  onDelete,
}: RuleCardProps) {
  const cardStyle = useMemo(() => [autoStyles.card, styles.cardBg], [styles]);
  const titleStyle = useMemo(() => [autoStyles.itemTitle, styles.fg], [styles]);
  const metaStyle = useMemo(() => [autoStyles.metaText, styles.muted], [styles]);
  const btnStyle = useMemo(() => [autoStyles.button, styles.button], [styles]);
  const btnText = useMemo(() => [autoStyles.buttonText, styles.fg], [styles]);
  const dangerBtn = useMemo(() => [autoStyles.button, styles.dangerButton], [styles]);
  const dangerTxt = useMemo(() => [autoStyles.buttonText, styles.dangerText], [styles]);
  const statusBadge = useMemo(
    () => [autoStyles.badge, rule.enabled ? styles.badgeSuccess : styles.badgeDefault],
    [rule.enabled, styles],
  );
  const statusText = useMemo(
    () => [autoStyles.badgeText, rule.enabled ? styles.successText : styles.muted],
    [rule.enabled, styles],
  );
  const kindBadge = useMemo(() => [autoStyles.badge, styles.badgeInfo], [styles]);
  const kindText = useMemo(() => [autoStyles.badgeText, styles.infoText], [styles]);

  const handleToggle = useCallback(
    () => onToggle(rule.id, !rule.enabled),
    [onToggle, rule.enabled, rule.id],
  );
  const handleRun = useCallback(() => onRun(rule.id), [onRun, rule.id]);
  const handleDelete = useCallback(() => onDelete(rule.id), [onDelete, rule.id]);

  let statusLabel = "Disabled";
  if (isRunning) statusLabel = "Running";
  else if (rule.enabled) statusLabel = "Enabled";

  return (
    <View style={cardStyle}>
      <View style={autoStyles.rowBetween}>
        <Text style={titleStyle}>{rule.name}</Text>
        <View style={autoStyles.badgeRow}>
          <View style={statusBadge}>
            <Text style={statusText}>{statusLabel}</Text>
          </View>
          <View style={kindBadge}>
            <Text style={kindText}>{rule.trigger.kind}</Text>
          </View>
          <View style={kindBadge}>
            <Text style={kindText}>{rule.action.kind}</Text>
          </View>
        </View>
      </View>

      {rule.description ? <Text style={metaStyle}>{rule.description}</Text> : null}
      <Text style={metaStyle}>Repo: {rule.repoPath}</Text>
      <Text style={metaStyle}>Trigger: {describeTrigger(rule)}</Text>
      <Text style={metaStyle}>Action: {describeAction(rule)}</Text>
      {lastSeenSha ? (
        <Text style={metaStyle}>Last seen SHA: {lastSeenSha.slice(0, 10)}</Text>
      ) : null}

      <View style={autoStyles.buttonRow}>
        <Pressable
          accessibilityRole="button"
          style={btnStyle}
          onPress={handleRun}
          disabled={isRunning}
        >
          <Text style={btnText}>{isRunning ? "Running…" : "Run now"}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={btnStyle} onPress={handleToggle}>
          <Text style={btnText}>{rule.enabled ? "Disable" : "Enable"}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={dangerBtn} onPress={handleDelete}>
          <Text style={dangerTxt}>Delete</Text>
        </Pressable>
      </View>
    </View>
  );
}

interface PresetCardProps {
  item: DiscoveredPreset;
  styles: AutomationsThemeStyles;
  onEnable: (repoPath: string, presetId: string) => void;
}

function PresetCard({ item, styles, onEnable }: PresetCardProps) {
  const cardStyle = useMemo(() => [autoStyles.card, styles.cardBg], [styles]);
  const titleStyle = useMemo(() => [autoStyles.itemTitle, styles.fg], [styles]);
  const metaStyle = useMemo(() => [autoStyles.metaText, styles.muted], [styles]);
  const primaryBtn = useMemo(() => [autoStyles.button, styles.primaryButton], [styles]);
  const primaryTxt = useMemo(() => [autoStyles.buttonText, styles.primaryButtonText], [styles]);
  const enabledBadge = useMemo(() => [autoStyles.badge, styles.badgeSuccess], [styles]);
  const enabledTxt = useMemo(() => [autoStyles.badgeText, styles.successText], [styles]);

  const handleEnable = useCallback(
    () => onEnable(item.repoPath, item.preset.id),
    [item.preset.id, item.repoPath, onEnable],
  );

  return (
    <View style={cardStyle}>
      <View style={autoStyles.rowBetween}>
        <Text style={titleStyle}>
          {item.projectName} / {item.preset.name}
        </Text>
        {item.enabledRuleId ? (
          <View style={enabledBadge}>
            <Text style={enabledTxt}>Enabled on this host</Text>
          </View>
        ) : (
          <Pressable accessibilityRole="button" style={primaryBtn} onPress={handleEnable}>
            <Text style={primaryTxt}>Enable on this host</Text>
          </Pressable>
        )}
      </View>
      {item.preset.description ? <Text style={metaStyle}>{item.preset.description}</Text> : null}
      <Text style={metaStyle}>Trigger: {describeTrigger(item.preset)}</Text>
      <Text style={metaStyle}>Action: {describeAction(item.preset)}</Text>
    </View>
  );
}

interface RunCardProps {
  run: AutomationRun;
  hostId: string;
  styles: AutomationsThemeStyles;
  openAgent?: (input: { agentId: string; serverId?: string }) => void;
}

function RunCard({ run, hostId, styles, openAgent }: RunCardProps) {
  const [expanded, setExpanded] = useState(false);
  const toggleExpanded = useCallback(() => setExpanded((v) => !v), []);
  const handleOpenAgent = useCallback(() => {
    if (run.agentId && openAgent) {
      openAgent({ agentId: run.agentId, serverId: hostId });
    }
  }, [hostId, openAgent, run.agentId]);

  const cardStyle = useMemo(() => [autoStyles.card, styles.cardBg], [styles]);
  const titleStyle = useMemo(() => [autoStyles.itemTitle, styles.fg], [styles]);
  const metaStyle = useMemo(() => [autoStyles.metaText, styles.muted], [styles]);
  const logBoxStyle = useMemo(() => [autoStyles.logBox, styles.logBg], [styles]);
  const monoStyle = useMemo(() => [autoStyles.monoText, styles.fg], [styles]);
  const btnStyle = useMemo(() => [autoStyles.button, styles.button], [styles]);
  const btnText = useMemo(() => [autoStyles.buttonText, styles.fg], [styles]);
  const primaryBtn = useMemo(() => [autoStyles.button, styles.primaryButton], [styles]);
  const primaryTxt = useMemo(() => [autoStyles.buttonText, styles.primaryButtonText], [styles]);

  const badgeStyle = useMemo(() => {
    if (run.status === "passed") return [autoStyles.badge, styles.badgeSuccess];
    if (run.status === "failed") return [autoStyles.badge, styles.badgeDanger];
    return [autoStyles.badge, styles.badgeInfo];
  }, [run.status, styles]);

  const badgeTextStyle = useMemo(() => {
    if (run.status === "passed") return [autoStyles.badgeText, styles.successText];
    if (run.status === "failed") return [autoStyles.badgeText, styles.dangerText];
    return [autoStyles.badgeText, styles.infoText];
  }, [run.status, styles]);

  const shaLabel = run.targetSha ? run.targetSha.slice(0, 10) : "—";

  return (
    <View style={cardStyle}>
      <View style={autoStyles.rowBetween}>
        <Text style={titleStyle}>{run.ruleName}</Text>
        <View style={autoStyles.badgeRow}>
          <View style={badgeStyle}>
            <Text style={badgeTextStyle}>{run.status}</Text>
          </View>
          <Text style={metaStyle}>{formatDuration(run.durationMs)}</Text>
        </View>
      </View>

      <Text style={metaStyle}>
        {run.triggerKind} · {run.actionKind} · SHA {shaLabel} · {run.startedAt}
      </Text>
      {run.notification ? <Text style={metaStyle}>{run.notification}</Text> : null}

      <View style={autoStyles.buttonRow}>
        {run.logTail ? (
          <Pressable accessibilityRole="button" style={btnStyle} onPress={toggleExpanded}>
            <Text style={btnText}>{expanded ? "Hide output" : "View output"}</Text>
          </Pressable>
        ) : null}
        {run.agentId && openAgent ? (
          <Pressable accessibilityRole="button" style={primaryBtn} onPress={handleOpenAgent}>
            <Text style={primaryTxt}>Open spawned agent</Text>
          </Pressable>
        ) : null}
      </View>

      {expanded && run.logTail ? (
        <View style={logBoxStyle}>
          <Text selectable style={monoStyle}>
            {run.logTail}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function AutomationsScreen({ theme, host, navigation }: PluginScreenProps) {
  const styles = useAutomationsTheme(theme);
  const toast = useToast();

  const listRules = useRpc(automationsRulesListRpc);
  const listRuns = useRpc(automationsRunsListRpc);
  const discoverPresets = useRpc(automationsPresetsDiscoverRpc);
  const saveRule = useRpc(automationsRuleSaveRpc);
  const toggleRule = useRpc(automationsRuleToggleRpc);
  const deleteRule = useRpc(automationsRuleDeleteRpc);
  const runRule = useRpc(automationsRuleRunRpc);
  const pollRules = useRpc(automationsPollRpc);
  const enablePreset = useRpc(automationsPresetsEnableRpc);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [lastSeenByRule, setLastSeenByRule] = useState<Record<string, string>>({});
  const [activeRuleIds, setActiveRuleIds] = useState<string[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [presets, setPresets] = useState<DiscoveredPreset[]>([]);

  const refresh = useCallback(async () => {
    try {
      const [rulesRes, runsRes, presetsRes] = await Promise.all([
        listRules({}),
        listRuns({ limit: 50 }),
        discoverPresets({}),
      ]);
      setRules(rulesRes.rules);
      setLastSeenByRule(rulesRes.lastSeenShaByRule);
      setActiveRuleIds(rulesRes.activeRuleIds);
      setRuns(runsRes.runs);
      setPresets(presetsRes.presets);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [discoverPresets, listRules, listRuns, toast]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleWatchEvent = useCallback(
    (event: AutomationRunEvent) => {
      if (event.type === "rules_changed") {
        void refresh();
        return;
      }
      const nextRun = event.run;
      if (!nextRun) return;
      setRuns((prev) => {
        const filtered = prev.filter((r) => r.runId !== nextRun.runId);
        return [nextRun, ...filtered].slice(0, 50);
      });
      if (event.type === "started") {
        setActiveRuleIds((prev) =>
          prev.includes(nextRun.ruleId) ? prev : [...prev, nextRun.ruleId],
        );
      } else if (event.type === "completed") {
        setActiveRuleIds((prev) => prev.filter((id) => id !== nextRun.ruleId));
      }
    },
    [refresh],
  );

  useSubscription(automationsRunsWatchSub, EMPTY_SUB_INPUT, handleWatchEvent);

  const handleOpenModal = useCallback(() => setModalOpen(true), []);
  const handlePollNow = useCallback(async () => {
    setBusy(true);
    try {
      const res = await pollRules({ wait: false });
      toast.show(
        `Polled ${res.checkedRuleIds.length} git-ref rule(s); triggered ${res.runs.length}.`,
        {
          variant: "info",
        },
      );
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [pollRules, refresh, toast]);

  const handleSaveRule = useCallback(
    async (input: AutomationRuleInput) => {
      setBusy(true);
      try {
        await saveRule(input);
        toast.show(`Saved automation "${input.name}".`, { variant: "success" });
        await refresh();
      } finally {
        setBusy(false);
      }
    },
    [refresh, saveRule, toast],
  );

  const handleToggleRule = useCallback(
    async (ruleId: string, enabled: boolean) => {
      try {
        await toggleRule({ ruleId, enabled });
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [refresh, toast, toggleRule],
  );

  const handleRunRule = useCallback(
    async (ruleId: string) => {
      try {
        const res = await runRule({ ruleId, force: true, wait: false });
        if (res.triggered) {
          toast.show("Automation started in isolated worktree.", { variant: "info" });
        } else {
          toast.show(`Skipped: ${res.reason ?? "already running"}`, { variant: "warning" });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [runRule, toast],
  );

  const handleDeleteRule = useCallback(
    async (ruleId: string) => {
      try {
        await deleteRule({ ruleId });
        toast.show("Automation rule deleted.", { variant: "default" });
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [deleteRule, refresh, toast],
  );

  const handleEnablePreset = useCallback(
    async (repoPath: string, presetId: string) => {
      try {
        const res = await enablePreset({ repoPath, presetId, seedCurrentSha: true });
        toast.show(`Enabled "${res.rule.name}" on ${host.label}.`, { variant: "success" });
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [enablePreset, host.label, refresh, toast],
  );

  const screenStyle = useMemo(() => [autoStyles.screen, styles.screenBg], [styles]);
  const titleStyle = useMemo(() => [autoStyles.title, styles.fg], [styles]);
  const subtitleStyle = useMemo(() => [autoStyles.subtitle, styles.muted], [styles]);
  const sectionTitleStyle = useMemo(() => [autoStyles.sectionTitle, styles.fg], [styles]);
  const sectionHintStyle = useMemo(() => [autoStyles.sectionHint, styles.muted], [styles]);
  const emptyStyle = useMemo(() => [autoStyles.emptyText, styles.muted], [styles]);
  const primaryBtn = useMemo(() => [autoStyles.button, styles.primaryButton], [styles]);
  const primaryTxt = useMemo(() => [autoStyles.buttonText, styles.primaryButtonText], [styles]);
  const secondaryBtn = useMemo(() => [autoStyles.button, styles.button], [styles]);
  const secondaryTxt = useMemo(() => [autoStyles.buttonText, styles.fg], [styles]);

  const defaultRepoPath = rules[0]?.repoPath ?? presets[0]?.repoPath ?? "";
  const activeSet = useMemo(() => new Set(activeRuleIds), [activeRuleIds]);

  if (loading) {
    return (
      <View style={screenStyle}>
        <Loading />
      </View>
    );
  }

  return (
    <View style={screenStyle}>
      <ScrollView contentContainerStyle={autoStyles.scrollContent}>
        <View style={autoStyles.headerRow}>
          <View style={autoStyles.titleGroup}>
            <Text style={titleStyle}>Project Automations</Text>
            <Text style={subtitleStyle}>
              Host: {host.label} · {rules.filter((r) => r.enabled).length} enabled rule(s) ·{" "}
              {runs.length} recent run(s)
            </Text>
          </View>
          <View style={autoStyles.buttonRow}>
            <Pressable
              accessibilityRole="button"
              style={secondaryBtn}
              disabled={busy}
              onPress={handlePollNow}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
              <Text style={secondaryTxt}>Poll now</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={primaryBtn} onPress={handleOpenModal}>
              <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
              <Text style={primaryTxt}>New rule</Text>
            </Pressable>
          </View>
        </View>

        <View style={autoStyles.section}>
          <Text style={sectionTitleStyle}>Configured Rules</Text>
          {rules.length === 0 ? (
            <Text style={emptyStyle}>
              No host automation rules configured yet. Create a rule or enable a suggested preset
              below.
            </Text>
          ) : (
            rules.map((rule) => (
              <RuleCard
                key={rule.id}
                rule={rule}
                lastSeenSha={lastSeenByRule[rule.id]}
                isRunning={activeSet.has(rule.id)}
                styles={styles}
                onToggle={handleToggleRule}
                onRun={handleRunRule}
                onDelete={handleDeleteRule}
              />
            ))
          )}
        </View>

        {presets.length > 0 ? (
          <View style={autoStyles.section}>
            <Text style={sectionTitleStyle}>Suggested Presets (paseo.json)</Text>
            <Text style={sectionHintStyle}>
              Opt-in only: repository presets never auto-execute until explicitly enabled on this
              host.
            </Text>
            {presets.map((item) => (
              <PresetCard
                key={`${item.repoPath}:${item.preset.id}`}
                item={item}
                styles={styles}
                onEnable={handleEnablePreset}
              />
            ))}
          </View>
        ) : null}

        <View style={autoStyles.section}>
          <Text style={sectionTitleStyle}>Run History</Text>
          {runs.length === 0 ? (
            <Text style={emptyStyle}>No runs recorded on this host yet.</Text>
          ) : (
            runs.map((run) => (
              <RunCard
                key={run.runId}
                run={run}
                hostId={host.id}
                styles={styles}
                openAgent={navigation?.openAgent}
              />
            ))
          )}
        </View>
      </ScrollView>

      <NewRuleModal
        open={modalOpen}
        saving={busy}
        defaultRepoPath={defaultRepoPath}
        theme={theme}
        styles={styles}
        onOpenChange={setModalOpen}
        onSave={handleSaveRule}
      />
    </View>
  );
}
