# Maintaining the fork

This repository is Michael's long-term personal fork of Paseo. The policy (what the fork optimizes for, English-only copy) lives in the top of [CLAUDE.md](../CLAUDE.md). This doc owns the mechanics: which branch is what, how to sync with upstream, and how to keep the fork's footprint visible so each sync stays cheap.

## Branches

| Branch                 | Role                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `upstream/main`        | getpaseo/paseo. Read-only.                                                                            |
| `main`                 | Exact mirror of `upstream/main`. Never commit here; it only moves by fast-forward. Tracks `upstream`. |
| `paseo-customizations` | The fork. Every fork commit lives here or on a feature branch that merges here.                       |

Keep `main` a pure mirror. That is what makes `git log main..paseo-customizations` and GitHub's compare view answer "what has the fork changed" without guesswork. `backup/main-before-upstream-reset-*` exists because `main` once carried fork commits and had to be reset.

## Install and update remote daemons

The native fork CLI is `@infi-pc/paseo`. Its six supporting packages also publish under `@infi-pc`; npm aliases preserve the source imports. Keep the checkout's package names unchanged so upstream merges do not become a package rename exercise.

On each macOS or Linux host, install Node.js 22 or newer, then run:

```bash
npm install -g @infi-pc/paseo
paseo
```

Pair the host with your desktop and phone. **Update daemon** in the host's settings installs `@infi-pc/paseo@latest` and restarts that host. Updates are initiated from the app; this does not install a launchd/systemd service or an unattended update timer. Install agent CLIs and authenticate them as the same user that runs the daemon.

Publish a unique fork version without changing upstream's version files:

```bash
npm run fork:npm:pack -- --version 0.13.1-infi.20261030.1
node scripts/fork-npm.mjs --version 0.13.1-infi.20261030.1 --publish
```

The first command builds the daemon stack and writes seven tarballs under `artifacts/fork-npm/<version>/`. The second packs and publishes them in dependency order, with the CLI last. Fork releases explicitly use npm's `latest` tag even when the version contains `-infi`; that is the channel the app updater follows. Use a fresh version for each release. These headless packages do not build the optional daemon-served web UI.

GitHub Actions publishes through npm trusted publishing (OIDC); it does not use an `NPM_TOKEN` secret. Each of the seven packages trusts `infi-pc/paseo` and the workflow filename `fork-npm.yml`, with direct publishing enabled. To configure a new package, authenticate with npm 11.15 or newer and run:

```bash
npm trust github @infi-pc/paseo --file fork-npm.yml --repository infi-pc/paseo --allow-publish --yes
```

Repeat for each supporting package. npm requires browser authentication for these trust changes. Complete the first workflow publish within two days so the trust configuration does not expire.

To ship a daemon update, tag the desired commit on `paseo-customizations` and push the tag:

```bash
git tag fork-daemon-v0.13.1-infi.20261030.2
git push origin fork-daemon-v0.13.1-infi.20261030.2
```

The **Fork npm release** workflow builds, tests, and publishes all seven packages with provenance. These tags do not trigger the upstream desktop/mobile release workflows. Release tags are the trigger because `main` remains an upstream mirror; a workflow that exists only on the fork branch cannot use GitHub's manual workflow dispatch. Registry processing may delay availability after npm accepts a publish.

## Sync with upstream

Run this when upstream has moved. Start with the report so you know what you are walking into:

```bash
npm run fork:status
```

It fetches upstream and prints the lag of both branches, the fork-only commits, the fork footprint by package, upstream churn inside files the fork also modifies, and the result of an in-memory dry-run merge with the files that would conflict. Nothing is written. `--json` gives the same data for scripts.

