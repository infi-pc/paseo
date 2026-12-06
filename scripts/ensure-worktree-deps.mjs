#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COW_DEPS_MARKER_REL_PATH = join("node_modules", ".paseo-cow-deps.json");

export function computeLockfileSha256(rootDir) {
  const lockfilePath = join(rootDir, "package-lock.json");
  if (!existsSync(lockfilePath)) return null;
  return createHash("sha256").update(readFileSync(lockfilePath)).digest("hex");
}

export function readCowDepsMarker(rootDir) {
  const markerPath = join(rootDir, COW_DEPS_MARKER_REL_PATH);
  if (!existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8"));
    if (
      parsed &&
      parsed.schemaVersion === 1 &&
      typeof parsed.lockfileSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(parsed.lockfileSha256)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeCowDepsMarker(rootDir, lockfileSha256) {
  const nmDir = join(rootDir, "node_modules");
  mkdirSync(nmDir, { recursive: true });
  const markerPath = join(rootDir, COW_DEPS_MARKER_REL_PATH);
  const tmpPath = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    schemaVersion: 1,
    lockfileSha256,
    hydratedAt: new Date().toISOString(),
  };
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmpPath, markerPath);
}

function defaultRunNpmCi(cwd) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npmCmd, ["ci"], {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (typeof result.status === "number" && result.status !== 0) {
    throw new Error(`npm ci exited with status ${result.status}`);
  }
}

export function ensureWorktreeDeps(options = {}) {
  const rootDir = resolve(options.cwd ?? process.env.PASEO_WORKTREE_PATH ?? process.cwd());
  const runNpmCi = options.runNpmCi ?? defaultRunNpmCi;
  const log = options.log ?? ((line) => console.log(line));
  const requiredSentinel = options.requiredSentinel ?? join("node_modules", "@getpaseo", "server");

  const lockfileSha256 = computeLockfileSha256(rootDir);
  const marker = readCowDepsMarker(rootDir);
  const hasSentinel = existsSync(join(rootDir, requiredSentinel));

  if (lockfileSha256 && marker && marker.lockfileSha256 === lockfileSha256 && hasSentinel) {
    log("  Deps:    hydrated via CoW (lockfile match), skipping npm ci");
    return { skipped: true, reason: "cow-marker-match", lockfileSha256 };
  }

  runNpmCi(rootDir);
  if (lockfileSha256 && existsSync(join(rootDir, "node_modules"))) {
    writeCowDepsMarker(rootDir, lockfileSha256);
  }
  return {
    skipped: false,
    reason: marker ? "marker-stale-or-incomplete" : "marker-missing",
    lockfileSha256,
  };
}

function isDirectExecution() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (resolve(selfPath) === resolve(argv1)) return true;
  try {
    return realpathSync(selfPath) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    ensureWorktreeDeps();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
