import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SHA40_RE = /^[a-f0-9]{40}$/i;
const COW_DEPS_MARKER_FILENAME = ".paseo-cow-deps.json";

export async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function canonicalPath(dirPath: string): Promise<string> {
  try {
    return await fs.realpath(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

function parseLsRemoteSha(stdout: string, ref: string): string | null {
  const candidates: Array<{ sha: string; refName: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const sha = parts[0] ?? "";
    const refName = parts[1] ?? "";
    if (SHA40_RE.test(sha)) {
      candidates.push({ sha: sha.toLowerCase(), refName });
    }
  }
  if (candidates.length === 0) return null;
  const exactHead = candidates.find((c) => c.refName === `refs/heads/${ref}`);
  if (exactHead) return exactHead.sha;
  const exactRef = candidates.find((c) => c.refName === ref);
  if (exactRef) return exactRef.sha;
  return candidates[0]!.sha;
}

/**
 * Resolves a commit SHA for either a remote ref (`git ls-remote`) or a local ref (`git rev-parse`).
 */
export async function resolveTargetRefSha(input: {
  repoPath: string;
  remote?: string;
  ref: string;
}): Promise<string> {
  const remote = input.remote?.trim() ?? "";
  if (!remote || remote === "local") {
    const sha = await runGit(["rev-parse", "--verify", `${input.ref}^{commit}`], input.repoPath);
    if (!SHA40_RE.test(sha)) {
      throw new Error(`Could not resolve local commit for ref "${input.ref}"`);
    }
    return sha.toLowerCase();
  }

  const lsOutput = await runGit(["ls-remote", remote, input.ref], input.repoPath);
  const sha = parseLsRemoteSha(lsOutput, input.ref);
  if (!sha) {
    throw new Error(`Remote "${remote}" has no matching ref "${input.ref}"`);
  }
  return sha;
}

async function hasCommitLocally(repoPath: string, sha: string): Promise<boolean> {
  try {
    await runGit(["cat-file", "-e", `${sha}^{commit}`], repoPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureCommitFetched(input: {
  repoPath: string;
  remote?: string;
  ref: string;
  targetSha: string;
}): Promise<void> {
  if (await hasCommitLocally(input.repoPath, input.targetSha)) return;
  const remote = input.remote?.trim() ?? "";
  if (!remote || remote === "local") return;
  try {
    await runGit(["fetch", "--no-tags", remote, input.ref], input.repoPath);
  } catch {
    await runGit(["fetch", "--no-tags", remote, input.targetSha], input.repoPath);
  }
}

async function pathExists(p: string): Promise<boolean> {
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
}

async function sha256File(filePath: string): Promise<string | null> {
  try {
    const bytes = await fs.readFile(filePath);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  }
}

async function copyDirCow(src: string, dst: string): Promise<void> {
  if (!(await pathExists(src)) || (await pathExists(dst))) return;
  await fs.mkdir(path.dirname(dst), { recursive: true });
  if (process.platform === "darwin") {
    try {
      await execFileAsync("cp", ["-cRP", src, dst], { maxBuffer: 16 * 1024 * 1024 });
      return;
    } catch {
      await fs.rm(dst, { recursive: true, force: true }).catch(() => undefined);
    }
  } else if (process.platform === "linux") {
    try {
      await execFileAsync("cp", ["-a", "--reflink=auto", src, dst], {
        maxBuffer: 16 * 1024 * 1024,
      });
      return;
    } catch {
      await fs.rm(dst, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await fs.cp(src, dst, { recursive: true, verbatimSymlinks: true });
}

async function hydrateCowDependenciesIfMatching(
  repoPath: string,
  worktreeDir: string,
): Promise<void> {
  const srcNm = path.join(repoPath, "node_modules");
  if (!(await pathExists(srcNm))) return;

  const [repoLock, wtLock] = await Promise.all([
    sha256File(path.join(repoPath, "package-lock.json")),
    sha256File(path.join(worktreeDir, "package-lock.json")),
  ]);
  if (repoLock && wtLock && repoLock !== wtLock) return;

  await copyDirCow(srcNm, path.join(worktreeDir, "node_modules")).catch(() => undefined);

  // Also hydrate built workspace dist folders when present (e.g. monorepos like Paseo).
  const srcPackages = path.join(repoPath, "packages");
  const pkgEntries = await fs.readdir(srcPackages, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    pkgEntries
      .filter((entry) => entry.isDirectory() && entry.name !== "app")
      .map(async (entry) => {
        const dstPkg = path.join(worktreeDir, "packages", entry.name);
        if (!(await pathExists(dstPkg))) return;
        await copyDirCow(
          path.join(srcPackages, entry.name, "node_modules"),
          path.join(dstPkg, "node_modules"),
        ).catch(() => undefined);
        await copyDirCow(
          path.join(srcPackages, entry.name, "dist"),
          path.join(dstPkg, "dist"),
        ).catch(() => undefined);
      }),
  );

  if (wtLock && (await pathExists(path.join(worktreeDir, "node_modules")))) {
    const markerPath = path.join(worktreeDir, "node_modules", COW_DEPS_MARKER_FILENAME);
    await fs
      .writeFile(
        markerPath,
        `${JSON.stringify({ schemaVersion: 1, lockfileSha256: wtLock, hydratedAt: new Date().toISOString() }, null, 2)}\n`,
        "utf8",
      )
      .catch(() => undefined);
  }
}

/**
 * Creates an isolated detached git worktree at `targetSha` under `<paseoHome>/automations-worktrees/`.
 */
export async function createIsolatedDetachedWorktree(input: {
  paseoHome: string;
  repoPath: string;
  remote?: string;
  ref: string;
  targetSha: string;
  ruleId: string;
  runId: string;
}): Promise<string> {
  await ensureCommitFetched({
    repoPath: input.repoPath,
    remote: input.remote,
    ref: input.ref,
    targetSha: input.targetSha,
  });

  const baseDir = path.join(input.paseoHome, "automations-worktrees");
  await fs.mkdir(baseDir, { recursive: true });
  const safeRule = input.ruleId.replace(/[^a-z0-9-_]/gi, "-").slice(0, 32);
  const worktreeDir = path.join(
    baseDir,
    `${safeRule}-${input.targetSha.slice(0, 8)}-${input.runId.slice(0, 8)}`,
  );
  await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
  await runGit(["worktree", "add", "--detach", worktreeDir, input.targetSha], input.repoPath);
  await hydrateCowDependenciesIfMatching(input.repoPath, worktreeDir);
  return worktreeDir;
}

export async function removeIsolatedWorktree(repoPath: string, worktreeDir: string): Promise<void> {
  await runGit(["worktree", "remove", "--force", worktreeDir], repoPath).catch(() => undefined);
  await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
}

export async function readCommitDiffSummary(worktreeDir: string, sha: string): Promise<string> {
  try {
    const summary = await runGit(
      ["show", "--stat", "--no-patch", "--format=medium", sha],
      worktreeDir,
    );
    const stat = await runGit(["show", "--stat", "--format=", sha], worktreeDir);
    return [summary, stat].filter(Boolean).join("\n\n").slice(0, 4000);
  } catch {
    return `Commit ${sha}`;
  }
}
