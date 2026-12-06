import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EditableBranchManager } from "./branches.js";
import { computeKeyId } from "./crypto.js";
import { EditableReleaseStore } from "./release-store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-branches-test-"));
  tempDirs.push(dir);
  return dir;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function signEnvelope(payload: unknown, privateKeyPem: string, publicKeyPem: string) {
  const keyId = computeKeyId(publicKeyPem);
  const signature = sign(null, Buffer.from(canonicalJson(payload)), privateKeyPem).toString(
    "base64",
  );
  return { payload, signature, keyId };
}

function writeSignedRelease(
  baseHome: string,
  privateKeyPem: string,
  publicKeyPem: string,
  input: { sourceSha: string; summary: string; html: string },
) {
  const htmlBytes = Buffer.from(input.html, "utf8");
  const fileSha = createHash("sha256").update(htmlBytes).digest("hex");
  const files = [{ path: "index.html", sha256: fileSha, bytes: htmlBytes.length }];
  const releaseDigest = createHash("sha256")
    .update(canonicalJson({ surface: "electron-web", runtimeVersion: "desktop-1", files }))
    .digest("hex");
  const releaseDir = path.join(baseHome, "releases", "electron-web", releaseDigest);
  mkdirSync(releaseDir, { recursive: true });
  writeFileSync(path.join(releaseDir, "index.html"), htmlBytes);
  const manifestPayload = {
    schemaVersion: 1,
    kind: "release",
    surface: "electron-web",
    releaseDigest,
    sourceSha: input.sourceSha,
    runtimeVersion: "desktop-1",
    archiveSha256: "0".repeat(64),
    archiveBytes: 100,
    files,
    summary: input.summary,
    createdAt: "2026-11-25T10:00:00.000Z",
  };
  writeFileSync(
    path.join(releaseDir, "manifest.json"),
    JSON.stringify(signEnvelope(manifestPayload, privateKeyPem, publicKeyPem)),
  );
  return { releaseDigest, manifestPayload };
}

