import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "../support/fixtures";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  connectWorkspaceSetupClient,
  openWorkspaceScriptsMenu,
} from "../support/helpers/workspace-setup";
import { getServerId } from "../support/helpers/server-id";
import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";

// Exit status uses zsh integration; Ubuntu's global completion prompt must not consume input.
test.use({ e2eDaemonEnvironment: { SHELL: "/bin/zsh", skip_global_compinit: "1" } });

test("nested package script remains executable by RPC and hidden from the configured script menu", async ({
  page,
}) => {
  const client = await connectWorkspaceSetupClient();
  const manifest = JSON.stringify({
    scripts: {
      build:
        "node -e \"setInterval(() => { if(require('fs').existsSync('finish')) process.exit(0) }, 50)\"",
    },
  });
  const repo = await createTempGitRepo("package-scripts-", {
    files: [
      { path: "package.json", content: JSON.stringify({ scripts: { build: "echo root" } }) },
      { path: "packages/web/package.json", content: manifest },
    ],
  });
  try {
    const created = await client.createWorkspace({
      source: { kind: "directory", path: repo.path },
    });
    expect(created.error).toBeFalsy();
    const workspaceId = created.workspace!.id;
    await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));

    await waitForWorkspaceTabsVisible(page);
    const id = "package.json:packages%2Fweb%2Fpackage.json:build";
    await expect
      .poll(async () =>
        (await client.listWorkspaceScripts(workspaceId)).scripts?.map((s) => s.scriptName),
      )
      .toContain(id);
    await expect(page.getByTestId("workspace-scripts-button")).toHaveCount(0);
    const result = await client.startWorkspaceScriptWithStatus(workspaceId, id);
    expect(result.error).toBeFalsy();
    await writeFile(join(repo.path, "packages/web/finish"), "done");
    await expect
      .poll(
        async () =>
          (await client.listWorkspaceScripts(workspaceId)).scripts?.find((s) => s.scriptName === id)
            ?.exitCode,
        { timeout: 30000 },
      )
      .toBe(0);
    await writeFile(join(repo.path, "packages/web/package.json"), "{");
    const names = async () =>
      (await client.listWorkspaceScripts(workspaceId)).scripts?.map((script) => script.scriptName);
    await expect.poll(names).toContain("package.json:package.json:build");
    await expect.poll(names).not.toContain(id);
    await writeFile(join(repo.path, "packages/web/package.json"), manifest);
    await expect.poll(names).toContain(id);
  } finally {
    await client.close();
    await repo.cleanup();
  }
});
test("long script lists stay bounded, scroll, and filter by name", async ({ page }, testInfo) => {
  const client = await connectWorkspaceSetupClient();
  const scripts = Object.fromEntries(
    Array.from({ length: 80 }, (_, index) => [
      `task-${String(index).padStart(2, "0")}`,
      { type: "task", command: "echo done" },
    ]),
  );
  const repo = await createTempGitRepo("script-search-", {
    paseoConfig: { scripts },
  });
  try {
    const created = await client.createWorkspace({
      source: { kind: "directory", path: repo.path },
    });
    expect(created.error).toBeFalsy();
    await page.goto(buildHostWorkspaceRoute(getServerId(), created.workspace!.id));
    await openWorkspaceScriptsMenu(page);
    const menu = page.getByTestId("workspace-scripts-menu");
    const lastRow = page.getByTestId("workspace-scripts-item-task-79");
    await expect(lastRow).toBeAttached();
    const bounds = await menu.boundingBox();
    expect(bounds!.height).toBeLessThanOrEqual(422);
    await lastRow.scrollIntoViewIfNeeded();
    await expect(lastRow).toBeInViewport();
    expect((await menu.boundingBox())!.height).toBeLessThanOrEqual(422);
    const search = page.getByTestId("workspace-scripts-search");
    await search.scrollIntoViewIfNeeded();
    await search.fill("TASK-79");
    await expect(menu.locator('[data-testid^="workspace-scripts-item-"]')).toHaveCount(1);
    await expect(lastRow).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("searched-scripts.png") });
    await search.fill("no-matches");
    await expect(menu).toContainText("No matching scripts");
    await search.fill("");
    await expect(menu.locator('[data-testid^="workspace-scripts-item-"]')).toHaveCount(80);
    await page.screenshot({ path: testInfo.outputPath("scrollable-scripts.png") });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("workspace-header-menu-trigger").click();
    await page.getByTestId("workspace-header-scripts").click();
    await page.getByTestId("workspace-scripts-search").fill("task-79");
    const mobileRows = page.locator('[data-testid^="workspace-scripts-row-"]');
    await expect(mobileRows).toHaveCount(1);
    await expect(mobileRows).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("compact-script-search.png") });
  } finally {
    await client.close();
    await repo.cleanup();
  }
});
