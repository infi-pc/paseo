import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  routeLocatorContext,
  type EditableElementSnapshot,
  type EditableLocatorContext,
  type EditableReferencedElement,
  type EditableScreenshotAttachment,
  type EditableWorkshopConfig,
} from "./types";

export const DEFAULT_WORKSHOP_CWD = "~/.editable-paseo/repo";
export const WORKSHOP_NAME = "Editable Workshop";

type WorkshopClient = Pick<
  DaemonClient,
  | "addProject"
  | "createAgent"
  | "createWorkspace"
  | "fetchAgent"
  | "fetchWorkspaces"
  | "getDirectorySuggestions"
  | "listAvailableProviders"
  | "renameProject"
  | "sendAgentMessage"
> &
  Partial<Pick<DaemonClient, "getProvidersSnapshot" | "updateAgent">>;

const PREFERRED_AUTO_REVIEW_MODES = ["auto-review", "auto"] as const;

function fallbackAutoReviewModeId(providerId: string): string | undefined {
  if (providerId === "codex") return "auto-review";
  if (providerId === "claude" || providerId === "antigravity") return "auto";
  return undefined;
}

async function resolveWorkshopModeId(
  client: WorkshopClient,
  providerId: string,
  cwd: string,
): Promise<string | undefined> {
  if (!client.getProvidersSnapshot) return fallbackAutoReviewModeId(providerId);
  try {
    const snapshot = await client.getProvidersSnapshot({ cwd });
    const entry = snapshot.entries.find((item) => item.provider === providerId);
    const modes = entry?.modes ?? [];
    const matched = PREFERRED_AUTO_REVIEW_MODES.find((preferred) =>
      modes.some((mode) => mode.id === preferred),
    );
    if (matched) return matched;
    if (entry?.defaultModeId) return entry.defaultModeId;
  } catch {
    // Fall back to provider-known auto-review mode below.
  }
  return fallbackAutoReviewModeId(providerId);
}
type WorkshopTarget = Pick<
  EditableWorkshopConfig,
  "workshopHostId" | "workshopCwd" | "workshopAgentId"
>;
export type WorkshopResult =
  | { kind: "choose-host" | "offline" | "no-provider" }
  | { kind: "sent"; agentId: string; slug: string };

export function slugifyEditRequest(request: string, existingSlugs?: Iterable<string>): string {
  const base =
    request
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36)
      .replace(/-+$/, "") || "edit";
  const taken = new Set(existingSlugs ?? []);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 32)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 28)}-${Date.now().toString(36).slice(-4)}`;
}

async function resolveWorkshopCwd(client: WorkshopClient, rawCwd: string): Promise<string> {
  const trimmed = rawCwd.trim();
  if (trimmed === "~") {
    throw new Error("Workshop repository path must be a subdirectory, not ~");
  }
  if (!trimmed.startsWith("~/")) return trimmed;

  const relative = trimmed.slice(2).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!relative) {
    throw new Error("Workshop repository path must be a subdirectory, not ~/");
  }

  const result = await client.getDirectorySuggestions({
    query: `~/${relative}`,
    includeDirectories: true,
    includeFiles: false,
    limit: 1,
  });
  if (result.error) throw new Error(result.error);

  const suffix = `/${relative}`;
  const match = result.directories.find((dir) =>
    dir.replace(/\\/g, "/").replace(/\/+$/, "").endsWith(suffix),
  );
  if (!match) {
    throw new Error(`Workshop directory not found on host: ${trimmed}`);
  }
  return match;
}

function buildIntentGuidelines(slugPlaceholder: string): string[] {
  return [
    "Respond based on what the user is actually asking:",
    '- If the user is asking a question, brainstorming, seeking your opinion, or exploring (for example "what do you think?", "why does…?", "how does…?", "could we…?"): ONLY inspect the code and answer concisely. Do NOT modify files, commit, or run `paseo-ed stage` until the user explicitly asks to implement a change.',
    "- Only when the user asks you to make or change something (now or in a later turn of this chat):",
    `  1. Make the edit inside that worktree.`,
    `  2. Run \`paseo-ed verify ${slugPlaceholder}\` to check typecheck and lint.`,
    `  3. Run \`paseo-ed stage ${slugPlaceholder} --summary "<short 1-sentence feature summary>" --upload\` to commit on the WIP branch, build the signed UI and/or Daemon release(s), and publish to Cloud Shelf so the user can hot-swap them live in daily Paseo. Write --summary as a clear 1-sentence description of what this feature/change does as a whole (not a verbatim copy of the user's raw prompt, and distinct from your turn-by-turn <paseo-meta message="..." /> update). Do NOT merge to main or run \`paseo-ed ship\` — the user will click Ship when ready.`,
    "- To live-inspect the running Paseo app (screenshots, DOM, React props/hooks, matched CSS, console logs, network, perf/APM, or stores), run `paseo-ed app --help`.",
  ];
}

