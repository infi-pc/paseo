import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type EditableConfig, type EditableHomePaths } from "@getpaseo/editable-core";
import { cloneDirectoryCow } from "./clonefile.js";
import { bootstrapWorktreeDependencies, getHeadSha, runGit } from "./git.js";
import { emitProgress } from "./progress.js";

const execFileAsync = promisify(execFile);

interface CodesignIdentity {
  sha1: string;
  name: string;
}

interface RebuildStepRecord {
  name: string;
  durationMs: number;
  ok: boolean;
}

interface RebuildDesktopOptions {
  paths: EditableHomePaths;
  config: EditableConfig | null;
  ref?: string;
  cwd?: string;
  identity?: string;
  unsigned?: boolean;
  outPath?: string;
  skipSmoke?: boolean;
  swap?: boolean;
  targetAppPath?: string;
  backupPath?: string;
  progress?: boolean;
}

interface RebuildDesktopResult {
  ok: true;
  sourceSha: string;
  ref: string;
  identity: string | null;
  stagedAppPath: string;
  swapped: boolean;
  targetAppPath: string;
  backupPath: string;
  smokeRan: boolean;
  steps: RebuildStepRecord[];
  swapCommand: string;
  durationMs: number;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildToolEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const nodeBin = path.dirname(process.execPath);
  const currentPath = extra?.PATH ?? process.env.PATH ?? "";
  let nextPath = currentPath;
  if (!currentPath.split(path.delimiter).includes(nodeBin)) {
    nextPath = currentPath ? `${nodeBin}${path.delimiter}${currentPath}` : nodeBin;
  }
  return { ...process.env, ...extra, PATH: nextPath };
}

/**
 * Parses `security find-identity -v -p codesigning` output into structured identities.
 */
export function parseCodesignIdentities(stdout: string): CodesignIdentity[] {
  const results: CodesignIdentity[] = [];
  const lineRe = /^\s*\d+\)\s+([A-F0-9]{40})\s+"([^"]+)"/i;
  for (const line of stdout.split(/\r?\n/)) {
    const match = lineRe.exec(line);
    if (!match) continue;
    results.push({ sha1: match[1]!.toUpperCase(), name: match[2]! });
  }
  return results;
}

/**
 * Selects the preferred local macOS codesigning identity (Developer ID Application or Apple Development).
 */
export function selectPreferredIdentity(identities: CodesignIdentity[]): CodesignIdentity | null {
  const devId = identities.find((id) => id.name.startsWith("Developer ID Application:"));
  if (devId) return devId;
  const appleDev = identities.find((id) => id.name.startsWith("Apple Development:"));
  if (appleDev) return appleDev;
  return identities[0] ?? null;
}

async function detectMacCodesignIdentity(): Promise<CodesignIdentity | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync(
      "security",
      ["find-identity", "-v", "-p", "codesigning"],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    return selectPreferredIdentity(parseCodesignIdentities(stdout));
  } catch {
    return null;
  }
}

export function formatSwapCommand(options: {
  stagedAppPath: string;
  targetAppPath: string;
  backupPath: string;
  workshopHome?: string | null;
}): string {
  const staged = shellQuote(options.stagedAppPath);
  const target = shellQuote(options.targetAppPath);
  const backup = shellQuote(options.backupPath);
  const lines = [
    `osascript -e 'quit app "Paseo"' || true`,
    `sleep 2`,
    `rm -rf ${backup} && cp -cR ${target} ${backup}`,
    `rm -rf ${target} && cp -cR ${staged} ${target}`,
  ];
  if (options.workshopHome) {
    lines.push(
      `PASEO_HOME=${shellQuote(options.workshopHome)} ${shellQuote(path.join(options.targetAppPath, "Contents/Resources/bin/paseo"))} daemon stop || true`,
    );
  }
  lines.push(`open ${target}`);
  return lines.join(" && \\\n  ");
}

async function runTrackedStep(
  steps: RebuildStepRecord[],
  name: string,
  fn: () => Promise<void>,
): Promise<void> {
  const start = Date.now();
  try {
    await fn();
    steps.push({ name, durationMs: Date.now() - start, ok: true });
  } catch (err) {
    steps.push({ name, durationMs: Date.now() - start, ok: false });
    throw err;
  }
}

