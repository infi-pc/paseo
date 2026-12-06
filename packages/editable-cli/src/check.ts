import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { bootstrapWorktreeDependencies, getHeadSha, runGit } from "./git.js";
import { emitProgress } from "./progress.js";

const execFileAsync = promisify(execFile);

interface CheckStepSpec {
  name: string;
  cmd: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

interface CheckStepResult {
  name: string;
  command: string;
  ok: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

interface UnifiedCheckOptions {
  worktreeDir: string;
  isolated?: boolean;
  repoDir?: string;
  ref?: string;
  editableHome?: string;
  playwright?: boolean;
  progress?: boolean;
  failFast?: boolean;
  execStep?: (step: CheckStepSpec, env: NodeJS.ProcessEnv) => Promise<CheckStepResult>;
}

interface UnifiedCheckResult {
  ok: boolean;
  cwd: string;
  isolated: boolean;
  sourceSha: string | null;
  playwright: boolean;
  durationMs: number;
  checks: CheckStepResult[];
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

async function fileExists(filePath: string): Promise<boolean> {
  return fs
    .stat(filePath)
    .then((s) => s.isFile())
    .catch(() => false);
}

async function defaultExecStep(
  step: CheckStepSpec,
  isolatedEnv: NodeJS.ProcessEnv,
): Promise<CheckStepResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(step.cmd, step.args, {
      cwd: step.cwd,
      env: buildToolEnv({ ...isolatedEnv, ...step.env }),
      maxBuffer: 32 * 1024 * 1024,
    });
    return {
      name: step.name,
      command: `${step.cmd} ${step.args.join(" ")}`,
      ok: true,
      durationMs: Date.now() - start,
      stdout: stdout.slice(-8000),
      stderr: stderr.slice(-8000),
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      name: step.name,
      command: `${step.cmd} ${step.args.join(" ")}`,
      ok: false,
      durationMs: Date.now() - start,
      stdout: (e.stdout ?? "").slice(-8000),
      stderr: (e.stderr ?? e.message ?? "").slice(-8000),
    };
  }
}

async function collectExistingPaths(rootDir: string, relPaths: string[]): Promise<string[]> {
  const existing: string[] = [];
  for (const rel of relPaths) {
    if (await fileExists(path.join(rootDir, rel))) {
      existing.push(rel);
    }
  }
  return existing;
}

/**
 * Builds the fast confidence check plan covering the merged Editable Paseo monorepo:
 * full workspace tsgo typecheck, oxlint, oxfmt check, editable-core/cli tests, script contracts,
 * built-in plugin tests (unit + isolated daemon E2E), desktop editable/preload/cli-install tests,
 * app editable unit tests, and optional Playwright browser smoke.
 */
export async function buildEditableCheckPlan(
  worktreeDir: string,
  options: { playwright?: boolean } = {},
): Promise<CheckStepSpec[]> {
  const steps: CheckStepSpec[] = [
    { name: "typecheck:all", cmd: "npm", args: ["run", "typecheck"], cwd: worktreeDir },
    { name: "lint", cmd: "npm", args: ["run", "lint"], cwd: worktreeDir },
    { name: "format:check", cmd: "npm", args: ["run", "format:check"], cwd: worktreeDir },
    { name: "test:editable", cmd: "npm", args: ["run", "test:editable"], cwd: worktreeDir },
  ];

  const scriptTests = await collectExistingPaths(worktreeDir, [
    "scripts/ensure-worktree-deps.test.mjs",
    "scripts/builtin-plugins-dist.test.mjs",
    "scripts/ci-workflow.test.mjs",
    "scripts/daemon-launch-contract.test.mjs",
  ]);
  if (scriptTests.length > 0) {
    steps.push({
      name: "test:scripts",
      cmd: "node",
      args: ["--test", "--test-concurrency=1", ...scriptTests],
      cwd: worktreeDir,
    });
  }

  if (await fileExists(path.join(worktreeDir, "plugins", "package.json"))) {
    steps.push({
      name: "test:builtin-plugins",
      cmd: "npm",
      args: ["run", "test", "--workspace=@getpaseo/builtin-plugins"],
      cwd: worktreeDir,
    });
  }

  const serverPluginTests = await collectExistingPaths(path.join(worktreeDir, "packages/server"), [
    "src/server/plugins/builtin/index.test.ts",
    "src/server/plugins/editable-builtin.e2e.test.ts",
    "src/server/plugins/automations-builtin.e2e.test.ts",
  ]);
  if (serverPluginTests.length > 0) {
    steps.push({
      name: "test:server:plugins",
      cmd: "npx",
      args: [
        "--prefix",
        "packages/server",
        "vitest",
        "run",
        "--dir",
        "packages/server",
        ...serverPluginTests,
      ],
      cwd: worktreeDir,
    });
  }

  if (await fileExists(path.join(worktreeDir, "packages/desktop/package.json"))) {
    steps.push({
      name: "test:desktop:editable",
      cmd: "npm",
      args: [
        "run",
        "test",
        "--workspace=@getpaseo/desktop",
        "--",
        "src/editable/",
        "src/preload-sandbox.test.ts",
        "src/integrations/cli-install/",
      ],
      cwd: worktreeDir,
      env: { NODE_NO_WARNINGS: "1" },
    });
  }

  if (await fileExists(path.join(worktreeDir, "packages/app/package.json"))) {
    steps.push({
      name: "test:app:editable",
      cmd: "npx",
      args: ["vitest", "run", "--project", "unit", "src/editable/"],
      cwd: path.join(worktreeDir, "packages/app"),
    });
  }

  if (options.playwright) {
    steps.push({
      name: "test:e2e:smoke",
      cmd: "npm",
      args: ["run", "test:e2e:smoke", "--workspace=@getpaseo/app"],
      cwd: worktreeDir,
      env: { E2E_WORKERS: "2" },
    });
  }

  return steps;
}

/**
 * Resolves the target checkout directory for `paseo-ed check`:
 * prefers an explicit path/slug, else the current working directory if it is a Paseo checkout,
 * else `~/.editable-paseo/repo`.
 */
export async function isPaseoMonorepoDir(dir: string): Promise<boolean> {
  return fileExists(path.join(dir, "packages", "editable-core", "package.json"));
}

async function createIsolatedCheckWorktree(
  repoDir: string,
  ref: string,
  editableHome?: string,
): Promise<string> {
  const baseDir = editableHome ? path.join(editableHome, "staging") : os.tmpdir();
  await fs.mkdir(baseDir, { recursive: true });
  const tempWorktree = await fs.mkdtemp(path.join(baseDir, "ed-check-"));
  await fs.rm(tempWorktree, { recursive: true, force: true });
  await runGit(["worktree", "add", "--detach", tempWorktree, ref], repoDir);
  await bootstrapWorktreeDependencies(repoDir, tempWorktree);
  return tempWorktree;
}

async function removeIsolatedCheckWorktree(repoDir: string, worktreeDir: string): Promise<void> {
  await runGit(["worktree", "remove", "--force", worktreeDir], repoDir).catch(() => undefined);
  await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Runs the unified fast confidence check against either a checkout/worktree or a temporary
 * isolated detached CoW worktree (`isolated: true`), always using an isolated temporary `PASEO_HOME`.
 */
export async function runUnifiedCheck(options: UnifiedCheckOptions): Promise<UnifiedCheckResult> {
  const start = Date.now();
  const playwright = options.playwright === true;
  const progress = options.progress === true;
  const isolated = options.isolated === true;
  const execStep = options.execStep ?? defaultExecStep;

  let activeDir = options.worktreeDir;
  let cleanupIsolated: (() => Promise<void>) | null = null;

  if (isolated) {
    const repoDir = options.repoDir ?? options.worktreeDir;
    const ref = options.ref ?? "HEAD";
    emitProgress(progress, {
      step: "worktree",
      message: `Preparing isolated check worktree at ${ref}…`,
      pct: 5,
    });
    activeDir = await createIsolatedCheckWorktree(repoDir, ref, options.editableHome);
    cleanupIsolated = () => removeIsolatedCheckWorktree(repoDir, activeDir);
  }

  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "editable-paseo-check-home-"));

