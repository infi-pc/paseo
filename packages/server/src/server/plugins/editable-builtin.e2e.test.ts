import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { callPluginRpc, subscribePluginRpc } from "@getpaseo/plugin/client/host";
import {
  EDITABLE_PLUGIN_ID,
  editableJobStartRpc,
  editableJobWatchSub,
  editableStatusRpc,
  editableWipCreateRpc,
  editableWipDiscardRpc,
  editableWipUpdateMetaRpc,
  editableWipsListRpc,
  type EditableJobEvent,
} from "../../../../../plugins/editable/shared/contracts.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const editableCliDist = path.join(repoRoot, "packages/editable-cli/dist/index.js");

const tempDirs: string[] = [];
const prevEnv = {
  EDITABLE_PASEO_HOME: process.env.EDITABLE_PASEO_HOME,
  PASEO_ED_CLI: process.env.PASEO_ED_CLI,
};

afterEach(async () => {
  if (prevEnv.EDITABLE_PASEO_HOME === undefined) delete process.env.EDITABLE_PASEO_HOME;
  else process.env.EDITABLE_PASEO_HOME = prevEnv.EDITABLE_PASEO_HOME;
  if (prevEnv.PASEO_ED_CLI === undefined) delete process.env.PASEO_ED_CLI;
  else process.env.PASEO_ED_CLI = prevEnv.PASEO_ED_CLI;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createCliWrapper(rootDir: string): Promise<string> {
  const wrapperPath = path.join(rootDir, "paseo-ed-wrapper.sh");
  const script = `#!/bin/sh\nexec "${process.execPath}" "${editableCliDist}" "$@"\n`;
  await fs.writeFile(wrapperPath, script, { mode: 0o755 });
  return wrapperPath;
}

async function watchJobToCompletion(
  client: DaemonClient,
  jobId: string,
): Promise<EditableJobEvent[]> {
  const events: EditableJobEvent[] = [];
  await new Promise<void>((resolve, reject) => {
    const controller = new AbortController();
    const subscribe = (
      method: string,
      input: unknown,
      observer: { event: (ev: unknown) => void; closed: (err?: Error) => void },
    ) => {
      const sub = client.observePluginRpc(EDITABLE_PLUGIN_ID, method, input, {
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

    const handle = subscribePluginRpc(
      editableJobWatchSub,
      subscribe,
      { jobId },
      (ev) => {
        events.push(ev);
      },
      {
        signal: controller.signal,
        onClosed: ({ error }) => {
          if (error) reject(error);
          else resolve();
        },
      },
    );
    void handle.ready.catch(reject);
  });
  return events;
}

test("built-in editable plugin manages real Meta workspaces, migrates legacy branches, and streams stage/ship jobs with pluginsEnabled: false", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-editable-plugin-e2e-"));
  tempDirs.push(root);

  const originBare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const edHome = path.join(root, "editable-home");
  await fs.mkdir(originBare, { recursive: true });
  await runGit(["init", "--bare", "-b", "paseo-customizations"], originBare);
  await fs.mkdir(path.join(seed, "packages/app/src"), { recursive: true });
  await runGit(["init", "-b", "paseo-customizations"], seed);
  await runGit(["config", "user.email", "test@example.com"], seed);
  await runGit(["config", "user.name", "Test User"], seed);
  await fs.writeFile(path.join(seed, ".gitignore"), "packages/app/dist/\n");
  await fs.writeFile(path.join(seed, "packages/app/src/app.tsx"), "export const v = 1;\n");
  await runGit(["add", "-A"], seed);
  await runGit(["commit", "-m", "init"], seed);
  await runGit(["remote", "add", "origin", originBare], seed);
  await runGit(["push", "-u", "origin", "paseo-customizations"], seed);

  const cliWrapper = await createCliWrapper(root);
  process.env.EDITABLE_PASEO_HOME = edHome;
  process.env.PASEO_ED_CLI = cliWrapper;

  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.17.1",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, [EDITABLE_PLUGIN_ID]),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.17.1",
  });
  const invoke = (method: string, input: unknown) =>
    client.invokePluginRpc(EDITABLE_PLUGIN_ID, method, input);

  try {
    await client.connect();

    // Hidden from user plugin list, advertised in built-in catalog with no client bundle
    expect(await client.listPlugins()).toEqual([]);
    const catalog = await client.getPluginCatalog();
    expect(catalog.map((p) => ({ id: p.id, hasClient: Boolean(p.clientBundle) }))).toEqual([
      { id: EDITABLE_PLUGIN_ID, hasClient: false },
    ]);

    // Uninitialized home reports cleanly without crashing
    const beforeInit = await callPluginRpc(editableStatusRpc, invoke, {});
    expect(beforeInit.initialized).toBe(false);
    expect(beforeInit.cliPath).toBe(cliWrapper);

    // Initialize isolated editable home via pinned CLI wrapper
    await execFileAsync(
      cliWrapper,
      ["init", "--repo", originBare, "--branch", "paseo-customizations", "--json"],
      { env: { ...process.env, EDITABLE_PASEO_HOME: edHome } },
    );
    const afterInit = await callPluginRpc(editableStatusRpc, invoke, {});
    expect(afterInit.initialized).toBe(true);
    expect(afterInit.baseBranch).toBe("paseo-customizations");

    // 1) Create WIP via plugin -> creates real Meta-Daemon workspace with metadata.editable
    const created = await callPluginRpc(editableWipCreateRpc, invoke, {
      slug: "pill-polish",
      summary: "Polish editable status pill",
    });
    expect(created.ok).toBe(true);
    expect(created.workspaceId).toBeTruthy();
    expect(created.worktreePath).toBe(path.join(edHome, "worktrees", "pill-polish"));

    // Update metadata on the real Meta-Daemon workspace
    const updated = await callPluginRpc(editableWipUpdateMetaRpc, invoke, {
      slug: "pill-polish",
      workspaceId: created.workspaceId ?? undefined,
      patch: { title: "Pill Polish", icon: "✨", agentId: "agt-123" },
    });
    expect(updated.ok).toBe(true);

    // 2) Seed a legacy branches/<slug>.json alongside a git worktree -> list migrates it once!
    await execFileAsync(cliWrapper, ["wip", "create", "legacy-wip", "--json"], {
      env: { ...process.env, EDITABLE_PASEO_HOME: edHome },
    });
    const list1 = await callPluginRpc(editableWipsListRpc, invoke, {});
    expect(list1.migratedCount).toBe(1);
    expect(list1.wips.map((w) => w.slug).sort()).toEqual(["legacy-wip", "pill-polish"]);
    const migrated = list1.wips.find((w) => w.slug === "legacy-wip")!;
    expect(migrated.workspaceId).toBeTruthy();
    // Legacy file archived cleanly under branches/.migrated/
    await expect(
      fs.access(path.join(edHome, "branches", ".migrated", "legacy-wip.json")),
    ).resolves.toBeUndefined();

    // Verify metadata actually lives on the real Meta-Daemon workspace record
    const wsPage = await client.fetchWorkspaces();
    const pillWs = wsPage.entries.find((w) => w.id === created.workspaceId);
    expect(pillWs?.metadata?.editable).toMatchObject({
      slug: "pill-polish",
      title: "Pill Polish",
      icon: "✨",
      agentId: "agt-123",
    });

    // 3) Edit WIP, stream `stage` via job.start + job.watch -> updates Meta workspace metadata!
    const wtDir = created.worktreePath!;
    await fs.writeFile(path.join(wtDir, "packages/app/src/pill.tsx"), "export const p = 2;\n");
    await fs.mkdir(path.join(wtDir, "packages/app/dist"), { recursive: true });
    await fs.writeFile(path.join(wtDir, "packages/app/dist/index.html"), "<html>pill</html>");

    const stageStart = await callPluginRpc(editableJobStartRpc, invoke, {
      kind: "stage",
      slug: "pill-polish",
      workspaceId: created.workspaceId ?? undefined,
      summary: "Polish status pill styling",
      skipVerify: true,
      skipExport: true,
    });
    expect(stageStart.ok).toBe(true);
    const stageEvents = await watchJobToCompletion(client, stageStart.jobId!);
    expect(stageEvents.some((e) => e.event === "progress")).toBe(true);
    const stageDone = stageEvents.at(-1)!;
    expect(stageDone.event).toBe("done");
    expect(stageDone.result?.ok).toBe(true);

    const listAfterStage = await callPluginRpc(editableWipsListRpc, invoke, {});
    const stagedWip = listAfterStage.wips.find((w) => w.slug === "pill-polish")!;
    expect(stagedWip.status).toBe("ready");
    expect(stagedWip.releaseDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(stagedWip.canFastForward).toBe(true);
    expect(stagedWip.diffStat?.additions).toBeGreaterThan(0);

    // 4) Stream human `ship` bound to (sourceSha, releaseDigest) -> lands + archives Meta workspace!
    const shipStart = await callPluginRpc(editableJobStartRpc, invoke, {
      kind: "ship",
      slug: "pill-polish",
      workspaceId: created.workspaceId ?? undefined,
      expectSha: stagedWip.headSha,
      expectUiDigest: stagedWip.releaseDigest ?? undefined,
      push: true,
      skipVerify: true,
      skipExport: true,
    });
    expect(shipStart.ok).toBe(true);
    const shipEvents = await watchJobToCompletion(client, shipStart.jobId!);
    expect(shipEvents.some((e) => e.event === "progress")).toBe(true);
    const shipDone = shipEvents.at(-1)!;
    expect(shipDone.event).toBe("done");
    expect(shipDone.result).toMatchObject({
      ok: true,
      fastForwarded: true,
      pushed: true,
      cleanedWorktree: true,
    });

    // Shipped workspace is archived and removed from active list
    const listAfterShip = await callPluginRpc(editableWipsListRpc, invoke, {});
    expect(listAfterShip.wips.map((w) => w.slug)).toEqual(["legacy-wip"]);

    // 5) Discard legacy-wip via plugin -> removes worktree & archives Meta workspace
    const discarded = await callPluginRpc(editableWipDiscardRpc, invoke, {
      slug: "legacy-wip",
      workspaceId: migrated.workspaceId ?? undefined,
    });
    expect(discarded.ok).toBe(true);
    expect(discarded.archivedWorkspaceId).toBe(migrated.workspaceId);
    const listFinal = await callPluginRpc(editableWipsListRpc, invoke, {});
    expect(listFinal.wips).toEqual([]);
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);
