# Editable Paseo

Editable Paseo lets you inspect and modify this personal Paseo fork while using `/Applications/Paseo.app` daily, with isolated Git worktrees, signed UI and daemon hot-swaps, and a read-only live app inspector.

## Architecture and repository topology

Editable Paseo lives directly inside the Paseo fork monorepo (`infi-pc/paseo`, branch `paseo-customizations`):

- Upstream mirror `main` stays read-only (see [Maintaining the fork](fork.md)).
- `~/.editable-paseo/repo` is a dedicated **detached-HEAD** clone tracking `paseo-customizations`. **Never edit files directly inside `~/.editable-paseo/repo`** and keep its `HEAD` detached so `paseo-ed ship` can advance `paseo-customizations` cleanly.
- Every editing session gets an isolated worktree under `~/.editable-paseo/worktrees/<slug>` on branch `ed/wip/<slug>`.
- Monorepo packages & infrastructure:
  - `packages/editable-core` (`@getpaseo/editable-core`, private) — single source of truth shared by Desktop and `paseo-ed`: Zod schemas, versioned recovery contract (`schemaVersion`/`minReaderVersion`), canonical JSON, Ed25519 signing/verification, safe tar.gz packing/extraction, Cloud Shelf sync, Paseo impact classifier, and monotonic state persistence.
  - `packages/editable-cli` (`@getpaseo/editable-cli`, private) — `paseo-ed` CLI, including the native macOS `clonefile(2)` helper (`packages/editable-cli/native/clonefile.c`). Bundled inside `Paseo.app/Contents/Resources/bin/paseo-ed` (with `clonefile-darwin` unpacked from `app.asar`), which Desktop prefers automatically over `~/.local/bin/paseo-ed`.
  - `infra/cloud-shelf` (standalone outside root npm `workspaces`) — Cloudflare Worker + R2 bucket hosting immutable signed archives, channel pointers, `wip-index.json`, and iOS Expo OTA manifests.

### Runtime directories

```text
~/.editable-paseo/
  config.json                       # baseBranch, autoPush, runtime versions, Cloud Shelf URL
  cloud.env                         # 0600 Cloud Shelf tokens (auto-loaded by paseo-ed)
  keys/                             # Ed25519 signing.private.pem (0600) + signing.public.pem
  repo/                             # Dedicated detached-HEAD clone (never edit directly)
  worktrees/<slug>/                 # Isolated WIP worktrees (branch ed/wip/<slug>)
  warm-pool/                        # 1-slot CoW standby worktree (slot/ + meta.json)
  locks/                            # Outside-worktree locks (<slug>.deps.{lock,ready}, warm-pool.lock)
  branches/<slug>.json              # Local WIP metadata (title, icon, agentId, services, digests)
  releases/
    electron-web/
      <digest>/                     # Extracted signed UI release + manifest.json
      channel.json                  # Signed prod channel pointer
      channels/
        wip-index.json              # Signed index of staged WIP branches
        wip-<slug>.json             # Per-WIP signed channel pointer
    daemon/<digest>/                # Extracted signed daemon-1 release + manifest.json
  device-state.json                 # Active, lastKnownGood, and quarantined UI + daemon digests
  inspector.json                    # 0600 pointer to editable-inspector.sock
  editable-inspector.sock           # 0600 local read-only HTTP-over-Unix-socket inspector

~/.paseo/                           # Live daily daemon (:6767) + editable-daemon-running.json
~/.paseo-workshop/                  # Isolated Workshop daemon (:6769, relay disabled)
```

## Official `Paseo.app` vs. `Paseo Dev.app` sandbox

- **Daily driver (`/Applications/Paseo.app`, bundle ID `sh.paseo.desktop`)**:
  - Automatically activates Editable mode whenever `~/.editable-paseo/config.json` exists.
  - Reuses live `~/.paseo` (`:6767`), `~/Library/Application Support/Paseo`, and `~/.local/bin/paseo`.
  - Disables upstream desktop auto-updates (`allowUpstreamDesktopUpdates()` defaults to `false`).
  - Enables `allowProductionSwap` in `packages/desktop/src/editable/daemon-swap.ts` so signed `daemon-1` releases can hot-swap `:6767`, while still strictly refusing to touch the Workshop daemon (`:6769`).