  try {
    const sourceSha = await getHeadSha(activeDir).catch(() => null);
    const plan = await buildEditableCheckPlan(activeDir, { playwright });
    const isolatedEnv: NodeJS.ProcessEnv = {
      PASEO_HOME: tempHome,
      PASEO_DISABLE_RELAY: "1",
    };

    const checks: CheckStepResult[] = [];
    for (let i = 0; i < plan.length; i++) {
      const step = plan[i]!;
      const pct = Math.min(95, Math.round(10 + ((i + 1) / Math.max(1, plan.length)) * 85));
      emitProgress(progress, {
        step: step.name,
        message: `Running ${step.name} (${i + 1}/${plan.length})…`,
        pct,
      });
      const result = await execStep(step, isolatedEnv);
      checks.push(result);
      if (!result.ok && options.failFast) {
        break;
      }
    }

    const ok = checks.length > 0 && checks.every((c) => c.ok);
    emitProgress(progress, {
      step: "done",
      message: ok ? "All confidence checks passed." : "One or more confidence checks failed.",
      pct: 100,
    });

    return {
      ok,
      cwd: activeDir,
      isolated,
      sourceSha,
      playwright,
      durationMs: Date.now() - start,
      checks,
    };
  } finally {
    await fs.rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
    if (cleanupIsolated) {
      await cleanupIsolated();
    }
  }
}