Run [full local verification](testing.md#running-tests-locally) on the current fork and save the baseline, then sync:

```bash
git checkout main && git merge --ff-only upstream/main && git push origin main
git checkout paseo-customizations && git merge main
# resolve conflicts, then:
npm run typecheck && npm run lint && npm run format
git commit
```

Merge, don't rebase. `paseo-customizations` is shared across worktrees and origin, and its merge history is the record of what each upstream sync cost. If the dry run shows more than a handful of conflicts, do the merge in a throwaway worktree (`git worktree add /tmp/paseo-merge -b tmp/merge paseo-customizations`) so the main checkout and the dev daemon keep working while you resolve.

Conflict rules:

- Keep both sides. Upstream's change never gets dropped to make a fork feature fit; the fork feature gets re-applied on top of upstream's new shape.
- Non-English locale files: keep upstream's text and whatever fork blocks are already there. The fork does not maintain translations, so a fork key missing from `es.ts` is expected. That is why `TranslationResources` in `en.ts` has optional leaves and the locale files use a trailing `satisfies TranslationResources` instead of an annotation; keep that shape when upstream's header conflicts with it.
- A file upstream deleted and the fork edited: accept the deletion unless the fork edit was the only coverage of a fork feature.
- Finish with the repo checks in the task's package, then the targeted tests for every file that conflicted. Run [full local verification](testing.md#running-tests-locally) on the merged tree and compare it with the saved baseline.

After the merge, run `npm run fork:status` again. The conflict list should be empty and the merge base should be the new upstream head.

## Sync history

One row per upstream sync. Record what conflicted and what the merge broke silently (auto-merged code that typechecked or tested wrong), so the next sync starts from the last one's lessons.

| Date       | Upstream head | Fork commits | Conflicted files | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------- | ------------- | ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-09-24 | `e3c853df5`   | 25           | 37               | Merge `c97e1eb10`. Silent breakage: upstream's timeline projection collapsed tool-call rows so summary targets lost their seq (`agent-timeline-store.getRow`), upstream's exhaustive `diff-sharing.test.ts` demanded equality checks for fork fields, and a new layout-store test did not expect the fork's default chapters tab. Complexity lint tripped on four merged functions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2026-09-29 | `f232d23e9`   | 27           | 1                | Includes Sonnet 5.5. Resolved `bootstrap.ts` cleanup by retaining local credential deletion alongside fork summary and sleep cleanup. Auto-merged `registerSession` exceeded the complexity limit; extracted the existing response-metadata restore logic.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2026-09-30 | `5599f9e56`   | 27           | 1                | Retained recommended prompts while adopting configurable content width in `turn-footer.tsx`. Upstream removed `MAX_CONTENT_WIDTH`; updated the fork-owned pinned prompt to use `theme.contentMaxWidth`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2026-10-01 | `95774ba71`   | 33           | 2                | Kept fork imports alongside upstream's in `daemon-client.ts` and `agent-panel.tsx`. Silent breakage: upstream replaced `getProviderIcon` with the `useProviderIcon` hook, which broke the fork-owned `workspace-recent-agents-menu.tsx`; migrated it to the hook.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-10-12 | `06f052225`   | 41           | 22               | Adopted upstream’s shared Explorer tab row, compact header, hover-card component, and agent-message provenance while retaining fork panels, branch controls, summaries, and selection actions. Silent breakage: fork panel manifests needed close/singleton policy; launch catalog entries retained deleted toggle fields; stored-agent projection exceeded lint complexity; session test fixtures lacked the background recorder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2026-10-26 | `902b0c7a1`   | 47           | 57               | Adopted upstream’s Explorer shell, file panels, validator dispatch, workspace runtime store, and notification router while retaining fork panels, summaries, snoozes, and agent defaults. Upstream now owns IPv6 service connections. Silent breakage: Linear still imported navigation from the old package, file intelligence used the removed editor version, Chapters lacked the new All comparison, fork panels needed compact-sheet policy, and compact package-script discovery/search moved into Workspace actions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-11-01 | `fa89738e3`   | 54           | 43               | Adopted upstream restart recovery, asynchronous config and metadata access, persistent terminals, and selected overflow rows while retaining fork navigation, snoozes, summaries, and personal TestFlight builds. Silent breakage: script discovery needed awaited config, file links needed source-checkout normalization with outside-folder routing, and Codex title tests needed awaited notifications.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-11-11 | `47a746318`   | 59           | 80               | Adopted upstream plugin APIs, adaptive workspace chrome, hardware shortcuts, LegendList, background work, and streamed diffs. Preserved Inbox/project navigation, snoozes, response controls, scripts, and personal iOS identity. Silent breakage: streamed diffs dropped categories and code-intelligence identities; fork overlays and plan handoff needed new APIs; workspace listings became explicit. Full CI also exposed deferred auto-archive reads, inherited legacy diff metadata loss, a Pi fork-semantic assertion, and duplicate Add project actions. [Verification](qa-evidence/upstream-sync-2026-11-11/verification.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-11-21 | `0c02cfdfb`   | 79           | 45               | Adopted upstream chat rails, workspace archive operations, queued sends, GitHub watch batching, and release branches. Integrated Inbox and project navigation, shared snooze reads and PR polling, and personal TestFlight builds. The provider selector and diff hit geometry required fork call-site updates. The OpenCode persistence and sidebar visibility tests needed the fork’s response instructions and twenty-row limit in their fixtures. Snoozed completions had to skip unread notification deduplication so a muted finish would not consume the alert. Browser layout fixtures needed the project rail width and actual plugin row count. The Linear fixture needed the real layout constants, and cancellation coverage needed to queue the fake provider’s start before its terminal event. Terminal Find now waits for a parser event before enqueuing the next batch in its timing test. The MCP queue test waits for the recipient’s terminal event and metadata persistence before advancing its clock. The port-script fixture compares canonical working directories on macOS. CLI fixtures use an explicit repository for remote worktree lookups and disable the installed Antigravity usage source in the test daemon. |
| 2026-11-21 | `2445adecd`   | 86           | 0                | Included the custom model save fix that arrived during verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2026-11-22 | `08ad7c727`   | 88           | 4                | Adopted 0.17.1, composer-owned creation errors and retries, host heartbeat backoff, agent steering and interrupts, Antigravity history and turn fixes, plugin compiler cleanup, and removal of the OpenCode v2 chat notice. Kept the fork changelog, transcript picker, scoped CI, and per-runtime OpenCode test setup. Routed compiler changes to the macOS regression job.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 2026-12-12 | `6366e88d5`   | 168          | 194              | Local candidate for 0.21.1. Ported response metadata and tool labels to the asynchronous timeline and durable queue. Combined Inbox and project navigation with the split sidebar models and upstream status groups. Restored snooze checks, the Editable picker, hosted settings, script filtering and tunnel controls. Kept desktop history on Cmd/Ctrl plus brackets and moved relative workspace navigation to Cmd/Ctrl plus Alt and brackets. File-based usage fixtures must explicitly avoid the macOS Keychain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Keeping the footprint small

Each upstream file the fork modifies is a future conflict. Fork-owned files never conflict. When adding a feature:

- Put the feature in new files (a service, a schema module, a component) and touch upstream files only for the wiring: an import, a registration, a menu item, a feature flag.
- At every wiring site in an upstream file, leave a `// FORK(<feature>):` comment. `rg "FORK\("` then lists the fork's intrusions the same way `rg "COMPAT\("` lists shims, and a reader resolving a conflict knows which side of the hunk is fork code without opening git history.
- Prefer upstream's extension points (plugins, feature flags on `server_info.features`, provider registries) over editing core files. When a fork feature needs a protocol change, follow [protocol-compatibility.md](protocol-compatibility.md) as if upstream clients would talk to this daemon; the desktop app and the phone often run different builds of this fork.
- Do not fix upstream bugs on `paseo-customizations` unless they block a fork feature. Send those upstream; the fork inherits them on the next sync without carrying a diff.

## Feature ledger

One entry per fork feature: the commits that built it, the files that own it, and the upstream files it wires into. Update it when you add or remove a feature. The hotspot lists are the files to read first when `fork:status` reports conflicts.

Commits are the fork commits that built the feature (`git show --stat <sha>` for the full file list). "Owns" lists the fork-owned entry points. "Wires into" lists the upstream files the feature edits, largest first.

### Fork CI scope

- Owns: the normal/full mode policy in `.github/workflows/ci.yml`, its path filters and workflow contract tests, the app browser smoke command, and `scripts/verify-local.mjs`.
- Keeps routine verification scoped to this fork's workflows. See [CI modes and routing](testing.md#fork-ci-modes-and-routing).

### Personal iOS TestFlight builds

- Owns: `packages/app/testflight/config.js`, `scripts/build-ios-testflight.mjs`.
- Wires into: Expo app configuration, its existing test suite, root npm scripts, and the Markdown dependency patch.
- Uses Michael's Apple identity with local Xcode signing. See [iOS builds](ios.md).

### Editable Paseo

- Owns: `packages/editable-core/`, `packages/editable-cli/` (`paseo-ed` CLI + native macOS `clonefile(2)` helper), `infra/cloud-shelf/` (standalone Cloudflare Worker), `packages/desktop/src/editable/`, `packages/desktop/bin/paseo-ed`, `packages/app/src/editable/`, `packages/app/babel-editable-source.cjs`, `packages/desktop/src/daemon/daemon-release-loader.mts`, `packages/desktop/electron-builder.dev.yml`, `packages/desktop/build/paseo-dev-profile.json`.
- Wires into:
  - Desktop: `packages/desktop/src/main.ts`, `preload.ts`, `daemon/daemon-manager.ts`, `features/menu.ts`, `features/auto-updater.ts`, `window/renderer-recovery.ts`, `agent-navigation.ts`, `integrations/cli-install/install.ts`, `bin/paseo`, `electron-builder.yml`, `scripts/after-pack.js`, `scripts/after-sign.js`, `e2e/packaged-app-smoke.js`.
  - Server: `packages/server/scripts/supervisor-entrypoint.ts`, `packages/server/src/server/paseo-env.ts`.
  - App: `packages/app/src/app/_layout.tsx`, `components/left-sidebar.tsx`, `i18n/resources/en.ts`, `core-actions/internal/{actions,bindings,sections}.ts`, `babel.config.js`, `public/index.html`, `app.config.js`.
- Enables live self-editing in regular `/Applications/Paseo.app` whenever `~/.editable-paseo/config.json` exists (reusing `~/.paseo` `:6767` with signed UI and `daemon-1` hot-swaps, versioned on-disk recovery contract via `schemaVersion`/`minReaderVersion`, bundled `Contents/Resources/bin/paseo-ed`, quarantine/fallback recovery, isolated Workshop daemon on `:6769`, click-time rich context, and a `0600` Unix-socket live inspector queried by `paseo-ed app`). Also preserves the isolated side-by-side `Paseo Dev.app` sandbox (`~/.paseo-dev`, `:6770`, `paseo-dev:`). Personal TestFlight builds can opt in to signed Expo OTA releases. See [Editable Paseo](editable-paseo.md) for full architecture, CoW/`.warm` pool mechanics, rebuild steps, and gotchas.

### Inbox and project navigation

- Owns: `packages/app/src/components/sidebar/navigation/`.
- Wires into: sidebar shell, shared projection and shortcuts, group visibility, navigation actions, display preferences, desktop width calculation, and English resources.
- Keeps open work accounted for in Running, Inbox, or Snoozed; session shortcuts reuse host agents and existing read state. Deadline-aware snooze and the send dialog share the existing workspace snooze owner.
- Desktop project rail and compact drawer picker share selection. See [Inbox and project navigation](mobile-panels.md#inbox-and-project-navigation) for the activity and retention contract.

### Codex MCP consent for a session

- Wires into: `codex-app-server-agent.ts`, its provider test suite, `agent-stream/view.tsx`, and English permission labels.
- Remembers identical MCP consent prompts in the live agent session; closing or resuming the agent requires consent again. Data collection forms remain interactive.

### Workspace snoozing

- Owns: `packages/protocol/src/workspace-snooze.ts`, `packages/protocol/src/workspace-status-snooze.ts`, `packages/server/src/server/workspace-snooze/`, `packages/app/src/workspace-snooze/`.
- Wires into: workspace registry and directory payloads, session RPCs and permissions, daemon bootstrap and notification delivery, GitHub polling, Linear reads, auto-archive-on-merge, sidebar menus and group limits, app notification routing, and English resources.
- Inbox keeps timed, Luna-evaluated and status-change snoozes in a separate section. Project rows put awake workspaces first. See [workspace snoozing](agent-lifecycle.md#workspace-snoozing).

### Multiple transcripts in New Agent drafts

- Owns: `packages/app/src/transcript-picker/`.
- Wires into: `composer/draft/workspace-tab.tsx` and English draft labels.
- Open workspace chats can be toggled into a draft as independent snapshots. Selection follows the draft's attachment scope, including preselected fork context and removals through attachment pills.

### Assistant text-selection toolbar

- Owns: `packages/app/src/assistant-selection-toolbar/`.
- Wires into: `agent-stream/view.tsx`, `panels/agent-panel.tsx`, `hooks/use-fork-agent.ts`, `lib/overlay-root.ts`, and English action labels.
- Desktop selections can quote into the source draft or open a transcript-backed draft in the Explorer sidebar. The toolbar receives overlay keys without taking focus from the browser selection or composer.

### Fork from the latest response

- Wires into: `packages/server/src/server/agent/activity-curator.ts` and its existing test suite.
- Latest-response forks include current context; see [durable item anchors](timeline-sync.md#durable-item-anchors).

### Responsive browser preview scale

- Wires into: `packages/app/src/desktop/browser/pane/index.electron.tsx`, `desktop/browser/store/state.ts`, `desktop/browser/resident-webviews.ts`, and English browser labels.
- Responsive tabs default to 75% with a persisted percentage picker. Parking preserves logical viewport dimensions; see [browser capture](browser-capture-harness.md#mechanism).

### Host and project agent defaults

- Owns: `packages/protocol/src/agent-defaults.ts`, `packages/app/src/agent-defaults/`
- Wires into: daemon config schemas, resolution, store and bootstrap; `websocket-server.ts`; app agent-form resolution, project settings and host Agents settings.
- Shared defaults for new composers, with project overrides that follow worktree membership. See [default agents](data-model.md#default-agents).

### Linked Linear issues in the workspace header

- Owns: `packages/app/src/linear/`, `packages/server/src/services/linear-service.ts`, `packages/protocol/src/linear.ts`.
- Wires into: workspace actions, checkout session RPC dispatch, daemon capability reporting, client requests, and English resources.
- Uses the host's `linear` CLI and its existing workspace credentials. The daemon must have the CLI on its PATH; no credentials enter the app. Linking adds the PR URL as a Linear attachment. Creating an issue opens Linear's form, after which you can link its identifier.
- PR URLs are the lookup identity; a shared short-lived daemon cache prevents each connected client from launching another CLI process.

### Workspace PR toolbar buttons

- Owns: `packages/app/src/git/workspace-pull-request-button.tsx`
- Wires into: Git action policy and hook, `git/workspace-actions.tsx`, and the workspace header.
- Keeps the current PR directly accessible from the toolbar; branches without a PR offer creation from the grey icon's menu.
- `FORK(codiff-toolbar)` adds a Codiff shortcut in `git/workspace-actions.tsx`, wired through `workspace-screen.tsx` and the English resources. It appears when a PR is found and launches `codiff pr <number>` through the host's existing terminal profile flow.

### Project PR browser

- Commits: `80c69f95c`
- Owns: `packages/app/src/screens/project-pull-requests/` (view, model, checks, shortcut, overlay frame)
- Wires into: `packages/server/src/services/github-service.ts`, `packages/app/src/screens/new-workspace-screen.tsx`, `packages/app/src/git/use-forge-search-query.ts`, `packages/protocol/src/messages.ts`, `packages/app/src/utils/host-routes.ts`, `packages/server/src/services/forge-service.ts`
- Project-scoped overlay listing a repo's open PRs with CI check state; can seed a new workspace from a PR.

### PR polling cadence and merged-PR archive

- Commits: `429051faa`, `8e090cc2c`
- Owns: `packages/app/src/components/sidebar/merged-archive-action.*`
- Wires into: `packages/server/src/services/github-service.ts`, `packages/server/src/server/workspace-git-service.ts`, `packages/app/src/components/sidebar/sidebar-workspace-row-content.tsx`, `packages/app/src/hooks/use-client-activity.ts`, `packages/app/src/hooks/client-activity-tracker.ts`, `packages/server/src/server/session.ts`
- Focus-aware, rate-limit-budgeted PR polling tiers so merges and CI results land in seconds; one-click archive on merged rows.

### Fork-aware PR resolution

- Commits: `160430f94`
- Owns: nothing new
- Wires into: `packages/server/src/services/github-service.ts` (candidate selection rewrite), `docs/forge-providers.md`
- Looks up a fork's own PRs before falling back to the parent repository.

### Change statistics breakdown

- Commits: `80c69f95c`, `4f9a6f739`, `ff66c741b`
- Owns: `packages/server/src/git/change-stats/`, `packages/protocol/src/diff-stat.ts`, `packages/app/src/components/change-stats.tsx`
- Wires into: `packages/server/src/utils/checkout-git.ts`, `packages/app/src/composer/diff-stat-pill.tsx`, `packages/app/src/git/diff-pane.tsx`, `packages/app/src/git/file-header.tsx`, `packages/app/src/components/diff-stat.tsx`, `packages/app/src/git/diff-tree.ts`, `packages/app/src/components/workspace-hover-card.tsx`, `packages/app/src/components/sidebar-workspace-list.tsx`, `packages/server/src/server/utils/diff-highlighter.ts`
- Categorizes added/removed lines (code, tests, generated, docs, ...) and shows the breakdown in the diff tree, file headers, composer pill, and hover cards.

### Daemon shutdown confirmation

- Commits: `884ac282d`
- Owns: nothing new
- Wires into: `packages/desktop/src/main.ts`, `packages/desktop/src/daemon/quit-lifecycle.ts`, `packages/desktop/src/daemon/daemon-manager.ts`, `paseo.json`
- Confirms before quitting the desktop app when that would stop the daemon.
- Covers any running desktop-managed daemon in the home, not only one this app process launched. Upstream narrowed `isDesktopManagedDaemonRunningSync` and `stopDesktopDaemon` to the owned launch in #4575; the fork keeps the pid-file fallback and lets a confirmed `quit` stop an unowned desktop-managed daemon.

### package.json script discovery

- Commits: `41b31a3dd`, `4f9a6f739`, `ff66c741b`
- Owns: `packages/server/src/server/workspace-scripts/package-scripts.ts`
- See [managing workspace scripts](service-proxy.md#managing-workspace-scripts).

### Branch pair and base branch control

- Commits: `fae603ccb`
- Owns: `packages/app/src/screens/workspace/workspace-header-branches.tsx`
- Wires into: `packages/app/src/screens/workspace/workspace-screen.tsx`, `packages/app/src/screens/workspace/workspace-header-project-row.tsx`, `packages/server/src/server/session/checkout/checkout-session.ts`, `packages/server/src/utils/checkout-git.ts`, `packages/server/src/utils/worktree-metadata.ts`, `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client.ts`, `docs/glossary.md`, `public-docs/workspaces.md`
- Shows branch and base branch as a pair in the workspace header and lets you change the base there.

### Tool call summaries

- Commits: `4f9a6f739`, `fe676b131`, `ff66c741b`
- Owns: `packages/server/src/server/agent/tool-call-summaries/`, `packages/protocol/src/tool-call-summary.ts`, `packages/app/src/tool-calls/summary-label.tsx`
- Wires into: `packages/server/src/server/agent/agent-manager.ts`, `packages/app/src/components/message.tsx`, `packages/app/src/tool-calls/presentation.ts`, `packages/server/src/server/agent/agent-response-loop.ts`, `packages/server/src/server/agent/agent-timeline-store.ts`, `packages/app/src/components/tool-call-details.tsx`, `packages/server/src/server/websocket-server.ts` (`toolCallDescriptions` feature flag)
- Model-written labels for tool calls, streamed into the timeline so a collapsed tool call says what it did.

### Sleep prevention

- Commits: `4f9a6f739`, `59ed3d0cb`, `fb4f42001`
- Owns: `packages/server/src/server/sleep-inhibitor/`, `packages/app/src/hooks/use-sleep-prevention.ts`, `packages/app/src/components/desktop/keep-awake-indicator.tsx`, `packages/app/src/screens/settings/prevent-sleep-card.tsx`
- Wires into: `packages/server/src/server/bootstrap.ts`, `packages/server/src/server/websocket-server.ts`, `packages/server/src/server/session.ts`, `packages/app/src/stores/session-store.ts`, `packages/app/src/app/_layout.tsx`, `packages/server/src/server/config.ts`, `packages/server/src/server/persisted-config.ts`, `packages/app/src/screens/settings/host-page.tsx`
- Keeps the host awake while agents run, with a settings card and indicator.
- `sleep_prevention_changed` travels on the `status.server_info` event feed (see `sessionEventCategory` in `packages/server/src/server/session.ts`), and `Session` replays the current state when a client subscribes. Owned-subscription clients drop status messages that no subscription owns, so a raw socket send never reaches them.

### Pinned prompts

- Commits: `6843b4ff7`, `05382d877`, `0d3bda58e`
- Owns: `packages/app/src/agent-stream/pinned-prompt/`, `packages/app/src/agent-stream/reading-signal.ts`
- Wires into: `packages/app/src/agent-stream/view.tsx`, `packages/app/src/agent-stream/chat-outline/model.ts`, `packages/app/src/agent-stream/chat-outline/rail.web.tsx`
- Pins the prompt the agent is currently answering to the top of the timeline.

### Workspace status indicators

- Commits: `6843b4ff7`
- Owns: `packages/app/src/hooks/use-status-pulse.ts`
- Wires into: `packages/app/src/hooks/sidebar-workspaces-view-model.ts`, `packages/app/src/components/sidebar/project-leading-visual.tsx`, `packages/app/src/components/sidebar/sidebar-workspace-row-content.tsx`, `packages/app/src/hooks/use-sidebar-workspaces-list.ts`
- Live pulse on sidebar status dots; app focus regain triggers a forge status refresh (`session.ts` heartbeat).

### Background activity inspection

- Commits: `fe676b131`, `23cb8e83c`
- Owns: `packages/server/src/server/background-activity/recorder.ts`, `packages/app/src/background-activity/`
- Wires into: `packages/protocol/src/messages.ts`, `packages/server/src/server/session.ts`, `packages/app/src/screens/workspace/explorer-sidebar.tsx`, `packages/client/src/daemon-client.ts`, `packages/app/src/panels/panel-manifest.ts`, `packages/app/src/workspace-tabs/identity.ts`, `packages/server/src/server/authorization/operation-permissions.ts`
- Records off-timeline daemon work (summaries, git metadata, chapter runs) in an explorer panel.

### Plan handoff and copy actions

- Commits: `fe676b131`, `f777bc1b3`
- Owns: `packages/app/src/components/plan-handoff-button.tsx`, `packages/app/src/components/plan-copy-actions.tsx`
- Wires into: `packages/app/src/components/plan-card.tsx`
- Copy and "hand this plan to another agent" actions on a plan card.

### LocatorJS compose links

- Owns: `packages/protocol/src/compose-deep-link.ts`, `packages/app/src/compose/`, `packages/app/src/app/compose.tsx`.
- Wires into: desktop agent navigation and preload bridge, root app routes, workspace layout persistence, navigation focus recording, draft store, and English resources.
- Opens the last-focused agent in the exact worktree and appends an unsent source reference. See [desktop integration URLs](development.md#cli-reference).

### Navigation history and recently closed agents

- Commits: `f777bc1b3`, `ff66c741b`
- Owns: `packages/app/src/navigation/history/`, `packages/app/src/screens/workspace/workspace-recent-agents-menu.tsx`, `packages/app/src/workspace-tabs/recently-closed.ts`
- Wires into: `packages/app/src/core-actions/internal/bindings.ts`, `packages/app/src/navigation/history/recorder.tsx`, `packages/app/src/screens/workspace/workspace-desktop-tabs-row.tsx`, `packages/app/src/styles/theme.ts`, `packages/app/src/app/_layout.tsx`, `docs/expo-router.md`
- Browser-style back/forward plus a menu of recently closed agents.

### Response control (agent naming and summaries)

- Commits: `819cee695`, `c3e1edd11`
- Owns: `packages/protocol/src/response-control/footer.ts`, `packages/server/src/server/agent/response-control/session.ts`, `packages/app/src/response-control/`, `packages/app/src/screens/settings/response-control-card.tsx`
- Wires into: `packages/server/src/server/agent/agent-manager.ts`, `packages/app/src/agent-stream/layout.ts`, `packages/app/src/runtime/replica-cache/index.ts`, `packages/app/src/screens/workspace/workspace-screen.tsx`, `packages/app/src/screens/workspace/workspace-tab-menu.ts`, `packages/protocol/src/messages.ts`, `packages/website/public/schemas/paseo.config.v1.json`
- The agent emits a structured footer that auto-names tabs and summarizes each response.

### Chapter views for checkout diffs

- Commits: `23cb8e83c`
- Owns: `packages/server/src/server/chapters/`, `packages/protocol/src/chapters.ts`, `packages/app/src/chapters/`
- Wires into: `packages/protocol/src/messages.ts`, `packages/server/src/server/session.ts`, `packages/app/src/review/surface.tsx`, `packages/app/src/review/store.ts`, `packages/client/src/daemon-client.ts`, `packages/app/src/screens/workspace/explorer-sidebar.tsx`, `packages/app/src/stores/workspace-layout-store.ts`, `packages/app/src/workspace-tabs/identity.ts`, `packages/app/src/panels/diff-panel.tsx`, `docs/explorer-sidebar.md`
- Groups a checkout's diff into model-generated chapters with an outline panel.

### Host-backed TypeScript code intelligence

- Commits: `58edd998d`, `7da2f317e`
- Owns: `packages/server/src/server/code-language/`, `packages/protocol/src/code-language.ts`, `packages/app/src/code-language/`, `packages/app/src/git/diff-document/language-target.ts`
- Wires into: `packages/app/src/file-panels/source/editor/view.web.tsx`, `packages/app/src/git/diff-document/surface.web.tsx`, `packages/client/src/daemon-client.ts`, `packages/protocol/src/messages.ts`, `packages/app/src/panels/diff-panel.tsx`, `packages/app/src/workspace/file-open/index.ts`, `packages/server/src/server/authorization/operation-permissions.ts`, `packages/server/src/utils/checkout-git.ts`, `packages/desktop/electron-builder.yml`, `packages/server/package.json`, `docs/architecture.md`
- A TypeScript language service on the host gives file and diff viewers hover types, go-to-definition, and navigation, with process recovery.

### Source-accurate file links in agent activity

- Commits: `0f0ba1f1d`
- Owns: nothing new
- Wires into: `packages/app/src/assistant-file-links/parse.ts`, `packages/app/src/agent-stream/view.tsx`
- File references in agent output keep their originating checkout path.

### Fork process and review artifacts

- Commits: `fae603ccb`, `202ad64a9`, `7db463fe8`, `ff66c741b`, `fb4f42001`, `84dd166a1`
- Owns: the fork section of `CLAUDE.md`, this doc, `scripts/fork-status.mjs`, `findings/`
- Wires into: `CLAUDE.md`, `package.json` (`fork:status`)

### Standalone fork npm releases

- Owns: `scripts/fork-npm.mjs`, `packages/server/src/server/session/daemon/fork-npm.test.ts`, `.github/workflows/fork-npm.yml`
- Wires into: `package.json` (`fork:npm:pack`), daemon npm update target and install-origin checks, server version resolution, and CLI daemon runner resolution.
- Packages keep upstream import names through npm aliases. Install and update instructions live in [remote daemon installation](#install-and-update-remote-daemons).

### Shared hotspots

Upstream files that three or more features edit. These conflict on most syncs; read them with `git log -p main..paseo-customizations -- <file>` before resolving.

| File                                                                | Features                                          |
| ------------------------------------------------------------------- | ------------------------------------------------- |
| `packages/app/src/i18n/resources/en.ts`                             | nearly all                                        |
| `packages/protocol/src/messages.ts`                                 | 9                                                 |
| `packages/server/src/server/websocket-server.ts`                    | 9                                                 |
| `packages/server/src/server/session.ts`                             | 7                                                 |
| `packages/client/src/daemon-client.ts`                              | 5                                                 |
| `packages/app/src/screens/workspace/workspace-screen.tsx`           | 5                                                 |
| `packages/app/src/agent-stream/view.tsx`                            | 5                                                 |
| `packages/server/src/services/github-service.ts` (+ test)           | 4                                                 |
| `packages/server/src/utils/checkout-git.ts`                         | 4                                                 |
| `packages/server/src/server/authorization/operation-permissions.ts` | 4                                                 |
| `packages/app/src/runtime/replica-cache/index.ts`                   | 4                                                 |
| `packages/server/src/server/agent/agent-manager.ts`                 | 3                                                 |
| `packages/server/src/server/bootstrap.ts`                           | 3                                                 |
| `packages/app/src/stores/workspace-layout-store.ts`                 | 3                                                 |
| `packages/app/src/stores/session-store.ts`                          | 3                                                 |
| `packages/app/src/screens/workspace/explorer-sidebar.tsx`           | 3                                                 |
| `packages/app/src/git/diff-document/surface.web.tsx`                | 3                                                 |
| `packages/app/src/components/sidebar-workspace-list.tsx`            | 3                                                 |
| non-English `packages/app/src/i18n/resources/*.ts`                  | 3 (pre-policy translations; no longer maintained) |

## Review artifacts

`findings/` holds review-loop output for fork work (`CR*.md` reviewer findings, `FIXES-*.md` fix records, `evidence/` CI logs and screenshots). It is fork-owned and never conflicts. Delete a set once its branch has merged and the findings are resolved; the ledger above is the durable record.
