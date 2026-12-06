import { useMemo } from "react";
import { StyleSheet } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

export const autoStyles = StyleSheet.create({
  screen: { flex: 1 },
  scrollContent: { padding: 20, gap: 20, maxWidth: 960, width: "100%", alignSelf: "center" },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    flexWrap: "wrap",
  },
  titleGroup: { gap: 4, flexShrink: 1 },
  title: { fontSize: 20, fontWeight: "700" },
  subtitle: { fontSize: 13 },
  buttonRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  button: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 6,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  buttonText: { fontSize: 13, fontWeight: "600" },
  section: { gap: 10 },
  sectionTitle: { fontSize: 15, fontWeight: "700" },
  sectionHint: { fontSize: 12 },
  card: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
    gap: 10,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
  },
  badgeRow: { flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  badgeText: { fontSize: 11, fontWeight: "600" },
  itemTitle: { fontSize: 14, fontWeight: "600" },
  metaText: { fontSize: 12 },
  monoText: { fontSize: 12, fontFamily: "monospace" },
  logBox: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 10,
  },
  form: { gap: 12 },
  fieldGroup: { gap: 4 },
  fieldLabel: { fontSize: 12, fontWeight: "600" },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  multilineInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    minHeight: 72,
    textAlignVertical: "top",
  },
  emptyText: { fontSize: 13, fontStyle: "italic" },
});

export function useAutomationsTheme(theme: PluginSurfaceProps["theme"]) {
  return useMemo(
    () => ({
      screenBg: { backgroundColor: theme.colors.surface0 },
      cardBg: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
      },
      logBg: {
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
      },
      fg: { color: theme.colors.foreground },
      muted: { color: theme.colors.foregroundMuted },
      button: {
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      primaryButton: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      primaryButtonText: { color: theme.colors.accentForeground },
      dangerButton: {
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface2,
      },
      dangerText: { color: theme.colors.statusDanger },
      badgeDefault: {
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      badgeSuccess: {
        borderColor: theme.colors.statusSuccess,
        backgroundColor: theme.colors.surface2,
      },
      badgeDanger: {
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface2,
      },
      badgeInfo: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      successText: { color: theme.colors.statusSuccess },
      infoText: { color: theme.colors.accent },
      inputStyle: [
        autoStyles.input,
        {
          color: theme.colors.foreground,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ],
      multilineInputStyle: [
        autoStyles.multilineInput,
        {
          color: theme.colors.foreground,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ],
      placeholderColor: theme.colors.foregroundMuted,
    }),
    [theme],
  );
}

export type AutomationsThemeStyles = ReturnType<typeof useAutomationsTheme>;
