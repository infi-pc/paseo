import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";

import { buildToolCallPresentation, type ToolCallPresentationIcon } from "./presentation";

const fakeIcons = {
  bot: (() => null) as ToolCallPresentationIcon,
  brain: (() => null) as ToolCallPresentationIcon,
  eye: (() => null) as ToolCallPresentationIcon,
  wrench: (() => null) as ToolCallPresentationIcon,
};

function fakeResolveIcon(
  toolName: string,
  detail: ToolCallDetail | undefined,
): ToolCallPresentationIcon {
  if (detail?.type === "plain_text" && detail.icon === "bot") {
    return fakeIcons.bot;
  }
  if (detail?.type === "plan") {
    return fakeIcons.brain;
  }
  if (detail?.type === "read") {
    return fakeIcons.eye;
  }
  if (toolName === "exec_command") {
    return fakeIcons.wrench;
  }
  return fakeIcons.wrench;
}

describe("tool-call presentation", () => {
  it("shows provider titles immediately, ahead of generated and inferred labels", () => {
    const presentation = buildToolCallPresentation({
      toolName: "Bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "cat /tmp/file.txt" },
      metadata: {
        "paseo.toolCallTitle": "Inspect configuration",
        "paseo.toolCallInputSummary": { description: "Old generated label" },
      },
      resolveIcon: fakeResolveIcon,
    });
    expect(presentation.inputLabel).toBe("Inspect configuration");
  });
  it("builds badge, detail, icon, and file-open policy in one model", () => {
    const presentation = buildToolCallPresentation({
      toolName: "read_file",
      status: "completed",
      error: null,
      cwd: "/tmp/repo",
      detail: {
        type: "read",
        filePath: "/tmp/repo/src/index.ts",
        content: "console.log('hi');",
      },
      resolveIcon: fakeResolveIcon,
    });

    expect(presentation).toMatchObject({
      displayName: "Read",
      summary: "src/index.ts",
      icon: fakeIcons.eye,
      isLoadingDetails: false,
      hasDetails: true,
      canOpenDetails: true,
      openFilePath: "/tmp/repo/src/index.ts",
      isPlan: false,
    });
  });

  it("shows a shell call awaiting its command as Shell, loading its details", () => {
    const presentation = buildToolCallPresentation({
      toolName: "Bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "" },
      resolveIcon: fakeResolveIcon,
    });

    expect(presentation).toMatchObject({
      displayName: "Shell",
      summary: undefined,
      isLoadingDetails: true,
      hasDetails: false,
      canOpenDetails: true,
    });
  });

  it("marks running calls without meaningful detail as loading details", () => {
    const presentation = buildToolCallPresentation({
      toolName: "exec_command",
      status: "running",
      error: null,
      detail: {
        type: "unknown",
        input: {},
        output: null,
      },
      resolveIcon: fakeResolveIcon,
    });

    expect(presentation).toMatchObject({
      displayName: "Exec command",
      icon: fakeIcons.wrench,
      isLoadingDetails: true,
      hasDetails: false,
      canOpenDetails: true,
      openFilePath: null,
      isPlan: false,
    });
  });

  it("keeps plan calls out of the expandable badge path", () => {
    const presentation = buildToolCallPresentation({
      toolName: "ExitPlanMode",
      status: "completed",
      error: null,
      detail: {
        type: "plan",
        text: "1. Do the thing",
      },
      resolveIcon: fakeResolveIcon,
    });

    expect(presentation.isPlan).toBe(true);
    expect(presentation.icon).toBe(fakeIcons.brain);
  });
});

it("uses generated descriptions for the preview and full details without hiding failures", () => {
  const description = "Ran the app's type check. It failed because a property is missing.";
  const presentation = buildToolCallPresentation({
    toolName: "exec_command",
    status: "failed",
    error: "exit 1",
    detail: {
      type: "shell",
      command: "npm run typecheck",
      output: "Missing property",
      exitCode: 1,
    },
    metadata: { "paseo.toolCallSummary": { description } },
    resolveIcon: fakeResolveIcon,
  });
  expect(presentation).toMatchObject({
    displayName: "Shell",
    summary: description,
    description,
    errorText: "exit 1",
    canOpenDetails: true,
  });
});

it("shows a linked file read immediately and keeps input separate from the result", () => {
  const input = {
    toolName: "exec_command",
    error: null,
    detail: { type: "shell", command: "cat /Users/me/.claude/plans/keep-awake.md" } as const,
    resolveIcon: fakeResolveIcon,
  };
  expect(buildToolCallPresentation({ ...input, status: "running" })).toMatchObject({
    inputLabel: "Read keep-awake.md",
    openFilePath: "/Users/me/.claude/plans/keep-awake.md",
    description: undefined,
  });
  expect(
    buildToolCallPresentation({
      ...input,
      status: "completed",
      metadata: {
        "paseo.toolCallInputSummary": { description: "Read keep-awake.md" },
        "paseo.toolCallSummary": { description: "Plan: prevent Mac sleep during agent runs" },
      },
    }),
  ).toMatchObject({
    inputLabel: "Read keep-awake.md",
    description: "Plan: prevent Mac sleep during agent runs",
  });
});

it("opens result files relative to the command directory", () => {
  expect(
    buildToolCallPresentation({
      toolName: "exec_command",
      status: "completed",
      error: null,
      cwd: "/repo",
      detail: { type: "shell", command: "rg sleep src", cwd: "/repo/packages/app" },
      metadata: {
        "paseo.toolCallSummary": {
          description: "Found sleep.ts handler",
          filePath: "src/sleep.ts",
        },
      },
      resolveIcon: fakeResolveIcon,
    }).outputFilePath,
  ).toBe("/repo/packages/app/src/sleep.ts");
});

it.each([
  ["agent_finished", "Agent finished"],
  ["agent_errored", "Agent errored"],
  ["agent_needs_permission", "Agent needs permission"],
  ["agent_closed", "Agent closed"],
] as const)("presents the %s notification from its plain-text detail", (toolName, heading) => {
  const detail = {
    type: "plain_text" as const,
    label: "QA messenger",
    text: "The delivered notification.",
    icon: "bot" as const,
  };
  const presentation = buildToolCallPresentation({
    toolName,
    status: "completed",
    error: null,
    detail,
    resolveIcon: fakeResolveIcon,
  });
  expect(presentation.displayName).toBe(heading);
  expect(presentation.summary).toBe("QA messenger");
  expect(presentation.icon).toBe(fakeIcons.bot);
  expect(presentation.detail).toEqual(detail);
  expect(presentation.canOpenDetails).toBe(true);
});

it("shows the target agent title as context for Paseo agent tools", () => {
  const presentation = buildToolCallPresentation({
    toolName: "mcp__paseo__kill_agent",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: { agentId: "agt_1" }, output: null },
    targetAgentTitle: "Reviewer",
    resolveIcon: fakeResolveIcon,
  });
  expect(presentation.displayName).toBe("Kill agent");
  expect(presentation.summary).toBe("Reviewer");
});

it("labels an MCP call from its identity, not the provider's spelling", () => {
  const presentation = buildToolCallPresentation({
    toolName: "mcp_test_mcp_echo_ping",
    mcp: { server: "test_mcp", tool: "echo_ping" },
    status: "completed",
    error: null,
    resolveIcon: fakeResolveIcon,
  });
  expect(presentation.displayName).toBe("test_mcp.echo_ping");
});
