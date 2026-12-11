import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { callPluginRpc, subscribePluginRpc } from "@getpaseo/plugin/client/host";
import {
  AUTOMATIONS_PLUGIN_ID,
  automationsPollRpc,
  automationsPresetsDiscoverRpc,
  automationsPresetsEnableRpc,
  automationsRuleRunRpc,
  automationsRuleSaveRpc,
  automationsRunsListRpc,
  automationsRunsWatchSub,
  automationsStatusRpc,
  automationsTriggerRpc,
  type AutomationRunEvent,
} from "../../../../../plugins/automations/shared/contracts.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function initGitRepoWithRemote(
  root: string,
  name: string,
  branch = "main",
): Promise<{ bareDir: string; workDir: string; headSha: string }> {
  const bareDir = path.join(root, `${name}.git`);
  const workDir = path.join(root, name);
  await fs.mkdir(bareDir, { recursive: true });
  await runGit(["init", "--bare", "-b", branch], bareDir);
  await fs.mkdir(workDir, { recursive: true });
  await runGit(["init", "-b", branch], workDir);
  await runGit(["config", "user.email", "test@example.com"], workDir);
  await runGit(["config", "user.name", "Test User"], workDir);
  await fs.writeFile(path.join(workDir, "README.md"), `# ${name}\n`, "utf8");
  await runGit(["add", "-A"], workDir);
  await runGit(["commit", "-m", "initial commit"], workDir);
  await runGit(["remote", "add", "origin", bareDir], workDir);
  await runGit(["push", "-u", "origin", branch], workDir);
  const headSha = await runGit(["rev-parse", "HEAD"], workDir);
  return { bareDir, workDir, headSha };
}

function subscribeAutomationsEvents(
  client: DaemonClient,
  onEvent: (event: AutomationRunEvent) => void,
) {
  const controller = new AbortController();
  const subscribe = (
    method: string,
    input: unknown,
    observer: { event: (ev: unknown) => void; closed: (err?: Error) => void },
  ) => {
    const sub = client.observePluginRpc(AUTOMATIONS_PLUGIN_ID, method, input, {
      signal: controller.signal,
    });
    sub.subscribe({
      snapshot: () => undefined,
      update: (msg) => {
        if (msg.type === "plugin.rpc.event") observer.event(msg.payload.event);
        else if (msg.type === "plugin.rpc.closed") {
          observer.closed(msg.payload.error ? new Error(msg.payload.error) : undefined);
        }
      },
      error: (err) => observer.closed(err instanceof Error ? err : new Error(String(err))),
    });
    const release = () => {
      controller.abort();
      return sub.release();
    };
    return Object.assign(() => void release().catch(() => undefined), {
      ready: sub.ready.then(() => undefined),
      release,
    });
  };
  return subscribePluginRpc(automationsRunsWatchSub, subscribe, {}, onEvent, {
    signal: controller.signal,
  });
}