function buildPromptInstructions(
  slug: string | undefined,
  isFollowUp: boolean | undefined,
  worktreePath: string | undefined,
): string[] {
  if (slug && worktreePath) {
    return [
      `You are the Editable Paseo Workshop assistant, working inside isolated WIP worktree \`${slug}\` (\`${worktreePath}\`, branch \`ed/wip/${slug}\`).`,
      "Use the `paseo-ed` CLI (`~/.local/bin/paseo-ed` if not on PATH) if and when you stage code changes.",
      ...buildIntentGuidelines(slug),
    ];
  }
  if (!slug) {
    return [
      "You are the Editable Paseo Workshop assistant in the dedicated Editable Paseo repository.",
      "Use the `paseo-ed` CLI (`~/.local/bin/paseo-ed` if not on PATH). If you need to make code changes, first run `paseo-ed wip create <slug>` and edit inside that worktree.",
      ...buildIntentGuidelines("<slug>"),
    ];
  }
  if (isFollowUp) {
    return [
      `You are the Editable Paseo Workshop assistant, continuing in WIP worktree \`~/.editable-paseo/worktrees/${slug}\` (branch \`ed/wip/${slug}\`).`,
      "Use the `paseo-ed` CLI (`~/.local/bin/paseo-ed` if not on PATH).",
      ...buildIntentGuidelines(slug),
    ];
  }
  return [
    `You are the Editable Paseo Workshop assistant for isolated WIP branch \`${slug}\` (\`~/.editable-paseo/worktrees/${slug}\`, branch \`ed/wip/${slug}\`).`,
    `Use the \`paseo-ed\` CLI (\`~/.local/bin/paseo-ed\` if not on PATH). If \`~/.editable-paseo/worktrees/${slug}\` does not exist yet, first run \`paseo-ed wip create ${slug}\`.`,
    ...buildIntentGuidelines(slug),
  ];
}

function serializeLocatorContext(locator: EditableLocatorContext): string {
  const { file, line, column, componentName } = locator;
  const { route, releaseDigest, platform } = routeLocatorContext(locator);
  return JSON.stringify(
    { file, line, column, componentName, route, releaseDigest, platform },
    null,
    2,
  );
}

function appendReferenceSections(
  sections: string[],
  references: ReadonlyArray<{
    locator: EditableLocatorContext;
    snapshot?: EditableElementSnapshot | null;
  }>,
) {
  for (const ref of references) {
    sections.push("", "Locator context:", serializeLocatorContext(ref.locator));
    if (ref.snapshot) {
      sections.push("", "Element snapshot:", JSON.stringify(ref.snapshot));
    }
  }
}

export function buildWorkshopFollowUpPrompt(
  request: string,
  references: ReadonlyArray<{
    locator: EditableLocatorContext;
    snapshot?: EditableElementSnapshot | null;
  }>,
): string {
  const trimmed = request.trim();
  if (references.length === 0) return trimmed;
  const sections: string[] = [
    references.length === 1
      ? "Follow-up referencing a new UI element in the running app:"
      : `Follow-up referencing ${references.length} UI elements in the running app:`,
  ];
  appendReferenceSections(sections, references);
  sections.push("", "User message:", trimmed);
  return sections.join("\n");
}

export function buildWorkshopPrompt(
  locator: EditableLocatorContext,
  request: string,
  options: {
    slug?: string;
    isFollowUp?: boolean;
    worktreePath?: string;
    snapshot?: EditableElementSnapshot | null;
    extraReferences?: ReadonlyArray<Pick<EditableReferencedElement, "locator" | "snapshot">>;
  } = {},
): string {
  const instructions = buildPromptInstructions(
    options.slug,
    options.isFollowUp,
    options.worktreePath,
  );

  const sections = [...instructions];
  const allRefs: Array<{
    locator: EditableLocatorContext;
    snapshot?: EditableElementSnapshot | null;
  }> = [{ locator, snapshot: options.snapshot }, ...(options.extraReferences ?? [])];
  appendReferenceSections(sections, allRefs);
  sections.push("", "User message:", request.trim());
  return sections.join("\n");
}

function deriveProvisionalTitle(request: string): string | undefined {
  const normalized = request.trim().replace(/\s+/g, " ").slice(0, 60).trim();
  return normalized || undefined;
}

async function ensureWorkshopBranchWorkspace(
  client: WorkshopClient,
  repoPath: string,
  worktreePath: string,
): Promise<string> {
  const { project, error } = await client.addProject(repoPath);
  if (error || !project) throw new Error(error ?? "Unable to register the Workshop project");
  const { projectId } = project;
  if (!project.projectCustomName && project.projectDisplayName !== WORKSHOP_NAME) {
    await client.renameProject(projectId, WORKSHOP_NAME);
  }

  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await client.fetchWorkspaces({
      filter: { projectId },
      page: { limit: 200, cursor },
    });
    const existing = entries.find((entry) => entry.workspaceDirectory === worktreePath);
    if (existing) return existing.id;
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);

  const result = await client.createWorkspace({
    source: { kind: "directory", path: worktreePath, projectId },
  });
  if (result.error || !result.workspace) {
    throw new Error(result.error ?? "Unable to register the Workshop worktree");
  }
  return result.workspace.id;
}

