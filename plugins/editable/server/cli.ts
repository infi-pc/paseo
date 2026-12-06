import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PROGRESS_LINE_PREFIX = "PASEO_ED_PROGRESS:";

interface ParsedProgressLine {
  step: string;
  message: string;
  pct?: number;
  slug?: string;
  timestamp?: string;
}

export function resolveEditableHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.EDITABLE_PASEO_HOME?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".editable-paseo");
}

async function fileExists(filePath: string): Promise<boolean> {
  return access(filePath)
    .then(() => true)
    .catch(() => false);
}

/**
 * Resolves the pinned `paseo-ed` executable for Meta-Daemon delegation:
 * 1. Explicit `PASEO_ED_CLI` (set by Desktop's WorkshopDaemonManager to bundled `Resources/bin/paseo-ed`).
 * 2. Sibling `paseo-ed` next to `PASEO_CLI` (inside the same packaged app bundle).
 * 3. User-level `~/.local/bin/paseo-ed`.
 */
export async function resolvePinnedEditableCli(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const explicit = env.PASEO_ED_CLI?.trim();
  if (explicit && (await fileExists(explicit))) return explicit;

  const paseoCli = env.PASEO_CLI?.trim();
  if (paseoCli) {
    const sibling = path.join(path.dirname(paseoCli), "paseo-ed");
    if (await fileExists(sibling)) return sibling;
  }
  return path.join(os.homedir(), ".local", "bin", "paseo-ed");
}

function buildSubprocessEnv(editableHome: string, cliPath: string): NodeJS.ProcessEnv {
  const localBin = path.join(os.homedir(), ".local", "bin");
  const current = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (!current.includes(localBin)) current.unshift(localBin);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    EDITABLE_PASEO_HOME: editableHome,
    PASEO_ED_CLI: cliPath,
    PATH: current.join(path.delimiter),
  };
  delete env.PASEO_DEV_INSTANCE;
  return env;
}

export async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseProgressLine(line: string): ParsedProgressLine | null {
  if (!line.startsWith(PROGRESS_LINE_PREFIX)) return null;
  try {
    const parsed = JSON.parse(line.slice(PROGRESS_LINE_PREFIX.length)) as Record<string, unknown>;
    if (typeof parsed.step !== "string" || typeof parsed.message !== "string") return null;
    return {
      step: parsed.step,
      message: parsed.message,
      pct: typeof parsed.pct === "number" ? parsed.pct : undefined,
      slug: typeof parsed.slug === "string" ? parsed.slug : undefined,
      timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
    };
  } catch {
    return null;
  }
}

export async function runEditableCli(options: {
  args: string[];
  editableHome?: string;
  cliPath?: string;
  onProgress?: (event: ParsedProgressLine) => void;
  signal?: AbortSignal;
}): Promise<CliRunResult> {
  const editableHome = options.editableHome ?? resolveEditableHome();
  const cliPath = options.cliPath ?? (await resolvePinnedEditableCli());
  const env = buildSubprocessEnv(editableHome, cliPath);

  return new Promise<CliRunResult>((resolve, reject) => {
    const child = spawn(cliPath, options.args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stderrLineBuf = "";

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited
      }
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      if (!options.onProgress) return;
      stderrLineBuf += text;
      const lines = stderrLineBuf.split(/\r?\n/);
      stderrLineBuf = lines.pop() ?? "";
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) options.onProgress(progress);
      }
    });
    child.once("error", (err) => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.once("close", (code) => {
      options.signal?.removeEventListener("abort", onAbort);
      if (options.onProgress && stderrLineBuf) {
        const progress = parseProgressLine(stderrLineBuf);
        if (progress) options.onProgress(progress);
      }
      const cleanStderr = stderr
        .split(/\r?\n/)
        .filter((line) => !line.startsWith(PROGRESS_LINE_PREFIX))
        .join("\n")
        .trim();
      resolve({
        code: code ?? 1,
        stdout,
        stderr: cleanStderr,
        json: tryParseJsonObject(stdout),
      });
    });
  });
}
