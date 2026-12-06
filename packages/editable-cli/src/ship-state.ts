import fs from "node:fs/promises";
import path from "node:path";
import { writeJsonAtomic } from "@getpaseo/editable-core";

export interface ResumableShipState {
  schemaVersion: 1;
  slug: string;
  wipSha: string;
  landedSha: string;
  fastForwarded: boolean;
  summary: string;
  changedFiles: string[];
  wantsElectron: boolean;
  wantsDaemon: boolean;
  pushed: boolean;
  pushWarning: string | null;
  publishedLocal: boolean;
  publishedCloud: boolean;
  publishWarning: string | null;
  electronReleaseDigest: string | null;
  daemonReleaseDigest: string | null;
  electronArchivePath: string | null;
  daemonArchivePath: string | null;
  generation: number | null;
  reusedElectron: boolean;
  reusedDaemon: boolean;
  updatedAt: string;
}

function shipStateDir(editableHome: string): string {
  return path.join(editableHome, "ship-state");
}

function shipStatePath(editableHome: string, slug: string): string {
  return path.join(shipStateDir(editableHome), `${slug}.json`);
}

function isValidShipState(raw: unknown): raw is ResumableShipState {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    r.schemaVersion === 1 &&
    typeof r.slug === "string" &&
    typeof r.wipSha === "string" &&
    typeof r.landedSha === "string" &&
    typeof r.fastForwarded === "boolean" &&
    typeof r.pushed === "boolean" &&
    typeof r.publishedLocal === "boolean" &&
    typeof r.publishedCloud === "boolean"
  );
}

export async function readShipState(
  editableHome: string,
  slug: string,
): Promise<ResumableShipState | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(shipStatePath(editableHome, slug), "utf8"));
    return isValidShipState(parsed) ? parsed : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

export async function writeShipState(
  editableHome: string,
  state: ResumableShipState,
): Promise<void> {
  await writeJsonAtomic(shipStatePath(editableHome, state.slug), {
    ...state,
    updatedAt: new Date().toISOString(),
  });
}

export async function deleteShipState(editableHome: string, slug: string): Promise<void> {
  await fs.rm(shipStatePath(editableHome, slug), { force: true });
}