function writeSignedChannel(
  filePath: string,
  privateKeyPem: string,
  publicKeyPem: string,
  input: {
    channel: string;
    generation: number;
    releaseDigest: string;
    sourceSha: string;
    summary: string;
  },
) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = {
    schemaVersion: 1,
    kind: "channel",
    channel: input.channel,
    generation: input.generation,
    updatedAt: "2026-11-25T10:00:00.000Z",
    surfaces: {
      "electron-web": {
        releaseDigest: input.releaseDigest,
        sourceSha: input.sourceSha,
        runtimeVersion: "desktop-1",
        archiveUrl: `https://example.test/releases/electron-web/${input.releaseDigest}/archive.tar.gz`,
        manifestUrl: `https://example.test/releases/electron-web/${input.releaseDigest}/manifest.json`,
        summary: input.summary,
        updatedAt: "2026-11-25T10:00:00.000Z",
      },
    },
  };
  writeFileSync(filePath, JSON.stringify(signEnvelope(payload, privateKeyPem, publicKeyPem)));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("EditableBranchManager", () => {
  it("reads signed main + Cloud Shelf wip-index + loaded WIP fallback without polling git or legacy branches/*.json", async () => {
    const root = makeTempDir();
    const home = path.join(root, "dev-editable");
    const configHome = path.join(root, "shared-editable");
    const builtIn = path.join(root, "builtin");
    mkdirSync(builtIn, { recursive: true });
    writeFileSync(path.join(builtIn, "index.html"), "<html>builtin</html>");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    mkdirSync(path.join(configHome, "keys"), { recursive: true });
    writeFileSync(path.join(configHome, "keys", "signing.public.pem"), publicKeyPem);
    writeFileSync(
      path.join(configHome, "config.json"),
      JSON.stringify({ baseBranch: "paseo-customizations", channel: "prod" }),
    );

    const mainSha = "1".repeat(40);
    const remoteSha = "2".repeat(40);
    const loadedLocalSha = "3".repeat(40);

    const mainRel = writeSignedRelease(configHome, privateKeyPem, publicKeyPem, {
      sourceSha: mainSha,
      summary: "Main v2",
      html: "<html>main</html>",
    });
    const remoteRel = writeSignedRelease(configHome, privateKeyPem, publicKeyPem, {
      sourceSha: remoteSha,
      summary: "Remote WIP",
      html: "<html>remote</html>",
    });
    const loadedLocalRel = writeSignedRelease(configHome, privateKeyPem, publicKeyPem, {
      sourceSha: loadedLocalSha,
      summary: "Offline loaded WIP",
      html: "<html>loaded-local</html>",
    });

    writeSignedChannel(
      path.join(configHome, "releases", "electron-web", "channel.json"),
      privateKeyPem,
      publicKeyPem,
      {
        channel: "prod",
        generation: 2,
        releaseDigest: mainRel.releaseDigest,
        sourceSha: mainSha,
        summary: "Main v2",
      },
    );
    writeSignedChannel(
      path.join(configHome, "releases", "electron-web", "channels", "wip-remote-mac.json"),
      privateKeyPem,
      publicKeyPem,
      {
        channel: "wip-remote-mac",
        generation: 1,
        releaseDigest: remoteRel.releaseDigest,
        sourceSha: remoteSha,
        summary: "Remote WIP",
      },
    );
    writeSignedChannel(
      path.join(configHome, "releases", "electron-web", "channels", "wip-loaded-offline.json"),
      privateKeyPem,
      publicKeyPem,
      {
        channel: "wip-loaded-offline",
        generation: 1,
        releaseDigest: loadedLocalRel.releaseDigest,
        sourceSha: loadedLocalSha,
        summary: "Offline loaded WIP",
      },
    );

    // Seed verified Cloud Shelf wip-index.json with remote-mac
    const wipIndexPath = path.join(
      configHome,
      "releases",
      "electron-web",
      "channels",
      "wip-index.json",
    );
    writeFileSync(
      wipIndexPath,
      JSON.stringify(
        signEnvelope(
          {
            schemaVersion: 1,
            minReaderVersion: 1,
            kind: "wip-index",
            generation: 5,
            updatedAt: "2026-11-25T10:05:00.000Z",
            branches: [
              {
                slug: "remote-mac",
                branch: "ed/wip/remote-mac",
                channel: "wip-remote-mac",
                title: "Remote Mac Tweak",
                icon: "✨",
                summary: "Remote WIP",
                releaseDigest: remoteRel.releaseDigest,
                daemonReleaseDigest: null,
                services: ["ui"],
                sourceSha: remoteSha,
                requiresDaemon: false,
                requiresNative: false,
                updatedAt: "2026-11-25T10:05:00.000Z",
              },
            ],
          },
          privateKeyPem,
          publicKeyPem,
        ),
      ),
    );

    // Legacy branches/<slug>.json and worktree directory must NOT be polled by Desktop anymore
    mkdirSync(path.join(configHome, "branches"), { recursive: true });
    writeFileSync(
      path.join(configHome, "branches", "legacy-ignored.json"),
      JSON.stringify({ schemaVersion: 1, slug: "legacy-ignored", status: "ready" }),
    );
    mkdirSync(path.join(configHome, "worktrees", "legacy-ignored"), { recursive: true });

    const store = new EditableReleaseStore({
      builtInDistDir: builtIn,
      home,
      publicKeyHome: configHome,
    });
    const manager = new EditableBranchManager({ home, configHome, store });

    const snap = await manager.getSnapshot({
      loadedChannel: "prod",
      loadedDigest: mainRel.releaseDigest,
      safeRenderer: false,
    });
    expect(snap.main).toMatchObject({
      slug: "main",
      branch: "paseo-customizations",
      loaded: true,
      hasUpdate: false,
      generation: 2,
    });
    expect(snap.branches.map((b) => b.slug)).toEqual(["remote-mac"]);
    expect(snap.branches[0]).toMatchObject({
      slug: "remote-mac",
      title: "Remote Mac Tweak",
      icon: "✨",
      status: "ready",
      remoteOnly: true,
      hasChanges: true,
      releaseDigest: remoteRel.releaseDigest,
    });

    // When a WIP channel not in wip-index.json is currently loaded, Desktop still reports it
    // so Recovery Kernel switching back to main works even when Meta-Daemon is offline.
    const snapLoadedOffline = await manager.getSnapshot({
      loadedChannel: "wip-loaded-offline",
      loadedDigest: loadedLocalRel.releaseDigest,
      safeRenderer: false,
    });
    expect(snapLoadedOffline.branches.map((b) => b.slug)).toEqual(["loaded-offline", "remote-mac"]);
    expect(snapLoadedOffline.branches[0]).toMatchObject({
      slug: "loaded-offline",
      loaded: true,
      remoteOnly: false,
      summary: "Offline loaded WIP",
    });

    // Switching channels preserves prod high-water mark
    const loadedWip = await manager.loadBranch("wip-remote-mac");
    expect(loadedWip.release.releaseDigest).toBe(remoteRel.releaseDigest);
    const loadedMain = await manager.loadBranch("prod");
    expect(loadedMain.release.releaseDigest).toBe(mainRel.releaseDigest);
  });

  it("picks the newest surface summary across electron-web and daemon on main", async () => {
    const root = makeTempDir();
    const home = path.join(root, "dev-editable");
    const configHome = path.join(root, "shared-editable");
    const builtIn = path.join(root, "builtin");
    mkdirSync(builtIn, { recursive: true });
    writeFileSync(path.join(builtIn, "index.html"), "<html>builtin</html>");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    mkdirSync(path.join(configHome, "keys"), { recursive: true });
    writeFileSync(path.join(configHome, "keys", "signing.public.pem"), publicKeyPem);

    const baseSha = "4".repeat(40);
    const daemonSha = "5".repeat(40);
    const uiRel = writeSignedRelease(configHome, privateKeyPem, publicKeyPem, {
      sourceSha: baseSha,
      summary: "Older UI change",
      html: "<html>ui</html>",
    });
    const prodChannelPath = path.join(configHome, "releases", "electron-web", "channel.json");
    mkdirSync(path.dirname(prodChannelPath), { recursive: true });
    writeFileSync(
      prodChannelPath,
      JSON.stringify(
        signEnvelope(
          {
            schemaVersion: 1,
            kind: "channel",
            channel: "prod",
            generation: 21,
            updatedAt: "2026-11-26T17:04:32.000Z",
            surfaces: {
              "electron-web": {
                releaseDigest: uiRel.releaseDigest,
                sourceSha: baseSha,
                runtimeVersion: "desktop-1",
                archiveUrl: "https://example.test/ui.tar.gz",
                manifestUrl: "https://example.test/ui.json",
                summary: "Older UI change",
                updatedAt: "2026-11-26T16:00:00.000Z",
              },
              daemon: {
                releaseDigest: "d".repeat(64),
                sourceSha: daemonSha,
                runtimeVersion: "daemon-1",
                archiveUrl: "https://example.test/daemon.tar.gz",
                manifestUrl: "https://example.test/daemon.json",
                summary: "Enable Antigravity response metadata",
                updatedAt: "2026-11-26T17:04:32.000Z",
              },
            },
          },
          privateKeyPem,
          publicKeyPem,
        ),
      ),
    );

    const store = new EditableReleaseStore({
      builtInDistDir: builtIn,
      home,
      publicKeyHome: configHome,
    });
    const manager = new EditableBranchManager({ home, configHome, store });

    const snap = await manager.getSnapshot({
      loadedChannel: "prod",
      loadedDigest: uiRel.releaseDigest,
      safeRenderer: false,
    });
    expect(snap.main.summary).toBe("Enable Antigravity response metadata");
    expect(snap.main.services).toEqual(["ui", "daemon"]);
  });
});
