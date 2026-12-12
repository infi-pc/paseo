import { useCallback } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useResponseControlSupported } from "@/response-control/use-supported";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";

export function ResponseControlCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const supported = useResponseControlSupported(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const mutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const result = await patchConfig({ responseControl: enabled });
      if (!result) throw new Error(t("workspace.terminal.hostDisconnected"));
      return result;
    },
  });
  const onValueChange = useCallback((value: boolean) => mutation.mutate(value), [mutation]);
  if (!supported || !connected) return null;
  return (
    <View style={settingsStyles.card} testID="host-page-response-control-card">
      <SettingsRow
        label={t("responseControl.title")}
        hint={t("responseControl.hint")}
        error={mutation.error?.message ?? undefined}
      >
        <Switch
          value={config?.responseControl !== false}
          onValueChange={onValueChange}
          disabled={!config || mutation.isPending}
          accessibilityLabel={t("responseControl.title")}
          testID="host-page-response-control-switch"
        />
      </SettingsRow>
    </View>
  );
}
