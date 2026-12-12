import { SIDEBAR_NAVIGATION_RAIL_WIDTH } from "@/constants/layout";
import { MIN_DESKTOP_CENTER_WIDTH } from "@/shell-layout/viewport-model";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store/state";

export { MIN_DESKTOP_CENTER_WIDTH };

/**
 * The overlay sidebar starts at the window's left edge, over the workspace's safe-area padding, so
 * its content takes the left inset itself. The dock sits inside app chrome, which already pads it.
 */
export function resolveDesktopSidebarInsetLeft(input: {
  overlay: boolean;
  safeAreaLeft: number;
}): number {
  return input.overlay ? input.safeAreaLeft : 0;
}

/**
 * The overlay sidebar also starts at the window's top edge, over the layout surface's top padding,
 * so it takes the window's top inset. The dock reads the inset the surface leaves its content.
 */
export function resolveDesktopSidebarInsetTop(input: {
  overlay: boolean;
  safeAreaTop: number;
  windowSafeAreaTop: number;
}): number {
  return input.overlay ? input.windowSafeAreaTop : input.safeAreaTop;
}

// Dragging and restoring a saved layout must reserve the same space for the
// project rail. At the desktop breakpoint keep the center pane usable first.
export function resolveDesktopSidebarWidth(input: {
  requestedWidth: number;
  viewportWidth: number;
}): number {
  "worklet";
  const maximum = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, input.viewportWidth - MIN_DESKTOP_CENTER_WIDTH),
  );
  return Math.min(
    maximum,
    Math.max(MIN_SIDEBAR_WIDTH + SIDEBAR_NAVIGATION_RAIL_WIDTH, input.requestedWidth),
  );
}

export function resolveSidebarActivity(
  visible: boolean,
  compact: boolean,
  mobileActive: boolean,
): boolean {
  return visible && (!compact || mobileActive);
}
