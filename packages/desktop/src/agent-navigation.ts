import {
  parseInternalLink,
  buildInternalLinkRoute,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import {
  buildComposeRoute,
  parseComposeDeepLink,
  type DesktopNavigationTarget,
} from "@getpaseo/protocol/compose-deep-link";
import { randomUUID } from "node:crypto";

// FORK(editable): accept the bundle's external scheme and reuse the existing link format.
export function parseDesktopDeepLink(
  input: string,
  scheme = "paseo",
): DesktopNavigationTarget | null {
  if (scheme !== "paseo") {
    const prefix = `${scheme}:`;
    if (!input.toLowerCase().startsWith(prefix)) return null;
    input = `paseo:${input.slice(prefix.length)}`;
  }
  return parseInternalLink(input) ?? parseComposeDeepLink(input);
}

export function buildDesktopNavigationRoute(target: DesktopNavigationTarget): string {
  return target.kind === "compose"
    ? buildComposeRoute(target, randomUUID())
    : buildInternalLinkRoute(target);
}

export function parseDesktopDeepLinkFromArgv(
  argv: string[],
  scheme?: string,
): DesktopNavigationTarget | null {
  for (const arg of argv) {
    const target = parseDesktopDeepLink(arg, scheme);
    if (target) {
      return target;
    }
  }
  return null;
}

export const parseInternalLinkFromArgv = parseDesktopDeepLinkFromArgv;
export class InternalNavigationInbox<TTarget = PaseoInternalLinkTarget> {
  private readonly readyWindows = new Set<number>();
  private readonly pendingByWindow = new Map<number, TTarget>();

  windowLoading(webContentsId: number): void {
    this.readyWindows.delete(webContentsId);
  }

  windowReady(webContentsId: number): TTarget | null {
    this.readyWindows.add(webContentsId);
    const pending = this.pendingByWindow.get(webContentsId) ?? null;
    this.pendingByWindow.delete(webContentsId);
    return pending;
  }

  deliverOrQueue(webContentsId: number, target: TTarget): TTarget | null {
    if (this.readyWindows.has(webContentsId)) {
      return target;
    }
    this.pendingByWindow.set(webContentsId, target);
    return null;
  }

  removeWindow(webContentsId: number): void {
    this.readyWindows.delete(webContentsId);
    this.pendingByWindow.delete(webContentsId);
  }
}
