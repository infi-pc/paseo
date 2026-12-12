import { SnoozedSendDialog } from "./send-dialog";
import { SelectField } from "@/components/ui/select-field";
import { StatusSnoozeFields } from "./status-fields";
import { useSessionStore } from "@/stores/session-store";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { View, Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, SheetHeaderSubtitle } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getDeviceTimeZone } from "@/utils/device-timezone";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useInboxAction } from "./actions";
import {
  calendarDays,
  dateText,
  openSnoozeForm,
  presetDate,
  type TimePreset,
  type ReminderPreset,
} from "./form-model";
import { useSnoozeDialog, type SnoozeTarget } from "./store";

export function WorkspaceSnoozeHost() {
  const target = useSnoozeDialog((state) => state.target);
  const close = useSnoozeDialog((state) => state.close);
  return (
    <>
      <SnoozedSendDialog />
      {target ? (
        <SnoozeDialog
          key={`${target.serverId}:${target.agentIds.join(",")}`}
          target={target}
          onClose={close}
        />
      ) : null}
    </>
  );
}
function useSnoozeForm(target: SnoozeTarget, onClose: () => void) {
  const act = useInboxAction(target.serverId);
  const [model] = useState(() =>
    openSnoozeForm({
      snooze: target.snooze,
      timezone: getDeviceTimeZone(),
      now: () => new Date(),
      saved: onClose,
      save: async (input) => {
        await act(
          target.agentIds,
          input
            ? { kind: "snooze", config: input }
            : { kind: "restore", expectedSnoozeId: target.snooze?.id },
          !target.snooze,
        );
      },
      discover: async () => {
        const client = getHostRuntimeStore().getClient(target.serverId);
        if (!client) throw new Error("Host disconnected");
        return client.discoverWorkspaceStatusSnooze(
          target.workspaceId,
          target.agentIds.length === 1 ? target.agentIds[0] : undefined,
        );
      },
      check: async () => {
        const client = getHostRuntimeStore().getClient(target.serverId);
        if (!client) throw new Error("Host disconnected");
        await client.updateSessionInbox(target.agentIds[0], { kind: "check" });
      },
    }),
  );
  useEffect(() => {
    if (model.getState().mode === "status") void model.loadStatus();
    return () => model.close();
  }, [model]);
  return model;
}
function SnoozeDialog({ target, onClose }: { target: SnoozeTarget; onClose: () => void }) {
  const { t } = useTranslation();
  const size = useIsCompactFormFactor() ? "md" : "sm";
  const model = useSnoozeForm(target, onClose);
  const statusSupported = useSessionStore(
    (store) => store.sessions[target.serverId]?.serverInfo?.features?.sessionInbox === true,
  );
  const deadlinesSupported = statusSupported;
  const state = useSyncExternalStore(model.subscribe, model.getState);
  const latest = useSessionStore(
    (store) => store.sessions[target.serverId]?.agents.get(target.agentIds[0])?.inbox,
  );
  const reminder = latest?.state === "snoozed" ? latest.snooze : null;
  const [openedAt] = useState(() => new Date());
  const presets = timePresets(openedAt);
  const seen = new Set<number>();
  const lastCheck = reminder?.lastCheck;
  const nextCheckAt = reminder?.nextCheckAt;
  const close = useCallback(() => {
    if (!state.pending) onClose();
  }, [state.pending, onClose]);
  const submit = useCallback(() => void model.submit(), [model]);
  const unsnooze = useCallback(() => void model.unsnooze(), [model]);
  const check = useCallback(() => void model.check(), [model]);
  const custom = useCallback(() => model.setPreset("custom"), [model]);
  const previousMonth = useCallback(() => model.moveMonth(-1), [model]);
  const nextMonth = useCallback(() => model.moveMonth(1), [model]);
  const interval = useCallback(
    (value: string) => model.setInterval(value === "1" ? 1 : 24),
    [model],
  );
  const header = useMemo(
    () => ({
      title: t(target.agentIds.length > 1 ? "inboxSections.bulkSnooze" : "workspaceSnooze.title"),
      subtitle: <SheetHeaderSubtitle text={target.name} />,
    }),
    [t, target.name, target.agentIds.length],
  );
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        {target.snooze ? (
          <Button variant="secondary" disabled={state.pending} onPress={unsnooze}>
            {t("workspaceSnooze.unsnooze")}
          </Button>
        ) : null}
        <Button variant="secondary" disabled={state.pending} onPress={close}>
          {t("common.actions.cancel")}
        </Button>
        <Button
          loading={state.pending}
          disabled={state.pending || (!deadlinesSupported && state.mode !== "time")}
          onPress={submit}
          testID="workspace-snooze-submit"
        >
          {t("workspaceSnooze.save")}
        </Button>
      </View>
    ),
    [target.snooze, state.pending, state.mode, deadlinesSupported, unsnooze, close, submit, t],
  );
  return (
    <AdaptiveModalSheet
      visible
      onClose={close}
      testID="workspace-snooze-dialog"
      header={header}
      footer={footer}
    >
      <View style={styles.body} pointerEvents={state.pending ? "none" : "auto"}>
        <SegmentedControl
          size={size}
          value={state.mode}
          onValueChange={model.setMode}
          options={[
            { value: "time", label: t("workspaceSnooze.time"), testID: "snooze-mode-time" },
            { value: "ai", label: t("workspaceSnooze.ai"), testID: "snooze-mode-ai" },
            ...(statusSupported
              ? [
                  {
                    value: "status" as const,
                    label: t("workspaceSnooze.statusChange"),
                    testID: "snooze-mode-status",
                  },
                ]
              : []),
          ]}
        />
        {state.mode === "time" ? (
          <>
            {presets.map((preset) => {
              const date = presetDate(preset, openedAt);
              if (seen.has(date.getTime())) return null;
              seen.add(date.getTime());
              return (
                <PresetButton
                  key={preset}
                  preset={preset}
                  selected={state.preset === preset}
                  onSelect={model.setPreset}
                >
                  {t(`workspaceSnooze.presets.${preset}`)} ·{" "}
                  {date.toLocaleString([], {
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </PresetButton>
              );
            })}
            <Button
              variant={state.preset === "custom" ? "default" : "secondary"}
              onPress={custom}
              testID="snooze-preset-custom"
            >
              {t("workspaceSnooze.presets.custom")}
            </Button>
            {state.preset === "custom" ? (
              <>
                <View style={styles.footer}>
                  <Button
                    variant="ghost"
                    accessibilityLabel={t("workspaceSnooze.previousMonth")}
                    onPress={previousMonth}
                  >
                    ‹
                  </Button>
                  <Text style={styles.text}>
                    {state.month.toLocaleString([], { month: "long", year: "numeric" })}
                  </Text>
                  <Button
                    variant="ghost"
                    accessibilityLabel={t("workspaceSnooze.nextMonth")}
                    onPress={nextMonth}
                  >
                    ›
                  </Button>
                </View>
                <View style={styles.calendar}>
                  {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => (
                    <Text key={day} style={[styles.day, styles.text]}>
                      {day}
                    </Text>
                  ))}
                  {calendarDays(state.month).map((date, index) => (
                    <View key={date ?? `blank-${index}`} style={styles.day}>
                      {date ? (
                        <CalendarDay
                          date={date}
                          selected={state.date === date}
                          disabled={date < dateText(openedAt)}
                          onSelect={model.setDate}
                        />
                      ) : null}
                    </View>
                  ))}
                </View>
                <Field label={t("workspaceSnooze.clockTime")}>
                  <FormTextInput
                    size={size}
                    initialValue={state.time}
                    onChangeText={model.setTime}
                    placeholder="09:00"
                    testID="snooze-custom-time"
                  />
                </Field>
              </>
            ) : null}
            <Text style={styles.muted}>{getDeviceTimeZone()}</Text>
          </>
        ) : null}
        {state.mode === "status" ? (
          <StatusSnoozeFields model={model} state={state} size={size} />
        ) : null}
        {state.mode === "ai" ? (
          <>
            <Field label={t("workspaceSnooze.condition")}>
              <FormTextInput
                size={size}
                multiline
                maxLength={8000}
                initialValue={state.prompt}
                onChangeText={model.setPrompt}
                placeholder={t("workspaceSnooze.placeholder")}
                testID="snooze-condition"
              />
            </Field>
            <Field label={t("workspaceSnooze.interval")}>
              <SegmentedControl
                size={size}
                value={String(state.intervalHours)}
                onValueChange={interval}
                options={[
                  { value: "1", label: t("workspaceSnooze.hourly") },
                  { value: "24", label: t("workspaceSnooze.daily") },
                ]}
              />
            </Field>
          </>
        ) : null}
        {state.mode !== "time" ? (
          <>
            <ReminderField supported={deadlinesSupported} model={model} />
            {lastCheck ? (
              <>
                <Text style={styles.muted}>
                  {t("workspaceSnooze.lastCheck", {
                    time: new Date(lastCheck.checkedAt).toLocaleString(),
                  })}
                </Text>
                <Text style={styles.text}>
                  {t(`workspaceSnooze.result.${lastCheck.status}`)} · {lastCheck.reason}
                </Text>
              </>
            ) : null}
            {nextCheckAt ? (
              <Text style={styles.muted}>
                {t("workspaceSnooze.nextCheck", { time: new Date(nextCheckAt).toLocaleString() })}
              </Text>
            ) : null}
            {target.snooze && target.snooze.config.mode !== "time" ? (
              <Button variant="secondary" onPress={check} testID="snooze-check-now">
                {t("workspaceSnooze.checkNow")}
              </Button>
            ) : null}
            {state.checked ? (
              <Text style={styles.muted}>{t("workspaceSnooze.checkQueued")}</Text>
            ) : null}
          </>
        ) : null}
        {state.error ? (
          <Text accessibilityRole="alert" style={styles.error} testID="snooze-error">
            {state.error}
          </Text>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}
function ReminderField({
  supported,
  model,
}: {
  supported: boolean;
  model: ReturnType<typeof openSnoozeForm>;
}) {
  const { t } = useTranslation();
  const state = useSyncExternalStore(model.subscribe, model.getState);
  const display = useMemo(
    () => ({
      label: state.reminder
        ? t(`workspaceSnooze.reminders.${state.reminder}`)
        : new Date(state.deadlineAt).toLocaleString(),
    }),
    [state.deadlineAt, state.reminder, t],
  );
  const options = useMemo(
    () =>
      (["1d", "3d", "1w", "2w", "1m"] as const).map((value) => ({
        id: value,
        value,
        label: t(`workspaceSnooze.reminders.${value}`),
      })),
    [t],
  );
  if (!supported) return <Text style={styles.muted}>{t("workspaceSnooze.updateHost")}</Text>;
  return (
    <SelectField<ReminderPreset>
      size="sm"
      label={t("workspaceSnooze.remindAnyway")}
      value={state.reminder}
      selectedDisplay={display}
      hint={t("inboxSections.reminder", { time: new Date(state.deadlineAt).toLocaleString() })}
      options={options}
      onChange={model.setReminder}
      placeholder={t("workspaceSnooze.remindAnyway")}
      emptyText=""
      searchable={false}
      testID="snooze-deadline"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[3] },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
  },
  calendar: { flexDirection: "row", flexWrap: "wrap" },
  day: { width: "14.2857%", textAlign: "center", minHeight: 32 },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
}));

function PresetButton({
  preset,
  selected,
  onSelect,
  children,
}: {
  preset: TimePreset;
  selected: boolean;
  onSelect: (preset: TimePreset) => void;
  children: ReactNode;
}) {
  const press = useCallback(() => onSelect(preset), [onSelect, preset]);
  return (
    <Button
      variant={selected ? "default" : "secondary"}
      onPress={press}
      testID={`snooze-preset-${preset}`}
    >
      {children}
    </Button>
  );
}
function CalendarDay({
  date,
  selected,
  disabled,
  onSelect,
}: {
  date: string;
  selected: boolean;
  disabled: boolean;
  onSelect: (date: string) => void;
}) {
  const press = useCallback(() => onSelect(date), [onSelect, date]);
  return (
    <Button
      size="sm"
      variant={selected ? "default" : "ghost"}
      disabled={disabled}
      accessibilityLabel={date}
      onPress={press}
    >
      {String(Number(date.slice(-2)))}
    </Button>
  );
}

function timePresets(now: Date): Exclude<TimePreset, "custom">[] {
  return now.getHours() < 18
    ? ["hour", "later", "tomorrow", "monday"]
    : ["hour", "tomorrow", "monday"];
}
