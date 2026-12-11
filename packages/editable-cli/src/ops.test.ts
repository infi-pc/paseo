import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EDITABLE_READER_VERSION,
  EDITABLE_STATE_SCHEMA_VERSION,
  getEditablePaths,
  writeJsonAtomic,
} from "@getpaseo/editable-core";
import { buildEditableCheckPlan, runUnifiedCheck } from "./check.js";
import { runEditableGc } from "./gc.js";
import {
  formatSwapCommand,
  parseCodesignIdentities,
  selectPreferredIdentity,
  swapMacAppBundle,
} from "./rebuild-desktop.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeDigest(ch: string): string {
  return ch.repeat(64);
}

async function createFakeRelease(
  surfaceDir: string,
  digest: string,
  createdAtIso: string,
  payloadBytes = 128,
): Promise<string> {
  const dir = path.join(surfaceDir, digest);
  await fs.mkdir(path.join(dir, "files"), { recursive: true });
  await fs.writeFile(path.join(dir, "files", "bundle.js"), "x".repeat(payloadBytes), "utf8");
  await writeJsonAtomic(path.join(dir, "manifest.json"), {
    schemaVersion: 1,
    payload: {
      createdAt: createdAtIso,
      releaseDigest: digest,
    },
  });
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("paseo-ed gc", () => {
  it("preserves active, lastKnownGood, channel, wip-index, ship-state, and newest N releases", async () => {
    const home = await makeTempDir("ed-gc-");
    const paths = getEditablePaths(home);

    const activeUi = fakeDigest("a");
    const lkgUi = fakeDigest("b");
    const channelUi = fakeDigest("c");
    const wipUi = fakeDigest("d");
    const shipUi = fakeDigest("e");
    const recentUi = fakeDigest("f");
    const staleUi = fakeDigest("0");

    const activeDaemon = fakeDigest("1");
    const lkgDaemon = fakeDigest("2");
    const staleDaemon = fakeDigest("3");

    await createFakeRelease(paths.electronReleasesDir, staleUi, "2026-01-01T00:00:00.000Z", 500);
    await createFakeRelease(paths.electronReleasesDir, activeUi, "2026-01-02T00:00:00.000Z");
    await createFakeRelease(paths.electronReleasesDir, lkgUi, "2026-01-03T00:00:00.000Z");
    await createFakeRelease(paths.electronReleasesDir, channelUi, "2026-01-04T00:00:00.000Z");
    await createFakeRelease(paths.electronReleasesDir, wipUi, "2026-01-05T00:00:00.000Z");
    await createFakeRelease(paths.electronReleasesDir, shipUi, "2026-01-06T00:00:00.000Z");
    await createFakeRelease(paths.electronReleasesDir, recentUi, "2026-02-01T00:00:00.000Z");

    await createFakeRelease(paths.daemonReleasesDir, staleDaemon, "2026-01-01T00:00:00.000Z", 700);
    await createFakeRelease(paths.daemonReleasesDir, activeDaemon, "2026-01-02T00:00:00.000Z");
    await createFakeRelease(paths.daemonReleasesDir, lkgDaemon, "2026-01-03T00:00:00.000Z");

    await writeJsonAtomic(paths.deviceStatePath, {
      schemaVersion: EDITABLE_STATE_SCHEMA_VERSION,
      minReaderVersion: EDITABLE_READER_VERSION,
      activeDigest: activeUi,
      lastKnownGoodDigest: lkgUi,
      quarantinedDigests: [],
      previewUrl: null,
      activeGeneration: 2,
      activeDaemonDigest: activeDaemon,
      lastKnownGoodDaemonDigest: lkgDaemon,
    });

    await writeJsonAtomic(paths.electronChannelPath, {
      payload: {
        surfaces: {
          "electron-web": { releaseDigest: channelUi },
        },
      },
    });

    await writeJsonAtomic(paths.wipIndexPath, {
      payload: {
        branches: [{ slug: "demo", releaseDigest: wipUi, daemonReleaseDigest: null }],
      },
    });

    await writeJsonAtomic(path.join(home, "ship-state", "inflight.json"), {
      schemaVersion: 1,
      electronReleaseDigest: shipUi,
    });

    // Dry-run with keep=1: only staleUi and staleDaemon should be eligible for removal
    const dry = await runEditableGc({ paths, dryRun: true, keep: 1 });
    expect(dry.dryRun).toBe(true);
    expect(dry.removedReleases.map((r) => r.digest).sort()).toEqual([staleUi, staleDaemon].sort());
    expect(dry.bytesFreed).toBeGreaterThan(1200);
    // Dry-run must not delete anything
    await expect(fs.access(path.join(paths.electronReleasesDir, staleUi))).resolves.toBeUndefined();

    // Real run deletes ONLY unreferenced releases
    const real = await runEditableGc({ paths, dryRun: false, keep: 1 });
    expect(real.removedReleases.map((r) => r.digest).sort()).toEqual([staleUi, staleDaemon].sort());
    await expect(fs.access(path.join(paths.electronReleasesDir, staleUi))).rejects.toThrow();
    await expect(fs.access(path.join(paths.daemonReleasesDir, staleDaemon))).rejects.toThrow();
    for (const kept of [activeUi, lkgUi, channelUi, wipUi, shipUi, recentUi]) {
      await expect(fs.access(path.join(paths.electronReleasesDir, kept))).resolves.toBeUndefined();
    }
    for (const kept of [activeDaemon, lkgDaemon]) {
      await expect(fs.access(path.join(paths.daemonReleasesDir, kept))).resolves.toBeUndefined();
    }
  });

  it("cleans stale temp staging dirs while preserving staged .app bundles by default", async () => {
    const home = await makeTempDir("ed-gc-staging-");
    const paths = getEditablePaths(home);
    const stagingDir = path.join(home, "staging");
    await fs.mkdir(path.join(stagingDir, "electron-old"), { recursive: true });
    await fs.writeFile(path.join(stagingDir, "electron-old", "a.bin"), "hello");
    await fs.mkdir(path.join(stagingDir, "rebuild-fresh"), { recursive: true });
    await fs.mkdir(path.join(stagingDir, "Paseo-old.app"), { recursive: true });
    await fs.mkdir(path.join(stagingDir, "Paseo-new.app"), { recursive: true });

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 3 * 60 * 60 * 1000);
    const recentTime = new Date(nowMs - 5 * 60 * 1000);
    await fs.utimes(path.join(stagingDir, "electron-old"), oldTime, oldTime);
    await fs.utimes(path.join(stagingDir, "Paseo-old.app"), oldTime, oldTime);
    await fs.utimes(path.join(stagingDir, "Paseo-new.app"), recentTime, recentTime);

    const res = await runEditableGc({ paths, dryRun: false, keep: 1, nowMs });
    expect(res.removedStaging.map((s) => s.name)).toEqual(["electron-old"]);
    expect(res.keptStaging.map((s) => s.name).sort()).toEqual([
      "Paseo-new.app",
      "Paseo-old.app",
      "rebuild-fresh",
    ]);

    const withApps = await runEditableGc({
      paths,
      dryRun: false,
      keep: 1,
      includeApps: true,
      nowMs,
    });
    expect(withApps.removedStaging.map((s) => s.name)).toEqual(["Paseo-old.app"]);
    expect(withApps.keptStaging.map((s) => s.name).sort()).toEqual([
      "Paseo-new.app",
      "rebuild-fresh",
    ]);
  });

  it("fails closed when device-state.json requires a newer reader version", async () => {
    const home = await makeTempDir("ed-gc-future-");
    const paths = getEditablePaths(home);
    await writeJsonAtomic(paths.deviceStatePath, {
      schemaVersion: 99,
      minReaderVersion: 99,
      activeDigest: null,
      lastKnownGoodDigest: null,
      quarantinedDigests: [],
      previewUrl: null,
      activeGeneration: 0,
    });

    await expect(runEditableGc({ paths, dryRun: true })).rejects.toThrow(/reader version/i);
  });
});