async function runExec(
  cmd: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync(cmd, args, {
      cwd,
      env: buildToolEnv(env),
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const tail = [e.stderr, e.stdout].filter(Boolean).join("\n").slice(-4000);
    throw new Error(`${cmd} ${args.join(" ")} failed: ${tail || e.message || String(err)}`, {
      cause: err,
    });
  }
}

async function assertPathExists(filePath: string, label: string): Promise<void> {
  try {
    await fs.access(filePath);
  } catch (err) {
    throw new Error(`Missing ${label}: ${filePath}`, { cause: err });
  }
}

/**
 * Verifies the packaged macOS bundle contains the bundled `paseo-ed` shim and built-in plugins,
 * and confirms `paseo-ed` handles clean homes and fails closed without clobbering future schema state.
 */
async function runPackagedRecoverySmoke(appPath: string): Promise<void> {
  const binDir = path.join(appPath, "Contents", "Resources", "bin");
  const paseoEdBin = path.join(binDir, "paseo-ed");
  const editablePluginEntry = path.join(
    appPath,
    "Contents",
    "Resources",
    "builtin-plugins",
    "editable",
    "index.server.ts",
  );
  await assertPathExists(paseoEdBin, "bundled paseo-ed CLI");
  await assertPathExists(editablePluginEntry, "bundled editable built-in plugin");

  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-rebuild-recovery-"));
  try {
    const { stdout } = await runExec(paseoEdBin, ["status", "--json"], tempHome, {
      EDITABLE_PASEO_HOME: tempHome,
    });
    const parsed = JSON.parse(stdout) as { initialized?: boolean };
    if (parsed.initialized !== false) {
      throw new Error(`Expected uninitialized temp home from bundled paseo-ed, got: ${stdout}`);
    }

    const futureState = JSON.stringify({
      schemaVersion: 99,
      minReaderVersion: 99,
      activeDigest: null,
      lastKnownGoodDigest: null,
      quarantinedDigests: [],
      previewUrl: null,
      activeGeneration: 0,
    });
    const statePath = path.join(tempHome, "device-state.json");
    await fs.writeFile(statePath, futureState, "utf8");

    let failedClosed = false;
    try {
      await execFileAsync(paseoEdBin, ["gc", "--dry-run", "--json"], {
        cwd: tempHome,
        env: buildToolEnv({ EDITABLE_PASEO_HOME: tempHome }),
      });
    } catch {
      failedClosed = true;
    }
    if (!failedClosed) {
      throw new Error("Bundled paseo-ed did not fail closed on minReaderVersion=99 state");
    }
    const after = await fs.readFile(statePath, "utf8");
    if (after !== futureState) {
      throw new Error("Bundled paseo-ed modified minReaderVersion=99 device-state.json");
    }
  } finally {
    await fs.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function swapMacAppBundle(options: {
  stagedAppPath: string;
  targetAppPath: string;
  backupPath: string;
  workshopHome?: string | null;
  skipLifecycle?: boolean;
}): Promise<void> {
  await assertPathExists(options.stagedAppPath, "staged Paseo.app");

  if (!options.skipLifecycle && process.platform === "darwin") {
    await execFileAsync("osascript", ["-e", 'quit app "Paseo"']).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  const targetExists = await fs
    .stat(options.targetAppPath)
    .then(() => true)
    .catch(() => false);
  if (targetExists) {
    await fs.rm(options.backupPath, { recursive: true, force: true });
    await cloneDirectoryCow(options.targetAppPath, options.backupPath);
    await fs.rm(options.targetAppPath, { recursive: true, force: true });
  }

  await cloneDirectoryCow(options.stagedAppPath, options.targetAppPath);

  if (!options.skipLifecycle && process.platform === "darwin") {
    if (options.workshopHome) {
      const paseoBin = path.join(options.targetAppPath, "Contents", "Resources", "bin", "paseo");
      await execFileAsync(paseoBin, ["daemon", "stop"], {
        env: buildToolEnv({ PASEO_HOME: options.workshopHome }),
      }).catch(() => undefined);
    }
    await execFileAsync("open", [options.targetAppPath]).catch(() => undefined);
  }
}

async function prepareRebuildWorktree(options: {
  paths: EditableHomePaths;
  ref: string;
  cwd?: string;
  progress: boolean;
  steps: RebuildStepRecord[];
}): Promise<{ buildDir: string; cleanup: (() => Promise<void>) | null }> {
  if (options.cwd) {
    return { buildDir: path.resolve(options.cwd), cleanup: null };
  }
  emitProgress(options.progress, {
    step: "worktree",
    message: `Preparing isolated build worktree at ${options.ref}…`,
    pct: 5,
  });
  const stagingDir = path.join(options.paths.home, "staging");
  await fs.mkdir(stagingDir, { recursive: true });
  const resolvedSha = await runGit(["rev-parse", options.ref], options.paths.repoDir);
  const buildDir = path.join(stagingDir, `rebuild-${resolvedSha.slice(0, 8)}-${Date.now()}`);
  await runTrackedStep(options.steps, "prepare-worktree", async () => {
    await runGit(["worktree", "add", "--detach", buildDir, resolvedSha], options.paths.repoDir);
    await bootstrapWorktreeDependencies(options.paths.repoDir, buildDir);
  });
  return {
    buildDir,
    cleanup: async () => {
      await runGit(["worktree", "remove", "--force", buildDir], options.paths.repoDir).catch(
        () => undefined,
      );
      await fs.rm(buildDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

async function resolveSigningIdentity(options: {
  identity?: string;
  unsigned?: boolean;
}): Promise<string | null> {
  if (options.unsigned) return null;
  if (options.identity) return options.identity;
  if (process.env.CSC_NAME) return process.env.CSC_NAME;
  return (await detectMacCodesignIdentity())?.sha1 ?? null;
}

async function buildAndVerifyMacBundle(input: {
  buildDir: string;
  identity: string | null;
  smokeRan: boolean;
  progress: boolean;
  steps: RebuildStepRecord[];
}): Promise<string> {
  emitProgress(input.progress, {
    step: "build:editable",
    message: "Building @getpaseo/editable-core & editable-cli…",
    pct: 15,
  });
  await runTrackedStep(input.steps, "build:editable", async () => {
    await runExec("npm", ["run", "build:editable"], input.buildDir);
  });

  emitProgress(input.progress, {
    step: "build:server",
    message: "Building server, CLI, and built-in plugins…",
    pct: 30,
  });
  await runTrackedStep(input.steps, "build:server", async () => {
    await runExec("npm", ["run", "build:server"], input.buildDir);
  });

  emitProgress(input.progress, {
    step: "build:app",
    message: "Building app deps and exporting Electron renderer…",
    pct: 45,
  });
  await runTrackedStep(input.steps, "build:app", async () => {
    await runExec("npm", ["run", "build:app-deps"], input.buildDir);
    const appDir = path.join(input.buildDir, "packages", "app");
    await fs.rm(path.join(appDir, "dist"), { recursive: true, force: true });
    await runExec("npx", ["expo", "export", "--platform", "web"], appDir, {
      PASEO_WEB_PLATFORM: "electron",
    });
  });

  emitProgress(input.progress, {
    step: "build:desktop",
    message: input.identity
      ? `Packaging signed macOS arm64 Paseo.app (${input.identity.slice(0, 10)}…)…`
      : "Packaging ad-hoc macOS arm64 Paseo.app…",
    pct: 65,
  });
  const desktopDir = path.join(input.buildDir, "packages", "desktop");
  const builtAppPath = path.join(desktopDir, "release", "mac-arm64", "Paseo.app");
  await runTrackedStep(input.steps, "build:desktop", async () => {
    await runExec("npm", ["run", "build:main"], desktopDir);
    const ebEnv: NodeJS.ProcessEnv = input.identity
      ? { CSC_NAME: input.identity }
      : { CSC_IDENTITY_AUTO_DISCOVERY: "false" };
    await runExec(
      "npx",
      [
        "electron-builder",
        "--config",
        "electron-builder.yml",
        "--mac",
        "dir",
        "--arm64",
        "--publish",
        "never",
        "-c.mac.hardenedRuntime=false",
        "-c.mac.notarize=false",
      ],
      desktopDir,
      ebEnv,
    );
    await assertPathExists(builtAppPath, "built macOS arm64 Paseo.app");
  });

  emitProgress(input.progress, {
    step: "verify:codesign",
    message: "Verifying macOS code signature…",
    pct: 78,
  });
  await runTrackedStep(input.steps, "verify:codesign", async () => {
    await runExec("codesign", ["--verify", "--deep", "--strict", builtAppPath], desktopDir);
  });

  if (input.smokeRan) {
    emitProgress(input.progress, {
      step: "smoke:packaged",
      message: "Running packaged-app-smoke.js and recovery smoke…",
      pct: 85,
    });
    await runTrackedStep(input.steps, "smoke:packaged", async () => {
      await runExec(
        process.execPath,
        [path.join(desktopDir, "e2e", "packaged-app-smoke.js"), "--app", builtAppPath],
        input.buildDir,
      );
    });
    await runTrackedStep(input.steps, "smoke:recovery", async () => {
      await runPackagedRecoverySmoke(builtAppPath);
    });
  }

  return builtAppPath;
}

/**
 * Rebuilds a signed macOS arm64 `Paseo.app` from a clean isolated detached worktree (or `--cwd`),
 * verifies codesign + `packaged-app-smoke.js` + fail-closed recovery smoke, stages the verified
 * `.app` via APFS CoW, and optionally swaps `/Applications/Paseo.app` when `--swap` is passed.
 */
export async function runRebuildDesktop(
  options: RebuildDesktopOptions,
): Promise<RebuildDesktopResult> {
  if (process.platform !== "darwin") {
    throw new Error("`paseo-ed rebuild-desktop` currently supports macOS arm64 builds only.");
  }

  const start = Date.now();
  const progress = options.progress === true;
  const ref = options.ref ?? options.config?.baseBranch ?? "paseo-customizations";
  const targetAppPath = options.targetAppPath ?? "/Applications/Paseo.app";
  const backupPath = options.backupPath ?? "/Applications/Paseo Backup.app";
  const steps: RebuildStepRecord[] = [];
  const { buildDir, cleanup } = await prepareRebuildWorktree({
    paths: options.paths,
    ref,
    cwd: options.cwd,
    progress,
    steps,
  });

  try {
    const sourceSha = await getHeadSha(buildDir);
    const stagedAppPath = options.outPath
      ? path.resolve(options.outPath)
      : path.join(options.paths.home, "staging", `Paseo-${sourceSha.slice(0, 8)}.app`);
    const identity = await resolveSigningIdentity({
      identity: options.identity,
      unsigned: options.unsigned,
    });
    const smokeRan = options.skipSmoke !== true;

    const builtAppPath = await buildAndVerifyMacBundle({
      buildDir,
      identity,
      smokeRan,
      progress,
      steps,
    });

    emitProgress(progress, {
      step: "stage",
      message: `Staging verified app to ${stagedAppPath}…`,
      pct: 94,
    });
    await runTrackedStep(steps, "stage", async () => {
      await fs.rm(stagedAppPath, { recursive: true, force: true });
      await cloneDirectoryCow(builtAppPath, stagedAppPath);
    });

    const swapCommand = formatSwapCommand({
      stagedAppPath,
      targetAppPath,
      backupPath,
      workshopHome: options.config?.workshopHome ?? null,
    });

    let swapped = false;
    if (options.swap) {
      emitProgress(progress, {
        step: "swap",
        message: `Swapping ${targetAppPath} via APFS CoW…`,
        pct: 98,
      });
      await runTrackedStep(steps, "swap", async () => {
        await swapMacAppBundle({
          stagedAppPath,
          targetAppPath,
          backupPath,
          workshopHome: options.config?.workshopHome ?? null,
        });
      });
      swapped = true;
    }

    emitProgress(progress, {
      step: "done",
      message: swapped
        ? `Rebuilt, verified, and swapped ${targetAppPath}.`
        : `Rebuilt and verified ${stagedAppPath}.`,
      pct: 100,
    });

    return {
      ok: true,
      sourceSha,
      ref,
      identity,
      stagedAppPath,
      swapped,
      targetAppPath,
      backupPath,
      smokeRan,
      steps,
      swapCommand,
      durationMs: Date.now() - start,
    };
  } finally {
    if (cleanup) {
      await cleanup();
    }
  }
}
