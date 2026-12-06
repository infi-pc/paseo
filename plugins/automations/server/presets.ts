import fs from "node:fs/promises";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  automationPresetSchema,
  type AutomationPreset,
  type AutomationRule,
  type DiscoveredPreset,
} from "../shared/contracts.js";

type PluginPaseoApi = PluginHandlerContext["paseo"];

async function canonicalPath(dirPath: string): Promise<string> {
  try {
    return await fs.realpath(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

/**
 * Strictly read-only parser for optional suggested `automations` presets in `<repoRoot>/paseo.json`.
 * Presets discovered here are NEVER auto-executed; hosts must explicitly opt in via
 * `automations.presets.enable`.
 */
export async function readRepoAutomationPresets(repoPath: string): Promise<AutomationPreset[]> {
  const configPath = path.join(repoPath, "paseo.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(configPath, "utf8")) as unknown;
  } catch {
    return [];
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const rawAutomations = (raw as Record<string, unknown>).automations;
  if (!Array.isArray(rawAutomations)) return [];

  const presets: AutomationPreset[] = [];
  const seenIds = new Set<string>();
  for (const item of rawAutomations) {
    const parsed = automationPresetSchema.safeParse(item);
    if (!parsed.success) continue;
    if (seenIds.has(parsed.data.id)) continue;
    seenIds.add(parsed.data.id);
    presets.push(parsed.data);
  }
  return presets;
}

/**
 * Discovers suggested automation presets across registered Paseo projects (and any extra
 * explicitly provided `repoPaths`) without enabling or executing any of them.
 */
export async function discoverAutomationPresets(input: {
  paseo?: PluginPaseoApi;
  existingRules: AutomationRule[];
  extraRepoPaths?: string[];
}): Promise<DiscoveredPreset[]> {
  const repoEntries = new Map<
    string,
    { repoPath: string; projectId: string | null; projectName: string }
  >();

  if (input.paseo) {
    try {
      const { projects } = await input.paseo.projects.list();
      for (const proj of projects) {
        const canonical = await canonicalPath(proj.projectRootPath);
        if (!repoEntries.has(canonical)) {
          repoEntries.set(canonical, {
            repoPath: proj.projectRootPath,
            projectId: proj.projectId,
            projectName:
              proj.projectCustomName ||
              proj.projectDisplayName ||
              path.basename(proj.projectRootPath),
          });
        }
      }
    } catch {
      // Fall back to explicit repoPaths only
    }
  }

  for (const extra of input.extraRepoPaths ?? []) {
    const resolved = path.resolve(extra);
    const canonical = await canonicalPath(resolved);
    if (!repoEntries.has(canonical)) {
      repoEntries.set(canonical, {
        repoPath: resolved,
        projectId: null,
        projectName: path.basename(resolved),
      });
    }
  }

  const rulesByRepoCanonical = new Map<string, AutomationRule[]>();
  for (const rule of input.existingRules) {
    const canonical = await canonicalPath(rule.repoPath);
    let bucket = rulesByRepoCanonical.get(canonical);
    if (!bucket) {
      bucket = [];
      rulesByRepoCanonical.set(canonical, bucket);
    }
    bucket.push(rule);
  }

  const discovered: DiscoveredPreset[] = [];
  for (const [canonical, meta] of repoEntries.entries()) {
    const presets = await readRepoAutomationPresets(meta.repoPath);
    const repoRules = rulesByRepoCanonical.get(canonical) ?? [];
    for (const preset of presets) {
      const enabledMatch = repoRules.find((r) => r.sourcePresetId === preset.id) ?? null;
      discovered.push({
        repoPath: meta.repoPath,
        projectId: meta.projectId,
        projectName: meta.projectName,
        preset,
        enabledRuleId: enabledMatch?.id ?? null,
      });
    }
  }

  return discovered;
}