describe("paseo-ed check", () => {
  it("builds merged monorepo check plan and includes playwright only when requested", async () => {
    const root = await makeTempDir("ed-check-plan-");
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.mkdir(path.join(root, "plugins"), { recursive: true });
    await fs.mkdir(path.join(root, "packages/server/src/server/plugins/builtin"), {
      recursive: true,
    });
    await fs.mkdir(path.join(root, "packages/desktop"), { recursive: true });
    await fs.mkdir(path.join(root, "packages/app"), { recursive: true });
    await fs.writeFile(path.join(root, "scripts/builtin-plugins-dist.test.mjs"), "");
    await fs.writeFile(path.join(root, "plugins/package.json"), "{}");
    await fs.writeFile(
      path.join(root, "packages/server/src/server/plugins/builtin/index.test.ts"),
      "",
    );
    await fs.writeFile(path.join(root, "packages/desktop/package.json"), "{}");
    await fs.writeFile(path.join(root, "packages/app/package.json"), "{}");

    const fastPlan = await buildEditableCheckPlan(root, { playwright: false });
    expect(fastPlan.map((s) => s.name)).toEqual([
      "typecheck:all",
      "lint",
      "format:check",
      "test:editable",
      "test:scripts",
      "test:builtin-plugins",
      "test:server:plugins",
      "test:desktop:editable",
      "test:app:editable",
    ]);

    const fullPlan = await buildEditableCheckPlan(root, { playwright: true });
    expect(fullPlan.map((s) => s.name)).toContain("test:e2e:smoke");
  });

  it("runs steps in an isolated temp PASEO_HOME and respects failFast", async () => {
    const root = await makeTempDir("ed-check-run-");
    const seenHomes = new Set<string>();
    const executed: string[] = [];

    const res = await runUnifiedCheck({
      worktreeDir: root,
      failFast: true,
      execStep: async (step, env) => {
        executed.push(step.name);
        if (env.PASEO_HOME) seenHomes.add(env.PASEO_HOME);
        const ok = step.name !== "lint";
        return {
          name: step.name,
          command: `${step.cmd} ${step.args.join(" ")}`,
          ok,
          durationMs: 5,
          stdout: ok ? "ok" : "",
          stderr: ok ? "" : "lint failed",
        };
      },
    });

    expect(res.ok).toBe(false);
    expect(executed).toEqual(["typecheck:all", "lint"]);
    expect(seenHomes.size).toBe(1);
    const [tempHome] = Array.from(seenHomes);
    expect(tempHome).toContain("editable-paseo-check-home-");
    // Temp PASEO_HOME must be cleaned up after check finishes
    await expect(fs.access(tempHome!)).rejects.toThrow();
  });
});