- **Isolated sandbox (`Paseo Dev.app`, bundle ID `cz.infi.paseo.dev`)**:
  - Built with `npm run build:dev-app --workspace=@getpaseo/desktop` (`electron-builder.dev.yml`, `build/paseo-dev-profile.json`).
  - Runs strictly isolated on `~/.paseo-dev`, port `6770`, scheme `paseo-dev:`, and release store `~/.paseo-dev/editable`. Never touches `~/.paseo` (`:6767`) or `~/.paseo-workshop` (`:6769`).
- **Workshop daemon (`~/.paseo-workshop`, `127.0.0.1:6769`, relay off)**:
  - Hosts the Workshop agents that edit Paseo so an agent modifying or swapping the live `:6767` daemon never kills itself.

## Services model and daemon hot-swap (`daemon-1`)

`classifyPaseoImpact()` maps changed files onto four user-facing services:

| Service   | Release surface | Runtime version | Delivery path                                 |
| --------- | --------------- | --------------- | --------------------------------------------- |
| `ui`      | `electron-web`  | `desktop-1`     | Signed renderer hot-swap (no app rebuild)     |
| `daemon`  | `daemon`        | `daemon-1`      | Signed daemon hot-swap (keeps terminals open) |
| `desktop` | —               | —               | Local rebuild of `Paseo.app` required         |
| `ios`     | `ios-ota`       | Expo runtime    | Signed Expo OTA (or Xcode rebuild if native)  |

### How `daemon-1` hot-swap works

1. Signed daemon tarballs extract under `~/.editable-paseo/releases/daemon/<digest>/`, with entrypoint `node_modules/@getpaseo/server/dist/scripts/supervisor-entrypoint.js`.
2. Electron launches the daemon with `PASEO_EDITABLE_DAEMON_DIR` and `--import=.../daemon-release-loader.mjs` (compiled from `packages/desktop/src/daemon/daemon-release-loader.mts`). The loader serves `@getpaseo/*` code from the signed release directory while resolving third-party runtime dependencies from packaged `app.asar`.
3. `packages/server/scripts/supervisor-entrypoint.ts` explicitly forwards `--import=.../daemon-release-loader.mjs` from `process.execArgv` to spawned worker processes because packaged Electron helper processes can ignore `NODE_OPTIONS`.
4. `keepsTerminalsOnStop("editable_swap", "darwin" | "linux")` keeps active terminal sessions alive across daemon swaps.

### Quarantine and recovery

- **Versioned recovery contract (`schemaVersion` / `minReaderVersion`):** On-disk state files (`device-state.json`, `config.json`, signed channel/release manifests) carry `schemaVersion` and `minReaderVersion`. If a newer `paseo-ed` or future app version writes state requiring a newer reader (`minReaderVersion > EDITABLE_READER_VERSION`), the Desktop Recovery Kernel fails closed to the bundled renderer + bundled daemon without crashing and without overwriting `device-state.json`.
- If a hot-swapped daemon fails startup or health checks, Desktop records its digest in `device-state.json` under `quarantinedDaemonDigests` and automatically falls back to `lastKnownGoodDaemonDigest` or the bundled daemon inside `Paseo.app`.
- When loading a UI-only WIP branch, `usableProdDaemonPointer()` in `packages/desktop/src/editable/branches.ts` ignores quarantined `prod` daemon pointers so a previously quarantined `prod` daemon cannot block UI branch switching.
- **Important:** When a fix lands in daemon launch/supervisor code (such as `supervisor-entrypoint.ts`), publish a fresh signed `daemon` release to `prod` (`paseo-ed build-daemon` + `paseo-ed sign-publish --channel prod --upload`) so older incompatible daemon artifacts are replaced on Cloud Shelf.

## Fast worktree creation (`clonefile(2)` + `.warm` pool)

