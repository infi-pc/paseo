import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeLockfileSha256,
  ensureWorktreeDeps,
  readCowDepsMarker,
  writeCowDepsMarker,
} from "./ensure-worktree-deps.mjs";

function makeTempWorktree() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-ensure-deps-"));
  writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3,"name":"paseo"}\n');
  return dir;
}

test("runs npm ci when CoW marker is missing and writes lockfile-stamped marker", () => {
  const dir = makeTempWorktree();
  try {
    let runs = 0;
    const res = ensureWorktreeDeps({
      cwd: dir,
      log: () => {},
      runNpmCi: (cwd) => {
        runs += 1;
        mkdirSync(path.join(cwd, "node_modules", "@getpaseo", "server"), { recursive: true });
      },
    });
    assert.equal(res.skipped, false);
    assert.equal(runs, 1);
    const marker = readCowDepsMarker(dir);
    assert.equal(marker?.lockfileSha256, computeLockfileSha256(dir));

    // Second invocation skips npm ci cleanly
    const second = ensureWorktreeDeps({
      cwd: dir,
      log: () => {},
      runNpmCi: () => {
        runs += 1;
      },
    });
    assert.equal(second.skipped, true);
    assert.equal(second.reason, "cow-marker-match");
    assert.equal(runs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("re-runs npm ci when package-lock.json changes or sentinel package is missing", () => {
  const dir = makeTempWorktree();
  try {
    mkdirSync(path.join(dir, "node_modules", "@getpaseo", "server"), { recursive: true });
    writeCowDepsMarker(dir, computeLockfileSha256(dir));

    // Mutate package-lock.json -> marker becomes stale
    writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3,"rev":2}\n');
    let runs = 0;
    const afterLockChange = ensureWorktreeDeps({
      cwd: dir,
      log: () => {},
      runNpmCi: () => {
        runs += 1;
      },
    });
    assert.equal(afterLockChange.skipped, false);
    assert.equal(runs, 1);
    assert.equal(readCowDepsMarker(dir)?.lockfileSha256, computeLockfileSha256(dir));

    // Remove sentinel package -> forces reinstall even if marker matches
    rmSync(path.join(dir, "node_modules", "@getpaseo", "server"), { recursive: true, force: true });
    const afterMissingSentinel = ensureWorktreeDeps({
      cwd: dir,
      log: () => {},
      runNpmCi: (cwd) => {
        runs += 1;
        mkdirSync(path.join(cwd, "node_modules", "@getpaseo", "server"), { recursive: true });
      },
    });
    assert.equal(afterMissingSentinel.skipped, false);
    assert.equal(runs, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