async function ensureWorkshopAgent(input: {
  client: WorkshopClient;
  target: WorkshopTarget;
  slug: string;
  request: string;
  isFollowUp?: boolean;
  worktreePath?: string;
  workspaceId?: string;
  rememberAgent: (agentId: string, slug: string) => Promise<void>;
}): Promise<{ kind: "ready"; agentId: string; reused: boolean } | { kind: "no-provider" }> {
  let agentId = input.isFollowUp !== false ? input.target.workshopAgentId : null;
  if (agentId) {
    const existing = await input.client.fetchAgent(agentId);
    if (!existing || existing.agent.status === "closed" || existing.agent.archivedAt) {
      agentId = null;
    }
  }
  if (agentId) return { kind: "ready", agentId, reused: true };

  const { providers, error } = await input.client.listAvailableProviders();
  if (error) throw new Error(error);
  const available = providers.filter((provider) => provider.available);
  const provider = available.find((entry) => entry.provider === "codex") ?? available[0];
  if (!provider) return { kind: "no-provider" };

  const repoPath =
    input.workspaceId && input.worktreePath
      ? input.worktreePath
      : await resolveWorkshopCwd(input.client, input.target.workshopCwd ?? DEFAULT_WORKSHOP_CWD);
  const cwd = input.worktreePath ?? repoPath;
  const modeId = await resolveWorkshopModeId(input.client, provider.provider, cwd);
  const workspaceId =
    input.workspaceId ??
    (input.worktreePath
      ? await ensureWorkshopBranchWorkspace(input.client, repoPath, input.worktreePath)
      : undefined);
  // Seed a clean provisional title from the user's request so sendAgentMessage does not
  // derive a provisional title from the Workshop system preamble, then switch to automatic
  // naming so <paseo-meta title="..." icon="..." /> names the chat on turn 1.
  const provisionalTitle = deriveProvisionalTitle(input.request);
  const agent = await input.client.createAgent({
    ...(provisionalTitle ? { title: provisionalTitle } : {}),
    provider: provider.provider,
    cwd,
    ...(workspaceId ? { workspaceId } : {}),
    ...(modeId ? { modeId } : {}),
  });
  await input.client.updateAgent?.(agent.id, { namingMode: "automatic" }).catch(() => undefined);
  await input.rememberAgent(agent.id, input.slug);
  return { kind: "ready", agentId: agent.id, reused: false };
}

export async function sendWorkshopEdit(input: {
  target: WorkshopTarget;
  locator: EditableLocatorContext;
  request: string;
  slug?: string;
  isFollowUp?: boolean;
  worktreePath?: string | null;
  workspaceId?: string | null;
  snapshot?: EditableElementSnapshot | null;
  extraReferences?: ReadonlyArray<Pick<EditableReferencedElement, "locator" | "snapshot">>;
  images?: EditableScreenshotAttachment[];
  getClient: (serverId: string) => WorkshopClient | null;
  rememberAgent: (agentId: string, slug: string) => Promise<void>;
}): Promise<WorkshopResult> {
  const { workshopHostId } = input.target;
  if (!workshopHostId) return { kind: "choose-host" };
  const client = input.getClient(workshopHostId);
  if (!client) return { kind: "offline" };

  const slug = input.slug ?? slugifyEditRequest(input.request);
  const worktreePath = input.worktreePath?.trim() || undefined;
  const workspaceId = input.workspaceId?.trim() || undefined;
  const resolved = await ensureWorkshopAgent({
    client,
    target: input.target,
    slug,
    request: input.request,
    isFollowUp: input.isFollowUp,
    worktreePath,
    workspaceId,
    rememberAgent: input.rememberAgent,
  });
  if (resolved.kind !== "ready") return resolved;

  const useCompactFollowUp = Boolean(input.isFollowUp && resolved.reused);
  const promptText = useCompactFollowUp
    ? buildWorkshopFollowUpPrompt(input.request, [
        { locator: input.locator, snapshot: input.snapshot },
        ...(input.extraReferences ?? []),
      ])
    : buildWorkshopPrompt(input.locator, input.request, {
        slug: input.slug,
        isFollowUp: input.isFollowUp,
        worktreePath,
        snapshot: input.snapshot,
        extraReferences: input.extraReferences,
      });
  if (input.images && input.images.length > 0) {
    await client.sendAgentMessage(resolved.agentId, promptText, { images: input.images });
  } else {
    await client.sendAgentMessage(resolved.agentId, promptText);
  }
  return { kind: "sent", agentId: resolved.agentId, slug };
}
