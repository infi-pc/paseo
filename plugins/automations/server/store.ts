import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  automationRuleSchema,
  automationRunSchema,
  type AutomationRule,
  type AutomationRun,
} from "../shared/contracts.js";

const AUTOMATIONS_STORE_SCHEMA_VERSION = 1 as const;
const DEFAULT_MAX_RUN_HISTORY = 200;

const automationsStoreSchema = z.object({
  schemaVersion: z.literal(AUTOMATIONS_STORE_SCHEMA_VERSION).default(1),
  rules: z.array(automationRuleSchema).default([]),
  lastSeenShaByRule: z.record(z.string(), z.string()).default({}),
  lastCronMinuteByRule: z.record(z.string(), z.string()).default({}),
  runs: z.array(automationRunSchema).default([]),
});

export type AutomationsStoreState = z.infer<typeof automationsStoreSchema>;

export function resolveAutomationsPaseoHome(serverPaseoHome?: string): string {
  if (serverPaseoHome && serverPaseoHome.trim().length > 0) {
    return path.resolve(serverPaseoHome);
  }
  const envHome = process.env.PASEO_HOME?.trim();
  if (envHome && envHome.length > 0) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), ".paseo");
}

function emptyStoreState(): AutomationsStoreState {
  return {
    schemaVersion: AUTOMATIONS_STORE_SCHEMA_VERSION,
    rules: [],
    lastSeenShaByRule: {},
    lastCronMinuteByRule: {},
    runs: [],
  };
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, filePath);
}

/**
 * Serialized async JSON store persisting host-local automation rules, SHA high-water marks,
 * cron minute dedup keys, and bounded run history at `<paseoHome>/automations.json`.
 */
export class AutomationsStore {
  readonly paseoHome: string;
  readonly filePath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(paseoHome: string) {
    this.paseoHome = path.resolve(paseoHome);
    this.filePath = path.join(this.paseoHome, "automations.json");
  }

  async read(): Promise<AutomationsStoreState> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, "utf8")) as unknown;
      const parsed = automationsStoreSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
      return emptyStoreState();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyStoreState();
      }
      return emptyStoreState();
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async update<T>(
    mutator: (state: AutomationsStoreState) => T | Promise<T>,
  ): Promise<{ state: AutomationsStoreState; result: T }> {
    return this.enqueue(async () => {
      const state = await this.read();
      const result = await mutator(state);
      await writeJsonAtomic(this.filePath, state);
      return { state, result };
    });
  }

  async upsertRule(rule: AutomationRule, seededSha?: string | null): Promise<AutomationRule> {
    const { result } = await this.update((state) => {
      const idx = state.rules.findIndex((r) => r.id === rule.id);
      if (idx >= 0) {
        state.rules[idx] = rule;
      } else {
        state.rules.push(rule);
      }
      if (seededSha) {
        state.lastSeenShaByRule[rule.id] = seededSha;
      }
      return rule;
    });
    return result;
  }

  async deleteRule(ruleId: string): Promise<boolean> {
    const { result } = await this.update((state) => {
      const prevLen = state.rules.length;
      state.rules = state.rules.filter((r) => r.id !== ruleId);
      delete state.lastSeenShaByRule[ruleId];
      delete state.lastCronMinuteByRule[ruleId];
      return state.rules.length < prevLen;
    });
    return result;
  }

  async setLastSeenSha(ruleId: string, sha: string): Promise<void> {
    await this.update((state) => {
      state.lastSeenShaByRule[ruleId] = sha;
    });
  }

  async setLastCronMinute(ruleId: string, minuteKey: string): Promise<void> {
    await this.update((state) => {
      state.lastCronMinuteByRule[ruleId] = minuteKey;
    });
  }

  async upsertRun(run: AutomationRun, maxRuns = DEFAULT_MAX_RUN_HISTORY): Promise<void> {
    await this.update((state) => {
      const idx = state.runs.findIndex((r) => r.runId === run.runId);
      if (idx >= 0) {
        state.runs[idx] = run;
      } else {
        state.runs.unshift(run);
      }
      if (state.runs.length > maxRuns) {
        state.runs.length = maxRuns;
      }
    });
  }
}
