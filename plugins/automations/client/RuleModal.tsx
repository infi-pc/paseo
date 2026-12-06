import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { AutomationRuleInput } from "../shared/contracts.js";
import { autoStyles, type AutomationsThemeStyles } from "./styles.js";

interface NewRuleModalProps {
  open: boolean;
  saving: boolean;
  defaultRepoPath: string;
  theme: PluginSurfaceProps["theme"];
  styles: AutomationsThemeStyles;
  onOpenChange: (open: boolean) => void;
  onSave: (input: AutomationRuleInput) => Promise<void>;
}

interface SegmentedOptionProps<V extends string> {
  label: string;
  value: V;
  active: boolean;
  styles: AutomationsThemeStyles;
  onSelect: (value: V) => void;
}

function SegmentedOption<V extends string>({
  label,
  value,
  active,
  styles,
  onSelect,
}: SegmentedOptionProps<V>) {
  const handlePress = useCallback(() => onSelect(value), [onSelect, value]);
  const btnStyle = useMemo(
    () => [autoStyles.button, active ? styles.primaryButton : styles.button],
    [active, styles],
  );
  const txtStyle = useMemo(
    () => [autoStyles.buttonText, active ? styles.primaryButtonText : styles.fg],
    [active, styles],
  );
  return (
    <Pressable accessibilityRole="button" style={btnStyle} onPress={handlePress}>
      <Text style={txtStyle}>{label}</Text>
    </Pressable>
  );
}

