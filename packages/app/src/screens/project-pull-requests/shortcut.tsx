import { useCallback, useState } from "react";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Text, View, type GestureResponderEvent } from "react-native";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { DensityIcon } from "@/components/ui/density-icon";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import { isWeb } from "@/constants/platform";
import type { SidebarProjectHostTarget } from "@/utils/sidebar-project-row-model";
import { ProjectPullRequestsOverlay } from "./view";

export function ProjectPullRequestsShortcut({
  target,
  displayName,
  visible,
}: {
  target: SidebarProjectHostTarget;
  displayName: string;
  visible: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const show = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
    setOpen(true);
  }, []);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <View style={!visible && styles.hidden} pointerEvents={visible ? "auto" : "none"}>
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild disabled={!visible}>
            <PressHighlight
              accessibilityRole={isWeb ? undefined : "button"}
              style={styles.control}
              onPress={show}
              disabled={!visible}
              accessibilityLabel={t("projectPullRequests.shortcut", { project: displayName })}
              testID={`sidebar-project-pull-requests-${target.projectId}`}
            >
              {({ hovered, pressed }) => (
                <View style={[styles.glyph, (hovered || pressed) && styles.hovered]}>
                  <DensityIcon
                    icon={GitPullRequest}
                    size="sm"
                    color={hovered || pressed ? "foreground" : "foregroundMuted"}
                  />
                </View>
              )}
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent>
            <Text style={styles.tooltipText}>{t("projectPullRequests.title")}</Text>
          </TooltipContent>
        </Tooltip>
      </View>
      {open ? (
        <ProjectPullRequestsOverlay target={target} displayName={displayName} onClose={close} />
      ) : null}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  control: {
    width: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    height: bySizing({ touch: TOUCH_TARGET, pointer: 24 }),
    alignItems: "center",
    justifyContent: "center",
  },
  glyph: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  hovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  hidden: { opacity: 0 },
  tooltipText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));