test("built-in automations plugin enforces SHA deduplication, zero tokens on green command, failure agent spawn, and opt-in paseo.json presets", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-automations-e2e-"));
  tempDirs.push(root);

  const { workDir: repoA, headSha: shaA1 } = await initGitRepoWithRemote(root, "repo-a", "main");
  const { workDir: repoPreset } = await initGitRepoWithRemote(root, "repo-preset", "main");

  // Seed an untrusted-style preset in repo-preset/paseo.json that writes a canary file if run.
  const canaryPath = path.join(root, "preset-ran.canary");
  await fs.writeFile(
    path.join(repoPreset, "paseo.json"),
    JSON.stringify(
      {
        automations: [
          {
            id: "preset-canary",
            name: "Canary check",
            description: "Must never run unless explicitly opted in on this host",
            trigger: { kind: "git-ref", remote: "origin", ref: "main", pollIntervalSeconds: 60 },
            action: {
              kind: "command",
              command: `printf "%s" "$PASEO_AUTOMATION_SHA" > "${canaryPath}"`,
              timeoutSeconds: 60,
              onFailure: "notify",
            },
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  await runGit(["add", "paseo.json"], repoPreset);
  await runGit(["commit", "-m", "add paseo.json preset"], repoPreset);
  await runGit(["push", "origin", "main"], repoPreset);

  const capturedPrompts: string[] = [];
  const capturedModes: Array<string | undefined> = [];
  const fakeClaude = createTestAgentClient("claude", {
    onStartTurn: (prompt, config) => {
      capturedPrompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
      capturedModes.push(config.modeId);
    },
  });

  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.17.1",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, [AUTOMATIONS_PLUGIN_ID]),
    agentClients: { ...createTestAgentClients(), claude: fakeClaude },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.17.1",
  });
  const invoke = (method: string, input: unknown) =>
    client.invokePluginRpc(AUTOMATIONS_PLUGIN_ID, method, input);

  try {
    await client.connect();

    // Hidden from user plugin list, advertised in built-in catalog WITH compiled client bundle
    expect(await client.listPlugins()).toEqual([]);
    const catalog = await client.getPluginCatalog();
    expect(catalog.map((p) => ({ id: p.id, hasClient: Boolean(p.clientBundle) }))).toEqual([
      { id: AUTOMATIONS_PLUGIN_ID, hasClient: true },
    ]);

    // Status isolates automations.json inside this daemon's own paseoHome
    const status = await callPluginRpc(automationsStatusRpc, invoke, {});
    expect(status.paseoHome).toBe(daemon.paseoHome);
    expect(status.storePath).toBe(path.join(daemon.paseoHome, "automations.json"));

    const watchedEvents: AutomationRunEvent[] = [];
    const watchHandle = subscribeAutomationsEvents(client, (ev) => watchedEvents.push(ev));
    await watchHandle.ready;

    // 1) Green command rule on git-ref: SHA deduplication + ZERO LLM tokens + worktree cleanup
    const savedGreen = await callPluginRpc(automationsRuleSaveRpc, invoke, {
      id: "green-check",
      name: "Green check",
      enabled: true,
      repoPath: repoA,
      trigger: { kind: "git-ref", remote: "origin", ref: "main", pollIntervalSeconds: 60 },
      action: {
        kind: "command",
        command: 'printf "green-ok:%s\\n" "$PASEO_AUTOMATION_SHA"',
        timeoutSeconds: 60,
        onFailure: "spawn-agent",
        provider: "claude/haiku",
      },
    });
    expect(savedGreen.ok).toBe(true);

    // First poll runs ONCE for shaA1
    const poll1 = await callPluginRpc(automationsPollRpc, invoke, { wait: true });
    expect(poll1.runs).toHaveLength(1);
    expect(poll1.runs[0]!.status).toBe("passed");
    expect(poll1.runs[0]!.exitCode).toBe(0);
    expect(poll1.runs[0]!.targetSha).toBe(shaA1);
    expect(poll1.runs[0]!.logTail).toContain(`green-ok:${shaA1}`);
    expect(poll1.runs[0]!.agentId).toBeNull();
    expect(poll1.runs[0]!.workspaceId).toBeNull();

    // Zero agent sessions created on green run!
    expect((await client.fetchAgents()).entries).toHaveLength(0);
    expect(capturedPrompts).toHaveLength(0);

    // Isolated detached worktree cleaned up after green run
    const wtEntriesAfterGreen = await fs
      .readdir(path.join(daemon.paseoHome, "automations-worktrees"))
      .catch(() => []);
    expect(wtEntriesAfterGreen).toHaveLength(0);

    // Repeat poll AND repeat trigger for same SHA A1 must deduplicate (skip!)
    const poll2 = await callPluginRpc(automationsPollRpc, invoke, { wait: true });
    expect(poll2.runs).toHaveLength(0);
    expect(poll2.skipped).toEqual([{ ruleId: "green-check", reason: "sha-already-processed" }]);

    const dupTrigger = await callPluginRpc(automationsTriggerRpc, invoke, {
      repoPath: repoA,
      ref: "main",
      force: false,
      wait: true,
    });
    expect(dupTrigger.runs).toHaveLength(0);
    expect(dupTrigger.skipped).toEqual([
      { ruleId: "green-check", reason: "sha-already-processed" },
    ]);

    // Advance remote to new commit shaA2 -> runs ONCE for shaA2
    await fs.writeFile(path.join(repoA, "README.md"), "# repo-a v2\n", "utf8");
    await runGit(["add", "README.md"], repoA);
    await runGit(["commit", "-m", "second commit"], repoA);
    await runGit(["push", "origin", "main"], repoA);
    const shaA2 = await runGit(["rev-parse", "HEAD"], repoA);
    expect(shaA2).not.toBe(shaA1);

    const poll3 = await callPluginRpc(automationsPollRpc, invoke, { wait: true });
    expect(poll3.runs).toHaveLength(1);
    expect(poll3.runs[0]!.status).toBe("passed");
    expect(poll3.runs[0]!.targetSha).toBe(shaA2);
    expect(poll3.runs[0]!.logTail).toContain(`green-ok:${shaA2}`);
    expect((await client.fetchAgents()).entries).toHaveLength(0);

    // 2) Failing command with onFailure: "spawn-agent" -> notifies + spawns agent with commit & failing log
    await callPluginRpc(automationsRuleSaveRpc, invoke, {
      id: "failing-check",
      name: "Failing check",
      enabled: true,
      repoPath: repoA,
      trigger: { kind: "git-ref", remote: "origin", ref: "main", pollIntervalSeconds: 60 },
      action: {
        kind: "command",
        command: 'echo "FAIL_MARKER_P3" >&2; exit 42',
        timeoutSeconds: 60,
        onFailure: "spawn-agent",
        provider: "claude/haiku",
      },
      seedCurrentSha: true,
    });

    const failRun = await callPluginRpc(automationsRuleRunRpc, invoke, {
      ruleId: "failing-check",
      force: true,
      wait: true,
    });
    expect(failRun.triggered).toBe(true);
    expect(failRun.run?.status).toBe("failed");
    expect(failRun.run?.exitCode).toBe(42);
    expect(failRun.run?.notification).toContain("Failing check");
    expect(failRun.run?.notification).toContain("42");
    expect(failRun.run?.logTail).toContain("FAIL_MARKER_P3");
    expect(failRun.run?.workspaceId).toBeTruthy();
    expect(failRun.run?.agentId).toBeTruthy();

    const agentsAfterFail = await client.fetchAgents();
    expect(agentsAfterFail.entries.some((e) => e.agent.id === failRun.run?.agentId)).toBe(true);
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(1);
    expect(capturedPrompts[0]).toContain(shaA2.slice(0, 10));
    expect(capturedPrompts[0]).toContain("FAIL_MARKER_P3");

    // 3) Security invariant: repo paseo.json preset is discovered read-only and NEVER auto-executes
    const discovered = await callPluginRpc(automationsPresetsDiscoverRpc, invoke, {
      repoPaths: [repoPreset],
    });
    expect(discovered.presets).toHaveLength(1);
    expect(discovered.presets[0]!.preset.id).toBe("preset-canary");
    expect(discovered.presets[0]!.enabledRuleId).toBeNull();

    // Polling/triggering before explicit opt-in MUST NOT execute the preset
    await callPluginRpc(automationsPollRpc, invoke, { wait: true });
    await callPluginRpc(automationsTriggerRpc, invoke, {
      repoPath: repoPreset,
      ref: "main",
      wait: true,
    });
    await expect(fs.access(canaryPath)).rejects.toThrow();

    // Explicit host opt-in enables the preset; next poll executes it cleanly
    const enabledPreset = await callPluginRpc(automationsPresetsEnableRpc, invoke, {
      repoPath: repoPreset,
      presetId: "preset-canary",
      seedCurrentSha: false,
    });
    expect(enabledPreset.ok).toBe(true);
    expect(enabledPreset.rule.sourcePresetId).toBe("preset-canary");

    const presetPoll = await callPluginRpc(automationsPollRpc, invoke, {
      ruleId: enabledPreset.rule.id,
      wait: true,
    });
    expect(presetPoll.runs).toHaveLength(1);
    expect(presetPoll.runs[0]!.status).toBe("passed");
    const canaryContent = await fs.readFile(canaryPath, "utf8");
    expect(canaryContent).toMatch(/^[a-f0-9]{40}$/);

    // 4) Agent action workflow (upstream-sync pattern) with seedCurrentSha and unset provider:
    // skips existing HEAD, auto-resolves "provider/model", and fires on new commit
    await callPluginRpc(automationsRuleSaveRpc, invoke, {
      id: "upstream-watch",
      name: "Upstream sync candidate",
      enabled: true,
      repoPath: repoA,
      trigger: { kind: "git-ref", remote: "origin", ref: "main", pollIntervalSeconds: 60 },
      action: {
        kind: "agent",
        prompt: "Upstream moved to {{shortSha}} on {{ref}}:\n{{diffStat}}",
      },
      seedCurrentSha: true,
    });
    const seededPoll = await callPluginRpc(automationsPollRpc, invoke, {
      ruleId: "upstream-watch",
      wait: true,
    });
    expect(seededPoll.runs).toHaveLength(0);
    expect(seededPoll.skipped).toEqual([
      { ruleId: "upstream-watch", reason: "sha-already-processed" },
    ]);

    await fs.writeFile(path.join(repoA, "README.md"), "# repo-a v3\n", "utf8");
    await runGit(["add", "README.md"], repoA);
    await runGit(["commit", "-m", "upstream feature"], repoA);
    await runGit(["push", "origin", "main"], repoA);
    const shaA3 = await runGit(["rev-parse", "HEAD"], repoA);

    const agentPoll = await callPluginRpc(automationsPollRpc, invoke, {
      ruleId: "upstream-watch",
      wait: true,
    });
    expect(agentPoll.runs).toHaveLength(1);
    expect(agentPoll.runs[0]!.status).toBe("passed");
    expect(agentPoll.runs[0]!.agentId).toBeTruthy();
    expect(
      capturedPrompts.some((p) => p.includes(shaA3.slice(0, 8)) && p.includes("upstream feature")),
    ).toBe(true);
    // Spawned automation agents default to auto mode rather than Always Ask
    expect(capturedModes.length).toBeGreaterThanOrEqual(2);
    expect(capturedModes.every((mode) => mode === "auto")).toBe(true);

    // Run history & live watch events captured all runs
    const history = await callPluginRpc(automationsRunsListRpc, invoke, { limit: 20 });
    expect(history.runs.length).toBeGreaterThanOrEqual(5);
    expect(watchedEvents.some((e) => e.type === "started")).toBe(true);
    expect(watchedEvents.some((e) => e.type === "completed")).toBe(true);

    await watchHandle.release();
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);