describe("paseo-ed rebuild-desktop helpers", () => {
  it("parses and prioritizes macOS codesigning identities", () => {
    const sample = [
      '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Apple Development: Alice (TEAM1)"',
      '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Developer ID Application: Alice (TEAM1)"',
      "     2 valid identities found",
    ].join("\n");
    const parsed = parseCodesignIdentities(sample);
    expect(parsed).toHaveLength(2);
    expect(selectPreferredIdentity(parsed)?.sha1).toBe("BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB");
    expect(selectPreferredIdentity([parsed[0]!])?.sha1).toBe(
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    );
  });

  it("formats shell-safe swap commands and performs APFS CoW backup + swap", async () => {
    const dir = await makeTempDir("ed-rebuild-swap-");
    const staged = path.join(dir, "Paseo-new.app");
    const target = path.join(dir, "Paseo.app");
    const backup = path.join(dir, "Paseo Backup.app");

    await fs.mkdir(staged, { recursive: true });
    await fs.writeFile(path.join(staged, "version.txt"), "new-build", "utf8");
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "version.txt"), "old-build", "utf8");

    const cmd = formatSwapCommand({
      stagedAppPath: staged,
      targetAppPath: target,
      backupPath: backup,
      workshopHome: "/tmp/paseo workshop",
    });
    expect(cmd).toContain("cp -cR");
    expect(cmd).toContain("Paseo Backup.app");
    expect(cmd).toContain("'/tmp/paseo workshop'");
    expect(cmd).toContain("daemon stop");

    await swapMacAppBundle({
      stagedAppPath: staged,
      targetAppPath: target,
      backupPath: backup,
      skipLifecycle: true,
    });
    expect(await fs.readFile(path.join(target, "version.txt"), "utf8")).toBe("new-build");
    expect(await fs.readFile(path.join(backup, "version.txt"), "utf8")).toBe("old-build");
  });
});