Paseo uses npm workspaces with a ~1.5 MB `package-lock.json` and 13 `patch-package` postinstall patches (`scripts/postinstall-patches.mjs`), resulting in a ~3.1 GB `node_modules` tree. Two alternatives were evaluated and intentionally rejected:

- **Top-level `node_modules` symlink farm:** unsafe if a WIP runs `npm install`, shares mutable `.cache`/`.vite` state across parallel worktrees, trips Metro/Watchman, and breaks active WIPs when the base checkout reinstalls.
- **Switching Paseo to `pnpm`:** still runs postinstall patches and `build:app-deps` (slower than CoW cloning) and adds heavy conflict friction on every upstream sync.

Instead, `paseo-ed` uses two layers on macOS APFS:

1. **Native APFS `clonefile(2)` helper (`packages/cli/native/clonefile.c` -> `dist/bin/clonefile-darwin`):**
   - Clones `node_modules` using `clonefile(src, dst, CLONE_NOFOLLOW)` (~5.6s vs ~22s for `cp -cRP`), preserving relative workspace symlinks (`@getpaseo/* -> ../../packages/*`) with full copy-on-write isolation. Falls back to `cp -cRP` on macOS or `cp --reflink=auto` on Linux if unavailable.
2. **Lockfile-stamped 1-slot `.warm` standby pool (`~/.editable-paseo/warm-pool/`):**
   - Keeps one pre-cloned worktree (`warm-pool/slot`) stamped in `meta.json` with `git rev-parse <baseSha>:package-lock.json` and `node_modules` mtimes.
   - `paseo-ed wip create <slug>` atomically claims the warm slot via `git worktree move` (~370ms with ready `node_modules` + `dist`) and spawns a background refill.
   - Code-only commits on `paseo-customizations` fast-refresh the existing warm slot via `git reset --hard` (~360–850ms). Lockfile or `node_modules` changes self-invalidate the slot; `paseo-ed ship` also refreshes `~/.editable-paseo/repo/node_modules` when `package-lock.json` changes.
   - If the warm slot is cold or busy, `wip create` returns immediately with a bare worktree and launches lock-coordinated background `paseo-ed wip bootstrap-deps <slug>`. Locks live under `~/.editable-paseo/locks/<slug>.deps.{lock,ready}` (outside the worktree so `git status` stays clean). Commands that need dependencies (`verify`, `stage`, `preview`, `build-electron`, `build-daemon`, `ship`, `check`) automatically wait for that lock.

## Branching, Stage/Ship, Auto-Sync, and `paseo-ed check`

### In-app editing flow

1. Press **`Option + Click`** on any element (or use the bottom-right Editable pill) to open the embedded Workshop popover.
2. Submitting a prompt creates a WIP branch (`ed/wip/<slug>`) and optimistically renders it in the branch list immediately (`pendingBranches` in `use-workshop.ts`).
3. The Workshop prompt is intent-first: pure questions leave the worktree unedited; requested changes are edited, verified, and staged by the agent via `paseo-ed stage <slug> --summary "..." --upload`. **Workshop agents never run `ship`.**
4. Clicking **Load** on a staged WIP switches the live UI and/or daemon to that branch's signed `wip-<slug>` channel.
5. Clicking **Ship** runs `paseo-ed ship <slug> --upload`:
   - Reuses staged verification if the worktree is clean and unchanged since `stage`.
   - Lands Git changes onto `paseo-customizations` **before** updating any release channel pointer.
   - If the branch fast-forwards (`behindMain === 0`), promotes the already-staged signed UI/daemon artifacts straight to `prod` without rebuilding; if diverged, merges and rebuilds cleanly.
   - Cleans up the WIP worktree, updates `wip-index.json`, and triggers a background `.warm` refill.

### Resolve upstream on demand

Open **Editable Paseo → Upstream** to see how many commits on the local `upstream/main` tracking ref are missing from `paseo-customizations`. **Refresh upstream** fetches only that ref. Opening the panel reads local Git data. Neither operation creates an agent or enables an automation.