export function NewRuleModal({
  open,
  saving,
  defaultRepoPath,
  styles,
  onOpenChange,
  onSave,
}: NewRuleModalProps) {
  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState(defaultRepoPath);
  const [triggerKind, setTriggerKind] = useState<"git-ref" | "cron">("git-ref");
  const [remote, setRemote] = useState("origin");
  const [refName, setRefName] = useState("main");
  const [pollSeconds, setPollSeconds] = useState("120");
  const [cronExpr, setCronExpr] = useState("0 4 * * *");
  const [timezone, setTimezone] = useState("");
  const [actionKind, setActionKind] = useState<"command" | "agent">("command");
  const [command, setCommand] = useState("npm test");
  const [onFailure, setOnFailure] = useState<"notify" | "spawn-agent">("spawn-agent");
  const [prompt, setPrompt] = useState(
    "Inspect commit {{shortSha}} on {{ref}} and report any regressions.",
  );
  const [provider, setProvider] = useState("");
  const [seedCurrentSha, setSeedCurrentSha] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const labelStyle = useMemo(() => [autoStyles.fieldLabel, styles.muted], [styles]);
  const primaryBtn = useMemo(() => [autoStyles.button, styles.primaryButton], [styles]);
  const primaryTxt = useMemo(() => [autoStyles.buttonText, styles.primaryButtonText], [styles]);
  const secondaryBtn = useMemo(() => [autoStyles.button, styles.button], [styles]);
  const secondaryTxt = useMemo(() => [autoStyles.buttonText, styles.fg], [styles]);
  const errStyle = useMemo(() => [autoStyles.metaText, styles.dangerText], [styles]);

  const toggleSeed = useCallback(() => setSeedCurrentSha((v) => !v), []);
  const handleCancel = useCallback(() => onOpenChange(false), [onOpenChange]);

  const handleSubmit = useCallback(async () => {
    const cleanName = name.trim();
    const cleanRepo = (repoPath.trim() || defaultRepoPath).trim();
    if (!cleanName || !cleanRepo) {
      setFormError("Name and repository path are required.");
      return;
    }
    setFormError(null);

    const parsedPoll = Number(pollSeconds);
    const pollIntervalSeconds = Number.isInteger(parsedPoll) && parsedPoll >= 10 ? parsedPoll : 120;

    const trigger: AutomationRuleInput["trigger"] =
      triggerKind === "git-ref"
        ? {
            kind: "git-ref",
            remote: remote.trim() || "origin",
            ref: refName.trim() || "main",
            pollIntervalSeconds,
          }
        : {
            kind: "cron",
            expression: cronExpr.trim(),
            ref: refName.trim() || "HEAD",
            ...(remote.trim() ? { remote: remote.trim() } : {}),
            ...(timezone.trim() ? { timezone: timezone.trim() } : {}),
          };

    const action: AutomationRuleInput["action"] =
      actionKind === "command"
        ? {
            kind: "command",
            command: command.trim(),
            timeoutSeconds: 600,
            onFailure,
            ...(provider.trim() ? { provider: provider.trim() } : {}),
          }
        : {
            kind: "agent",
            prompt: prompt.trim(),
            ...(provider.trim() ? { provider: provider.trim() } : {}),
          };

    try {
      await onSave({
        name: cleanName,
        enabled: true,
        repoPath: cleanRepo,
        trigger,
        action,
        seedCurrentSha: triggerKind === "git-ref" ? seedCurrentSha : undefined,
      });
      setName("");
      onOpenChange(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  }, [
    actionKind,
    command,
    cronExpr,
    defaultRepoPath,
    name,
    onFailure,
    onOpenChange,
    onSave,
    pollSeconds,
    prompt,
    provider,
    refName,
    remote,
    repoPath,
    seedCurrentSha,
    timezone,
    triggerKind,
  ]);

  return (
    <Modal title="New host automation rule" open={open} onOpenChange={onOpenChange}>
      <Modal.Content style={styles.screenBg}>
        <View style={autoStyles.form}>
          <View style={autoStyles.fieldGroup}>
            <Text style={labelStyle}>Rule name</Text>
            <TextInput
              style={styles.inputStyle}
              placeholder="Post-merge confidence check"
              placeholderTextColor={styles.placeholderColor}
              value={name}
              onChangeText={setName}
            />
          </View>

          <View style={autoStyles.fieldGroup}>
            <Text style={labelStyle}>Repository path on this host</Text>
            <TextInput
              style={styles.inputStyle}
              placeholder="/path/to/git/repo"
              placeholderTextColor={styles.placeholderColor}
              value={repoPath}
              onChangeText={setRepoPath}
            />
          </View>

          <View style={autoStyles.fieldGroup}>
            <Text style={labelStyle}>Trigger</Text>
            <View style={autoStyles.buttonRow}>
              <SegmentedOption
                label="Git ref watch"
                value="git-ref"
                active={triggerKind === "git-ref"}
                styles={styles}
                onSelect={setTriggerKind}
              />
              <SegmentedOption
                label="Cron schedule"
                value="cron"
                active={triggerKind === "cron"}
                styles={styles}
                onSelect={setTriggerKind}
              />
            </View>
          </View>

          {triggerKind === "git-ref" ? (
            <View style={autoStyles.form}>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>Remote (e.g. origin, upstream, or local)</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={remote}
                  onChangeText={setRemote}
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>Ref / branch</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={refName}
                  onChangeText={setRefName}
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>Poll interval (seconds, min 10)</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={pollSeconds}
                  onChangeText={setPollSeconds}
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
              <Pressable accessibilityRole="button" style={secondaryBtn} onPress={toggleSeed}>
                <Text style={secondaryTxt}>
                  {seedCurrentSha
                    ? "Start from next new commit (seed current SHA)"
                    : "Run on current HEAD immediately"}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={autoStyles.form}>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>5-field cron (min hour dom month dow)</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={cronExpr}
                  onChangeText={setCronExpr}
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>Target git ref</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={refName}
                  onChangeText={setRefName}
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>Timezone (optional IANA, e.g. Europe/Prague)</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={timezone}
                  onChangeText={setTimezone}
                  placeholder="Host local timezone"
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
            </View>
          )}

          <View style={autoStyles.fieldGroup}>
            <Text style={labelStyle}>Action</Text>
            <View style={autoStyles.buttonRow}>
              <SegmentedOption
                label="Shell command (0 tokens if green)"
                value="command"
                active={actionKind === "command"}
                styles={styles}
                onSelect={setActionKind}
              />
              <SegmentedOption
                label="Spawn Paseo agent"
                value="agent"
                active={actionKind === "agent"}
                styles={styles}
                onSelect={setActionKind}
              />
            </View>
          </View>

          {actionKind === "command" ? (
            <View style={autoStyles.form}>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>Shell command (runs in isolated detached worktree)</Text>
                <TextInput
                  style={styles.inputStyle}
                  value={command}
                  onChangeText={setCommand}
                  placeholderTextColor={styles.placeholderColor}
                />
              </View>
              <View style={autoStyles.fieldGroup}>
                <Text style={labelStyle}>On command failure</Text>
                <View style={autoStyles.buttonRow}>
                  <SegmentedOption
                    label="Spawn investigation agent"
                    value="spawn-agent"
                    active={onFailure === "spawn-agent"}
                    styles={styles}
                    onSelect={setOnFailure}
                  />
                  <SegmentedOption
                    label="Record & notify only"
                    value="notify"
                    active={onFailure === "notify"}
                    styles={styles}
                    onSelect={setOnFailure}
                  />
                </View>
              </View>
            </View>
          ) : (
            <View style={autoStyles.fieldGroup}>
              <Text style={labelStyle}>
                Agent prompt (supports {"{{sha}}"}, {"{{shortSha}}"}, {"{{ref}}"}, {"{{diffStat}}"})
              </Text>
              <TextInput
                multiline
                style={styles.multilineInputStyle}
                value={prompt}
                onChangeText={setPrompt}
                placeholderTextColor={styles.placeholderColor}
              />
            </View>
          )}

          <View style={autoStyles.fieldGroup}>
            <Text style={labelStyle}>
              Provider override (optional, e.g. codex/gpt-5.4 or claude)
            </Text>
            <TextInput
              style={styles.inputStyle}
              value={provider}
              onChangeText={setProvider}
              placeholder="Default host provider"
              placeholderTextColor={styles.placeholderColor}
            />
          </View>

          {formError ? <Text style={errStyle}>{formError}</Text> : null}

          <View style={autoStyles.buttonRow}>
            <Pressable
              accessibilityRole="button"
              style={primaryBtn}
              disabled={saving}
              onPress={handleSubmit}
            >
              <Text style={primaryTxt}>{saving ? "Saving…" : "Save rule"}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={secondaryBtn} onPress={handleCancel}>
              <Text style={secondaryTxt}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
