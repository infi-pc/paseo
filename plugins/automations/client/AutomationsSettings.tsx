import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { automationsSettingsDefinition } from "../shared/contracts.js";

type ReadySettings = Extract<
  SettingsState<typeof automationsSettingsDefinition.schema>,
  { status: "ready" }
>;

function AutomationsSettingsControls({
  settings,
  theme,
}: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const [providerDraft, setProviderDraft] = useState(settings.values.defaultProvider);
  const errStyle = useMemo(() => ({ color: theme.colors.statusDanger }), [theme]);

  const handlePauseChange = useCallback(
    (paused: boolean) => {
      void settings.save({ ...settings.values, paused }, settings.revision);
    },
    [settings],
  );

  const handleSaveProvider = useCallback(() => {
    void settings.save(
      { ...settings.values, defaultProvider: providerDraft.trim() },
      settings.revision,
    );
  }, [providerDraft, settings]);

  return (
    <SettingsSection title="Host automations">
      <SettingsCard>
        <SettingsSwitch
          label="Pause background triggers"
          hint="Stops scheduled cron ticks and git-ref polling on this host; manual Run Now still works."
          value={settings.values.paused}
          disabled={settings.saving}
          onValueChange={handlePauseChange}
        />
        <SettingsInput
          label="Default agent provider"
          hint="Optional provider or provider/model used when an automation spawns an agent (e.g. codex/gpt-5.4)."
          initialValue={settings.values.defaultProvider}
          placeholder="First available provider"
          disabled={settings.saving}
          onChangeText={setProviderDraft}
        />
        <SettingsAction
          label="Save default provider"
          actionLabel={settings.saving ? "Saving…" : "Save"}
          disabled={settings.saving}
          onPress={handleSaveProvider}
        />
        <SettingsRow
          label="Storage"
          hint="Rules and run history stay host-local in this daemon's automations.json; repo paseo.json presets require explicit opt-in."
        />
      </SettingsCard>
      {settings.saveError ? (
        <View>
          <Text style={errStyle}>{settings.saveError}</Text>
        </View>
      ) : null}
    </SettingsSection>
  );
}

export function AutomationsSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(automationsSettingsDefinition);
  const fgStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  if (settings.status === "loading") {
    return <Loading />;
  }
  if (settings.status !== "ready") {
    return <Text style={fgStyle}>Unable to load automations settings.</Text>;
  }
  return <AutomationsSettingsControls settings={settings} theme={theme} />;
}