**Start resolving** fetches again and pins one commit. Workshop creates a standard Editable branch from the fork with an automatic-mode agent. **Open sync** reopens the same chat even after upstream advances. Finish or discard that WIP before starting a new one. The resolver follows [the fork conflict rules](fork.md#sync-with-upstream) in its own worktree. It compares baseline and merged verification, checks affected fork features and stages the candidate. A failing check belongs in the same chat.

Use **Load** to try hot-swappable changes. For changes to native code or dependencies, test the separately signed desktop candidate. **Ship** remains a human action. The Workshop plugin checks that the reviewed, clean commit includes both the pinned upstream and the current fork and has a complete passing `npm run verify:local` report under `artifacts/local-verification`. Merge any newer fork changes into the WIP and repeat the checks before retrying.

Workshop runs its own bundled Editable plugin. The host on port 6769 must provide `editable.upstream`. Loading a renderer and Main daemon release alone does not upgrade Workshop.

### Auto-sync and `git-sync`

- When `~/.editable-paseo/config.json` sets `"autoPush": true`, `paseo-ed ship` automatically pushes `paseo-customizations` to `origin` after landing (soft-warning when offline instead of failing the ship; pass `--no-push` to skip).
- `paseo-ed git-sync` fetches `origin` and fast-forwards `paseo-customizations` (and pushes if local is ahead and `autoPush` is enabled). Desktop's `branches.ts` triggers `git-sync` in the background, throttled to at most once every 60 seconds.

### Fast local confidence check (`paseo-ed check`), GC (`paseo-ed gc`), and desktop rebuilds

Instead of waiting on full GitHub CI, run:

```bash
paseo-ed check                  # Check current Paseo checkout (or ~/.editable-paseo/repo)
paseo-ed check <slug>           # Check a specific WIP worktree
paseo-ed check --isolated       # Check baseBranch in a clean detached CoW worktree
paseo-ed check --playwright     # Include Playwright browser smoke in an isolated PASEO_HOME
paseo-ed gc --dry-run           # Preview unreferenced release & stale staging cleanup
paseo-ed gc --keep 5            # Prune old unreferenced releases (never deletes active/LKG/channels)
paseo-ed rebuild-desktop        # Build signed macOS arm64 Paseo.app + smoke + recovery gate + stage
paseo-ed rebuild-desktop --swap # Same as above, then back up and APFS CoW swap /Applications/Paseo.app
```

`paseo-ed check` runs full-workspace `tsgo`, `oxlint`, `oxfmt --check`, `editable-core`/`editable-cli` tests, script contracts, built-in plugin tests, desktop editable/preload/cli-install tests, app editable unit tests, and optional Playwright browser smoke tests against an isolated temporary `PASEO_HOME`.

### General Project Automations (`plugins/automations`)

Built-in plugin `plugins/automations` provides general host-local project automations across all Paseo hosts (daily MacBook Pro `:6767`, Meta-Daemon `:6769`, Mac mini, or Linux hosts) with zero special-casing:

- **Triggers:** `git-ref` (SHA-deduplicated remote/local ref polling + instant `automations.trigger` RPC) and standard 5-field `cron` (optional IANA timezone).
- **Actions (isolated detached worktree, concurrency=1 per rule):**
  - `command`: deterministic shell command (**0 LLM tokens when green**; bounded log + status history; optional `onFailure: "spawn-agent"` creates a worktree agent with commit SHA, diff summary, and failing log in Paseo Inbox).
  - `agent`: spawns a Paseo agent in an isolated worktree via `context.paseo`.
- **Opt-in security invariant:** Repositories may declare suggested `"automations"` presets in `paseo.json`, surfaced read-only in the **Automations** screen (`automations.presets.discover`). Untrusted repos never auto-execute commands; each host must explicitly enable presets into its local `<PASEO_HOME>/automations.json`.

## Click-time rich context, live inspector (`paseo-ed app`), and redaction policy

### Click-time context

When you **`Option + Click`** an element:

1. Before mounting `<InlinePopover>`, Desktop captures a cropped PNG screenshot via `window.paseoDesktop.editable.captureScreenshot` (padded around the target rect, resized to <=1200px wide).
2. The renderer captures a compact `EditableElementSnapshot` (React fiber ancestor stack, props, hooks, DOM neighborhood, overflow metrics, computed styles, viewport, theme/density, and a 60-second health digest of recent errors/warnings/failed requests/long tasks) and pins the element as the inspector's active `--target`.

### Live inspector CLI (`paseo-ed app`)

Desktop serves a read-only HTTP-over-Unix-socket bridge at `~/.editable-paseo/editable-inspector.sock` (mode `0600`, pointer written to `~/.editable-paseo/inspector.json`). No MCP tools are registered, avoiding prompt schema bloat.

```bash
paseo-ed app status
paseo-ed app screenshot --target [--out /tmp/shot.png]
paseo-ed app dom --target [--depth 4] [--full]
paseo-ed app react --target [--component Name] [--full]
paseo-ed app css --target                    # Uses Electron CDP CSS.getMatchedStylesForNode
paseo-ed app logs [--level error|warn|all] [--limit 50]
paseo-ed app network [--failed] [--limit 50]
paseo-ed app perf                            # Long tasks, event timing, heap + Electron processMetrics
paseo-ed app store [session|settings|layout] [--agent <id>] [--full]
```

Always-on renderer ring buffers stay strictly bounded (80 console logs, 80 fetch entries, 50 performance entries, 20 breadcrumbs) with no idle `requestAnimationFrame` loop.

### Secret-only redaction policy

Because Editable Paseo runs locally on your own personal machine, inspection uses **secret-only redaction**:

- **Always redacted:** `Authorization`, `Cookie`, `Set-Cookie`, bearer/JWT tokens, and fields matching token/secret/password/apiKey/privateKey patterns.
- **Kept inspectable:** real UI text, chat content, React props/hooks, DOM/CSS styles, bounded ring buffers, and cropped screenshots. Output is truncated for compactness by default and available untruncated via `--full`.

## Rebuilding `/Applications/Paseo.app` locally and rollback

UI (`packages/app/**`) and daemon (`packages/server/**`, `packages/protocol/**`, `plugins/**`) edits hot-swap automatically. Rebuild `/Applications/Paseo.app` only when `packages/desktop/src/**` or native/packaging dependencies change:

```bash
paseo-ed rebuild-desktop        # Stages verified signed Paseo-<sha>.app and prints swap command
paseo-ed rebuild-desktop --swap # Builds, verifies, backs up /Applications/Paseo.app, and swaps via APFS CoW
```

### Recovery options

- **Native menu:** **Editable -> Use Recovery Renderer** (works even when renderer JS cannot boot).
- **CLI rollback:** `paseo-ed rollback-local` (reverts to `lastKnownGoodDigest` and quarantines the broken digest) or `paseo-ed rollback-local --packaged` (reverts to the bundled renderer).
- **Git rollback:** `paseo-ed revert <sha> [--push]`.
- **Full app backup:** `/Applications/Paseo Backup.app` (created prior to cutover).

## Operational gotchas and invariants

- **Never edit `~/.editable-paseo/repo` directly** — keep its `HEAD` detached. Do manual Paseo work in a normal worktree, push/merge to `paseo-customizations`, and let `paseo-ed git-sync` fast-forward the clone.
- **Sandboxed preload rule:** `packages/desktop/src/preload.ts` MUST NOT emit any runtime import other than `"electron"`. Import Editable types with `import type` only (enforced by `packages/desktop/src/preload-sandbox.test.ts`).
- **macOS `SUN_LEN` limit (104 bytes):** Unix domain socket paths fail with `EINVAL` if longer than 104 bytes. Tests such as `inspector-server.test.ts` use short `/tmp` paths when `os.tmpdir()` is long.
- **Stale protocol types after merges:** After pulling or merging changes touching `packages/protocol`, run `npm run build:protocol` so `packages/protocol/dist/*.d.ts` is current before running `tsgo`.
- **Isolated test home:** Never point tests, `verify`, or `check` at live `~/.paseo` (`:6767`); always run them against a temporary `PASEO_HOME`.
