import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import type { AssistantFileLinkDaemonClient } from "@/assistant-file-links/provider";
import { useSessionStore } from "@/stores/session-store";
import { i18n } from "@/i18n/i18next";
import { WEB_RENDERERS } from "./renderers.web";
import { PENDING_MARKDOWN_LINK } from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";

const Link = WEB_RENDERERS.link;
const LINK_TEXT = "src/index.ts";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function anchorPropsFor(url: string) {
  return { href: url };
}

function renderAnchor(link: { url: string; sourceType?: "markdown" | "text" | "inline-code" }) {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  const anchorProps = anchorPropsFor(link.url);
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Link link={link} anchorProps={anchorProps}>
          {LINK_TEXT}
        </Link>
      </QueryClientProvider>,
    ),
  );
  const anchor = container.querySelector("a");
  if (!anchor) {
    throw new Error("Expected a rendered link");
  }
  return anchor;
}

it("marks a link it recognized from a path for selection copy", () => {
  const anchor = renderAnchor({ url: LINK_TEXT, sourceType: "text" });
  expect(anchor.getAttribute("href")).toBe(LINK_TEXT);
  expect(anchor.getAttribute("data-paseo-markdown-recognized-link")).toBe("true");
});

it("leaves an authored link wrapped", () => {
  const anchor = renderAnchor({ url: "https://example.test/doc", sourceType: "markdown" });
  expect(anchor.hasAttribute("data-paseo-markdown-recognized-link")).toBe(false);
});

it("loads visible PR links before focus and restores their status with a fresh query cache", async () => {
  if (!Link) throw new Error("Expected a web link renderer");
  await page.viewport(1280, 900);
  const serverId = "pr-link-preview-host";
  const sessionStore = useSessionStore.getState();
  const prUrl = "https://github.com/acme/other-repo/pull/42";
  const href = `${prUrl}/files#diff-1`;
  let finishLookup: () => void = () => {};
  const lookup = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  const searchForge = vi.fn(async () => {
    await lookup;
    return {
      items: [
        {
          kind: "change_request",
          number: 42,
          title: "Fix checkout",
          url: prUrl,
          state: "MERGED",
          body: null,
          labels: [],
          reviewDecision: "APPROVED",
          checks: [{ name: "Build", status: "success", url: null }],
        },
      ],
      authState: "authenticated",
      error: null,
      requestId: "test",
    };
  });
  sessionStore.initializeSession(serverId, null);
  sessionStore.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: null,
    features: { githubPullRequestLinkPreview: true },
  });
  const client = previewClient(searchForge);
  const link = markdownLinkFor(href);
  const anchorProps = anchorPropsFor(href);
  const renderPr = (queryClient: QueryClient, key: string) =>
    act(() =>
      root.render(
        <QueryClientProvider key={key} client={queryClient}>
          <AssistantFileLinkResolverProvider
            client={client}
            serverId={serverId}
            workspaceRoot="/workspace"
            enablePullRequestLinkPreviews
          >
            <Link link={link} anchorProps={anchorProps}>
              Pull request
            </Link>
          </AssistantFileLinkResolverProvider>
        </QueryClientProvider>,
      ),
    );
  try {
    renderPr(new QueryClient(), "initial");
    await expect
      .element(page.getByRole("img", { name: "Loading pull request status" }))
      .toBeInTheDocument();
    await expect.element(page.getByRole("img", { name: "Loading CI status" })).toBeInTheDocument();
    expect(searchForge).toHaveBeenCalledTimes(1);
    finishLookup();
    await expect.element(page.getByRole("img", { name: "Merged" })).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
      container.querySelector("a")?.focus();
    });
    await expect.element(page.getByRole("tooltip")).toHaveTextContent("Fix checkout");
    await expect.element(page.getByRole("tooltip")).toHaveTextContent("Build: Passed");
    await expect.element(page.getByRole("img", { name: "Merged" })).toBeInTheDocument();
    await expect.element(page.getByRole("img", { name: "Checks passed" })).toBeInTheDocument();
    expect(getComputedStyle(page.getByRole("link").element()).whiteSpace).toBe("nowrap");
    await expect.element(page.getByRole("link")).toHaveAttribute("href", href);
    expect(searchForge).toHaveBeenCalledExactlyOnceWith({
      cwd: "/workspace",
      query: prUrl,
      kinds: ["change_request"],
      limit: 1,
    });
    renderPr(new QueryClient(), "reloaded");
    await expect.element(page.getByRole("img", { name: "Merged" })).toBeInTheDocument();
    await expect.element(page.getByRole("img", { name: "Checks passed" })).toBeInTheDocument();
    expect(searchForge).toHaveBeenCalledTimes(1);
  } finally {
    finishLookup();
    act(() => sessionStore.clearSession(serverId));
  }
});

function markdownLinkFor(url: string) {
  return { url, sourceType: "markdown" } as const;
}

function previewClient(searchForge: AssistantFileLinkDaemonClient["searchForge"]) {
  return {
    searchForge,
    getDirectorySuggestions: async () => ({ entries: [], error: null }),
  };
}
const PENDING_LINK = { url: PENDING_MARKDOWN_LINK, sourceType: "markdown" as const };
const PENDING_ANCHOR_PROPS = {
  href: PENDING_MARKDOWN_LINK,
  style: { color: "rgb(56, 189, 248)" },
};

it("renders a pending streaming link as a non-interactive link-styled span", () => {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <MarkdownStreamingContext.Provider value={true}>
          <Link link={PENDING_LINK} anchorProps={PENDING_ANCHOR_PROPS}>
            Paseo docs
          </Link>
        </MarkdownStreamingContext.Provider>
      </QueryClientProvider>,
    ),
  );
  expect(container.querySelector("a")).toBeNull();
  const span = container.querySelector("span");
  expect(span?.textContent).toBe("Paseo docs");
  expect(span?.style.color).toBe("rgb(56, 189, 248)");
  expect(span?.style.overflowWrap).toBe("anywhere");
});

it("rewrites navigable paseo:// links to in-app web routes on browser web and keeps custom app schemes", () => {
  const internalAnchor = renderAnchor({
    url: "paseo://h/srv-1/agent/agent-2",
    sourceType: "markdown",
  });
  expect(internalAnchor.getAttribute("href")).toBe("/h/srv-1/agent/agent-2");

  const customAnchor = renderAnchor({
    url: "vscode://file/tmp/a.ts",
    sourceType: "markdown",
  });
  expect(customAnchor.getAttribute("href")).toBe("vscode://file/tmp/a.ts");
});

const BLOCKED_LINKS = [
  { url: "javascript:alert(1)", sourceType: "markdown" as const },
  { url: "ms-msdt:/id%20PCWDiagnostic", sourceType: "markdown" as const },
  { url: "paseo://pair#offer=secret", sourceType: "markdown" as const },
  { url: "paseo://app/chat", sourceType: "markdown" as const },
];

it("renders blocked and unroutable paseo:// links as inert spans without an anchor", () => {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  for (const blockedLink of BLOCKED_LINKS) {
    const client = new QueryClient();
    const blockedAnchorProps = anchorPropsFor(blockedLink.url);
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Link link={blockedLink} anchorProps={blockedAnchorProps}>
            Blocked label
          </Link>
        </QueryClientProvider>,
      ),
    );
    expect(container.querySelector("a"), `expected no anchor for ${blockedLink.url}`).toBeNull();
    expect(container.textContent).toContain("Blocked label");
  }
});
