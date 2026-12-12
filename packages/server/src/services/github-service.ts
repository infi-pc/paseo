import { LRUCache } from "lru-cache";
import type { ChangeRequestSource } from "./change-request-source.js";
import {
  GITHUB_POLL_CHECK_CONTEXT_FIELDS,
  describeGitHubChangeRequest,
  githubChangeRequestHost,
  readGitHubChangeRequests,
  resolveGitHubChangeRequest,
} from "./github-change-requests.js";
import { z } from "zod";
import {
  canonicalGitHubPullRequestUrl,
  isGitHubHost,
  parseGitHubRemoteIdentity,
  parseGitHubRemoteUrl,
  parseGitRemoteLocation,
} from "@getpaseo/protocol/git-remote";
import { findExecutable } from "../executable-resolution/executable-resolution.js";
import { runGitCommand } from "../utils/run-git-command.js";
import {
  buildForkLocalBranchName,
  buildPullHeadCheckoutRefs,
} from "../utils/change-request-checkout.js";
import { execCommand } from "../utils/spawn.js";
import { resolveSshHostname } from "../utils/ssh-hostname.js";
import {
  type CachedCliPathResolver,
  CLI_AUTH_PROBE_TIMEOUT_MS,
  createCachedCliPathResolver,
  createForgeCliRunner,
  ForgeAuthenticationError,
  ForgeCliMissingError,
  parseCliJsonOutput,
  runWithResolvedCliPath,
  ForgeCommandError,
  type ForgeCommandFailureParams,
} from "./forge-cli-command.js";
import {
  computeChecksStatus,
  compareTimelineItems,
  createUnavailableSearchResult,
  isOnDefaultBranch,
  normalizeForgeSearchKinds,
  parseOptionalTime,
} from "./forge-service.js";
import type {
  CheckAnnotation,
  CheckDetails,
  CheckFailedJob,
  CurrentPullRequestLookup,
  CurrentPullRequestStatus,
  DisablePullRequestAutoMergeOptions,
  EnablePullRequestAutoMergeOptions,
  ForgeReadOptions,
  ForgeService,
  IssueSummary,
  MergePullRequestOptions,
  PullRequestCheck,
  PullRequestCheckoutTarget,
  PullRequestCheckStatus,
  PullRequestCommandStatus,
  PullRequestMergeMethod,
  PullRequestReviewDecision,
  PullRequestSummary,
  PullRequestTimeline,
  PullRequestTimelineError,
  PullRequestTimelineErrorKind,
  PullRequestTimelineItem,
  PullRequestTimelineReviewState,
  SearchResult,
} from "./forge-service.js";
import {
  isGitHubPullRequestStatusFacts,
  type GitHubPullRequestStatusFacts,
} from "./github-facts.js";

export type {
  CheckAnnotation,
  CheckDetails,
  CheckFailedJob,
  CreatePullRequestOptions,
  CurrentPullRequestStatus,
  DisablePullRequestAutoMergeOptions,
  EnablePullRequestAutoMergeOptions,
  ForgeAuthState,
  ForgeReadOptions,
  ForgeService,
  ForgeSpecificStatusFacts,
  GetCheckDetailsOptions,
  GetPullRequestOptions,
  GetPullRequestTimelineOptions,
  IssueSummary,
  ListIssuesOptions,
  ListPullRequestsOptions,
  MergePullRequestOptions,
  PullRequestAutoMergeResult,
  PullRequestCheck,
  PullRequestCheckoutTarget,
  PullRequestChecksStatus,
  PullRequestCheckStatus,
  PullRequestCommandStatus,
  PullRequestCreateResult,
  PullRequestMergeable,
  PullRequestMergeMethod,
  PullRequestMergeResult,
  PullRequestReviewDecision,
  PullRequestSummary,
  PullRequestTimeline,
  PullRequestTimelineCommentLocation,
  PullRequestTimelineError,
  PullRequestTimelineErrorKind,
  PullRequestTimelineItem,
  PullRequestTimelineReviewState,
  SearchIssuesAndPrsOptions,
  SearchResult,
} from "./forge-service.js";
export type { GitHubPullRequestStatusFacts } from "./github-facts.js";

const DEFAULT_GITHUB_CACHE_TTL_MS = 30_000;
const CHECK_ANNOTATION_PAGE_MAX = 20;
const CHECK_LOG_TAIL_MAX_LINES = 200;
const CHECK_LOG_TAIL_MAX_BYTES = 16 * 1024;
const CHECK_LOG_TAIL_CACHE_MAX_ENTRIES = 128;
const ACTIONS_JOB_PAGE_MAX = 100;
const FAILED_CHECK_JOB_LIMIT = 5;
export const GITHUB_POLL_FAST_INTERVAL_MS = 20_000;
export const GITHUB_POLL_SLOW_INTERVAL_MS = 120_000;
export const GITHUB_POLL_ERROR_BACKOFF_CAP_MS = 300_000;
// An open PR whose checks have settled sits on its own tier between the two. Merging happens
// after checks settle, so open → merged is precisely the transition the slow tier reports
// latest — but it is also visible from the state round alone, which is the cheap half of a
// poll. The tier only runs that half, and its cadence floats with what the round measured.
export const GITHUB_POLL_OPEN_SETTLED_MIN_INTERVAL_MS = 30_000;
// How long a settled open PR's checks may be reused before the checks round runs again. The
// state round still runs every tick, so a check going back to pending after a rerun surfaces
// within this window rather than within the state cadence.
export const GITHUB_POLL_CHECKS_INTERVAL_MS = 120_000;
// Share of GitHub's 5,000 GraphQL points/hour the settled-open tier will spend on a host.
// The rest of the quota belongs to `gh` calls agents make, which Paseo cannot see and which
// share the same token — going over would trip the reserve pause and black out polling
// entirely (see pauseGitHubPollsAtReserve).
export const GITHUB_POLL_BUDGET_POINTS_PER_HOUR = 750;
export const GITHUB_POLL_BUDGET_WINDOW_MS = 3_600_000;
// GitHub reports no check runs at all between accepting a push and materializing
// the queued workflow, so an open PR whose CI is about to start looks settled and
// would drop to the slow interval — showing the first running check up to two
// minutes late. Keep such a PR on the fast interval for this long after its head
// first appeared. The poll target key includes the head sha, so the window
// restarts on every push and expires for PRs that genuinely never run checks.
export const GITHUB_POLL_AWAITING_CHECKS_WINDOW_MS = 300_000;
// The PR status poller batches every due target into aliased GraphQL queries
// instead of one `gh pr view` + facts query per workspace. Cost scales with the
// GraphQL point budget (5,000/hour), so the batch size and the shared poll time
// grid below exist to keep a many-workspace daemon from exhausting the quota
// machine-wide (issues #3587 / #2470).
export const GITHUB_POLL_BATCH_MAX = 25;
export const GITHUB_POLL_ALIGNMENT_MS = 5_000;
// Refocusing the app pulls every retained poll forward. The user can alt-tab in and out
// repeatedly, so the whole host is rate limited to one such round per window — without it,
// a window switch costs a full batch round every time.
export const GITHUB_POLL_NOW_MIN_INTERVAL_MS = 30_000;
const GITHUB_GRAPHQL_RESERVE_RATIO = 0.4;
const GITHUB_GRAPHQL_RESET_GRACE_MS = 1_000;
const BATCH_PR_CANDIDATE_LIMIT = 10;
// How many of a fork branch's own pull requests are read in full. One is the
// normal case; the rest are earlier attempts on the same branch, and the one
// carrying the checkout's head commit is read whichever attempt it belongs to.
const FORK_PR_VIEW_LIMIT = 3;
const FORK_PR_PAGE_SIZE = 100;
const FROZEN_PR_CHECKS_CACHE_MAX_ENTRIES = 512;
const GITHUB_CACHE_MAX_ENTRIES = 1024;
const GITHUB_REPO_VIEW_CACHE_MAX_ENTRIES = 512;
const GITHUB_CWD_CACHE_MAX_ENTRIES = 512;
const GITHUB_ENV = {
  GIT_TERMINAL_PROMPT: "0",
} as const;
// Matches the glab/tea adapters' command timeout so a hung `gh` invocation
// (e.g. a stalled network call) fails the same way across every forge.
const GITHUB_COMMAND_TIMEOUT_MS = 30_000;
const REPO_HOST_NULL_TTL_MS = 60_000;
const GIT_ORIGIN_URL_READ_TIMEOUT_MS = 5_000;

const LabelSchema = z.object({
  name: z.string().optional(),
});

const GitHubIssueSummarySchema = z.object({
  number: z.number(),
  title: z.string().catch(""),
  url: z.string().catch(""),
  state: z.string().catch(""),
  body: z.string().nullable().catch(null),
  labels: z.array(LabelSchema).catch([]),
  updatedAt: z.string().catch(""),
});

const GitHubPullRequestSummarySchema = z.object({
  isDraft: z.boolean().optional(),
  reviewDecision: z.string().nullish(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  statusCheckRollup: z.unknown().optional(),
  number: z.number(),
  title: z.string().catch(""),
  url: z.string().catch(""),
  state: z.string().catch(""),
  body: z.string().nullable().catch(null),
  baseRefName: z.string().catch(""),
  headRefName: z.string().catch(""),
  labels: z.array(LabelSchema).catch([]),
  updatedAt: z.string().catch(""),
});

const GitHubRepositoryListItemSchema = z.object({
  id: z.union([z.string(), z.number()]),
  name: z.string(),
  nameWithOwner: z.string(),
  description: z.string().nullable().optional(),
  isPrivate: z.boolean(),
  updatedAt: z.string(),
  sshUrl: z.string(),
  url: z.string(),
});

const GitHubRepositorySearchItemSchema = z.object({
  id: z.union([z.string(), z.number()]),
  name: z.string(),
  fullName: z.string(),
  description: z.string().nullable().optional(),
  isPrivate: z.boolean(),
  updatedAt: z.string(),
  url: z.string(),
});

const PullRequestCheckRunNodeSchema = z.object({
  __typename: z.literal("CheckRun"),
  databaseId: z.number().nullable().optional(),
  name: z.string(),
  workflowName: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  detailsUrl: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  checkSuite: z
    .object({
      workflowRun: z
        .object({
          databaseId: z.number().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

const PullRequestStatusContextNodeSchema = z.object({
  __typename: z.literal("StatusContext"),
  context: z.string(),
  state: z.string().nullable().optional(),
  targetUrl: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
});

const PullRequestStatusCheckRollupNodeSchema = z.discriminatedUnion("__typename", [
  PullRequestCheckRunNodeSchema,
  PullRequestStatusContextNodeSchema,
]);

const PullRequestStatusCheckRollupArraySchema = z.array(z.unknown());
const LegacyPullRequestStatusCheckRollupSchema = z.object({
  contexts: z.array(z.unknown()),
});

const GitHubCheckRunDetailsSchema = z.object({
  id: z.number(),
  name: z.string().catch(""),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
  details_url: z.string().nullable().optional(),
  output: z
    .object({
      title: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      text: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  check_suite: z
    .object({
      workflow_run: z
        .object({
          id: z.number().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

const GitHubCheckAnnotationSchema = z.object({
  path: z.string().optional(),
  start_line: z.number().optional(),
  end_line: z.number().optional(),
  annotation_level: z.string().optional(),
  message: z.string().optional(),
  title: z.string().optional(),
  raw_details: z.string().optional(),
});

const GitHubCheckAnnotationsSchema = z.array(GitHubCheckAnnotationSchema).catch([]);

const GitHubActionsJobSchema = z.object({
  id: z.number(),
  name: z.string().catch(""),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
});

const GitHubActionsJobsSchema = z.object({
  jobs: z.array(GitHubActionsJobSchema).catch([]),
});

const PullRequestReviewDecisionSchema = z
  .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
  .nullable()
  .catch(null);

const HeadRepositoryOwnerSchema = z
  .object({
    login: z.string().optional(),
  })
  .nullable()
  .optional();

const PullRequestMergeableSchema = z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).catch("UNKNOWN");

const GitHubAutoMergeRequestSchema = z
  .object({
    enabledAt: z.string().nullable().optional().catch(null),
    mergeMethod: z.string().nullable().optional().catch(null),
    enabledBy: z
      .object({
        login: z.string().nullable().optional().catch(null),
      })
      .nullable()
      .optional()
      .catch(null),
  })
  .nullable()
  .optional()
  .catch(null);

const GitHubPullRequestFactsGraphqlSchema = z.object({
  data: z.object({
    repository: z
      .object({
        autoMergeAllowed: z.boolean().optional().catch(false),
        mergeCommitAllowed: z.boolean().optional().catch(false),
        squashMergeAllowed: z.boolean().optional().catch(false),
        rebaseMergeAllowed: z.boolean().optional().catch(false),
        viewerDefaultMergeMethod: z.string().nullable().optional().catch(null),
        pullRequest: z
          .object({
            mergeStateStatus: z.string().nullable().optional().catch(null),
            autoMergeRequest: GitHubAutoMergeRequestSchema,
            viewerCanEnableAutoMerge: z.boolean().optional().catch(false),
            viewerCanDisableAutoMerge: z.boolean().optional().catch(false),
            viewerCanMergeAsAdmin: z.boolean().optional().catch(false),
            viewerCanUpdateBranch: z.boolean().optional().catch(false),
            isMergeQueueEnabled: z.boolean().optional().catch(false),
            isInMergeQueue: z.boolean().optional().catch(false),
          })
          .nullable()
          .optional()
          .catch(null),
      })
      .nullable()
      .optional()
      .catch(null),
  }),
});

const CurrentPullRequestStatusSchema = z.object({
  number: z.number().optional(),
  url: z.string().catch(""),
  title: z.string().catch(""),
  state: z.string().catch(""),
  isDraft: z.boolean().optional().catch(false),
  baseRefName: z.string().catch(""),
  headRefName: z.string().catch(""),
  headRefOid: z.string().optional(),
  updatedAt: z.string().optional(),
  mergedAt: z.string().nullable().optional(),
  statusCheckRollup: z.unknown().optional(),
  reviewDecision: z.unknown().optional(),
  mergeable: PullRequestMergeableSchema.optional().default("UNKNOWN"),
  headRepositoryOwner: HeadRepositoryOwnerSchema,
});

const TimelineAuthorSchema = z
  .object({
    login: z.string().optional(),
    url: z.string().nullable().optional(),
    avatarUrl: z.string().nullable().optional(),
  })
  .nullable()
  .optional();

const PullRequestTimelineReviewNodeSchema = z.object({
  id: z.string().catch(""),
  state: z.string().catch(""),
  body: z.string().nullable().catch(null),
  bodyHTML: z.string().nullable().catch(null),
  url: z.string().catch(""),
  submittedAt: z.string().nullable().catch(null),
  author: TimelineAuthorSchema,
});

const PullRequestTimelineCommentNodeSchema = z.object({
  id: z.string().catch(""),
  body: z.string().nullable().catch(null),
  bodyHTML: z.string().nullable().catch(null),
  url: z.string().catch(""),
  createdAt: z.string().nullable().catch(null),
  author: TimelineAuthorSchema,
});

const PullRequestReviewThreadCommentNodeSchema = PullRequestTimelineCommentNodeSchema.extend({
  pullRequestReview: z
    .object({ id: z.string().catch("") })
    .nullable()
    .optional()
    .catch(null),
});

const PullRequestReviewThreadNodeSchema = z.object({
  id: z.string().catch(""),
  path: z.string().catch(""),
  line: z.number().nullable().optional().catch(null),
  startLine: z.number().nullable().optional().catch(null),
  isResolved: z.boolean().catch(false),
  isOutdated: z.boolean().catch(false),
  comments: z
    .object({
      nodes: z.array(PullRequestReviewThreadCommentNodeSchema).catch([]),
      pageInfo: z.object({ hasNextPage: z.boolean().catch(false) }).catch({ hasNextPage: false }),
    })
    .catch({ nodes: [], pageInfo: { hasNextPage: false } }),
});

const PullRequestTimelinePageInfoSchema = z.object({
  hasNextPage: z.boolean().catch(false),
});

const PullRequestTimelineGraphqlSchema = z.object({
  data: z
    .object({
      repository: z
        .object({
          pullRequest: z
            .object({
              number: z.number().optional(),
              reviews: z
                .object({
                  nodes: z.array(PullRequestTimelineReviewNodeSchema).catch([]),
                  pageInfo: PullRequestTimelinePageInfoSchema.catch({ hasNextPage: false }),
                })
                .catch({ nodes: [], pageInfo: { hasNextPage: false } }),
              comments: z
                .object({
                  nodes: z.array(PullRequestTimelineCommentNodeSchema).catch([]),
                  pageInfo: PullRequestTimelinePageInfoSchema.catch({ hasNextPage: false }),
                })
                .catch({ nodes: [], pageInfo: { hasNextPage: false } }),
              reviewThreads: z
                .object({
                  nodes: z.array(PullRequestReviewThreadNodeSchema).catch([]),
                  pageInfo: PullRequestTimelinePageInfoSchema.catch({ hasNextPage: false }),
                })
                .catch({ nodes: [], pageInfo: { hasNextPage: false } }),
            })
            .nullable()
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
});

const GitHubDefaultBranchSchema = z.object({
  defaultBranchRef: z.object({ name: z.string() }).nullish(),
});

const GitHubRepoViewSchema = GitHubDefaultBranchSchema.extend({
  owner: z
    .object({
      login: z.string().optional(),
    })
    .nullable()
    .optional(),
  name: z.string().optional(),
  parent: z
    .object({
      owner: z
        .object({
          login: z.string().optional(),
        })
        .nullable()
        .optional(),
      name: z.string().optional(),
    })
    .nullable()
    .optional(),
});

const ForkPullRequestRefsSchema = z.array(
  z.object({
    number: z.number(),
    head: z
      .object({ sha: z.string().catch("") })
      .nullable()
      .optional(),
  }),
);

const PullRequestCheckoutTargetSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z
        .object({
          number: z.number(),
          baseRefName: z.string().catch(""),
          headRefName: z.string().catch(""),
          isCrossRepository: z.boolean().catch(false),
          headRepositoryOwner: z
            .object({
              login: z.string().catch(""),
            })
            .nullable()
            .optional(),
          headRepository: z
            .object({
              sshUrl: z.string().nullable().optional(),
              url: z.string().nullable().optional(),
            })
            .nullable()
            .optional(),
        })
        .nullable(),
    }),
  }),
});

const PULL_REQUEST_CHECKOUT_TARGET_QUERY = `
query PullRequestCheckoutTarget($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      baseRefName
      headRefName
      isCrossRepository
      headRepositoryOwner {
        login
      }
      headRepository {
        sshUrl
        url
      }
    }
  }
}`;

const CURRENT_PR_STATUS_BASE_FIELDS =
  "number,url,title,state,isDraft,baseRefName,headRefName,headRefOid,updatedAt,mergedAt,reviewDecision,mergeable,headRepositoryOwner";
const CURRENT_PR_STATUS_FIELDS = `${CURRENT_PR_STATUS_BASE_FIELDS},statusCheckRollup`;

const PULL_REQUEST_STATUS_FACTS_QUERY = `
query PullRequestStatusFacts($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    autoMergeAllowed
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    viewerDefaultMergeMethod
    pullRequest(number: $number) {
      mergeStateStatus
      autoMergeRequest {
        enabledAt
        mergeMethod
        enabledBy {
          login
        }
      }
      viewerCanEnableAutoMerge
      viewerCanDisableAutoMerge
      viewerCanMergeAsAdmin
      viewerCanUpdateBranch
      isMergeQueueEnabled
      isInMergeQueue
    }
  }
}`;

const PULL_REQUEST_TIMELINE_QUERY = `
query PullRequestTimeline($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      reviews(first: 100) {
        nodes {
          id
          state
          body
          bodyHTML
          url
          submittedAt
          author {
            login
            url
            avatarUrl
          }
        }
        pageInfo {
          hasNextPage
        }
      }
      comments(first: 100) {
        nodes {
          id
          body
          bodyHTML
          url
          createdAt
          author {
            login
            url
            avatarUrl
          }
        }
        pageInfo {
          hasNextPage
        }
      }
      reviewThreads(first: 100) {
        nodes {
          id
          path
          line
          startLine
          isResolved
          isOutdated
          comments(first: 100) {
            nodes {
              id
              body
              bodyHTML
              url
              createdAt
              author {
                login
                url
                avatarUrl
              }
              pullRequestReview {
                id
              }
            }
            pageInfo {
              hasNextPage
            }
          }
        }
        pageInfo {
          hasNextPage
        }
      }
    }
  }
}`;

const BatchPollPrNodeSchema = z.object({
  number: z.number(),
  url: z.string().catch(""),
  title: z.string().catch(""),
  state: z.string().catch(""),
  isDraft: z.boolean().optional().catch(false),
  baseRefName: z.string().catch(""),
  headRefName: z.string().catch(""),
  headRefOid: z.string().catch(""),
  updatedAt: z.string().optional(),
  mergedAt: z.string().nullable().optional(),
  mergeable: PullRequestMergeableSchema.optional().default("UNKNOWN"),
  reviewDecision: z.unknown().optional(),
  headRepositoryOwner: HeadRepositoryOwnerSchema,
  mergeStateStatus: z.string().nullable().optional().catch(null),
  autoMergeRequest: GitHubAutoMergeRequestSchema,
  viewerCanEnableAutoMerge: z.boolean().optional().catch(false),
  viewerCanDisableAutoMerge: z.boolean().optional().catch(false),
  viewerCanMergeAsAdmin: z.boolean().optional().catch(false),
  viewerCanUpdateBranch: z.boolean().optional().catch(false),
  isMergeQueueEnabled: z.boolean().optional().catch(false),
  isInMergeQueue: z.boolean().optional().catch(false),
});

const BatchPollRepositorySchema = GitHubDefaultBranchSchema.extend({
  owner: z.object({ login: z.string().optional() }).nullable().optional().catch(null),
  isFork: z.boolean().optional().catch(false),
  parent: z
    .object({ owner: z.object({ login: z.string() }), name: z.string() })
    .nullable()
    .optional()
    .catch(null),
  autoMergeAllowed: z.boolean().optional().catch(false),
  mergeCommitAllowed: z.boolean().optional().catch(false),
  squashMergeAllowed: z.boolean().optional().catch(false),
  rebaseMergeAllowed: z.boolean().optional().catch(false),
  viewerDefaultMergeMethod: z.string().nullable().optional().catch(null),
  pullRequests: z.object({ nodes: z.array(BatchPollPrNodeSchema) }),
});
// FORK(workspace-snooze): validate observations separately so a failed field cannot
// erase a healthy sibling or turn a nullable review into a successful read.
const FixedPollRepositorySchema = z.object({
  pullRequest: z
    .object({
      number: z.number().int().positive(),
      state: z.unknown().optional(),
      isDraft: z.unknown().optional(),
      reviewDecision: z.unknown().optional(),
    })
    .nullable(),
});
const FixedPollStateSchema = z.object({
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
});
const FixedPollReviewSchema = z
  .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
  .nullable();
const GraphqlErrorsSchema = z.object({
  errors: z
    .array(
      z.object({
        path: z.array(z.union([z.string(), z.number()])).nullish(),
      }),
    )
    .optional(),
});
type GraphqlErrorPath = NonNullable<z.infer<typeof GraphqlErrorsSchema>["errors"]>[number]["path"];

const GitHubGraphqlRateLimitSchema = z.object({
  limit: z.number(),
  remaining: z.number(),
  resetAt: z.string(),
  /** Points this query actually cost. Drives the settled-open tier's cadence. */
  cost: z.number().optional(),
});

const GitHubRateLimitResponseSchema = z.object({
  resources: z.object({
    graphql: z.object({
      remaining: z.number(),
      reset: z.number(),
    }),
  }),
});

const BatchChecksCommitSchema = z.object({
  commit: z.object({
    statusCheckRollup: z
      .object({
        contexts: z.object({ nodes: z.array(z.unknown()) }),
      })
      .nullable()
      .optional(),
  }),
});

const BatchChecksRepositorySchema = z.object({
  pullRequest: z
    .object({
      commits: z.object({ nodes: z.array(BatchChecksCommitSchema) }),
    })
    .nullable(),
});

// GraphQL CheckRun nodes carry the workflow name behind
// checkSuite.workflowRun.workflow.name; the gh CLI flattens it to workflowName.
// Batch results are remapped to the CLI shape so parseStatusCheckRollup stays
// the single rollup parser for both paths.
const BatchCheckRunContextSchema = z.object({
  __typename: z.literal("CheckRun"),
  databaseId: z.number().nullable().optional(),
  name: z.string(),
  status: z.string().nullable().optional(),
  conclusion: z.string().nullable().optional(),
  detailsUrl: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  completedAt: z.string().nullable().optional(),
  checkSuite: z
    .object({
      workflowRun: z
        .object({
          databaseId: z.number().nullable().optional(),
          workflow: z.object({ name: z.string().nullable().optional() }).nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

type BatchPollPrNode = z.infer<typeof BatchPollPrNodeSchema>;
type BatchPollRepository = z.infer<typeof BatchPollRepositorySchema>;

const BATCH_PR_STATUS_FRAGMENT = `
fragment PaseoPollPullRequest on PullRequest {
  number
  url
  title
  state
  isDraft
  baseRefName
  headRefName
  headRefOid
  updatedAt
  mergedAt
  mergeable
  reviewDecision
  headRepositoryOwner {
    login
  }
  mergeStateStatus
  autoMergeRequest {
    enabledAt
    mergeMethod
    enabledBy {
      login
    }
  }
  viewerCanEnableAutoMerge
  viewerCanDisableAutoMerge
  viewerCanMergeAsAdmin
  viewerCanUpdateBranch
  isMergeQueueEnabled
  isInMergeQueue
}`;

function batchAlias(index: number): string {
  return `t${index}`;
}

// GraphQL string literals share JSON's escaping rules.
function graphqlString(value: string): string {
  return JSON.stringify(value);
}

function isOriginRepository(entry: GitHubBatchPollEntry): boolean {
  return entry.owner === entry.originOwner && entry.name === entry.originName;
}

function buildBatchPullRequestStatusSelections(entries: GitHubBatchPollEntry[]): string[] {
  const aliases = entries.map((entry, index) =>
    entry.target.fixedPr
      ? `  ${batchAlias(index)}: repository(owner: ${graphqlString(entry.owner)}, name: ${graphqlString(entry.name)}) {
    pullRequest(number: ${entry.target.fixedPr.number}) { number state isDraft reviewDecision }
  }`
      : `  ${batchAlias(index)}: repository(owner: ${graphqlString(
          entry.owner,
        )}, name: ${graphqlString(entry.name)}) {
    owner {
      login
    }
    defaultBranchRef {
      name
    }
    isFork
    parent {
      owner {
        login
      }
      name
    }
    autoMergeAllowed
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    viewerDefaultMergeMethod
    pullRequests(headRefName: ${graphqlString(
      entry.target.headRef,
    )}, first: ${BATCH_PR_CANDIDATE_LIMIT}, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes {
        ...PaseoPollPullRequest
      }
    }
  }`,
  );
  const originAliases = entries.flatMap((entry, index) =>
    entry.target.fixedPr || isOriginRepository(entry)
      ? []
      : [
          `  origin${index}: repository(owner: ${graphqlString(
            entry.originOwner,
          )}, name: ${graphqlString(entry.originName)}) {
    defaultBranchRef {
      name
    }
  }`,
        ],
  );
  return [...aliases, ...originAliases];
}

interface GitHubPollQuery {
  name: string;
  cwd: string;
  targetCount: number;
  selections(): string[];
  fragments?: string;
}

interface GitHubPollResponse {
  aliases: Record<string, unknown>;
  stdout: string;
  rateLimit: z.infer<typeof GitHubGraphqlRateLimitSchema> | null;
  paused: boolean;
}

type GitHubPollReader = (query: GitHubPollQuery) => Promise<GitHubPollResponse>;

function renderGitHubPollQuery(name: string, selections: string[], fragments = ""): string {
  return `query ${name} {
  rateLimit { limit cost remaining resetAt }
${selections.join("\n")}
}
${fragments}`;
}

function buildBatchPullRequestChecksQuery(
  entries: Array<{ owner: string; name: string; number: number }>,
): string {
  const aliases = entries.map(
    (entry, index) => `  ${batchAlias(index)}: repository(owner: ${graphqlString(
      entry.owner,
    )}, name: ${graphqlString(entry.name)}) {
    pullRequest(number: ${entry.number}) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes { ${GITHUB_POLL_CHECK_CONTEXT_FIELDS} }
              }
            }
          }
        }
      }
    }
  }`,
  );
  return `query PaseoBatchPullRequestChecks {
  rateLimit {
    limit
    cost
    remaining
    resetAt
  }
${aliases.join("\n")}
}`;
}

function toBatchStatusCheckRollupNode(node: unknown): unknown {
  const parsed = BatchCheckRunContextSchema.safeParse(node);
  if (!parsed.success) {
    // StatusContext nodes already match the CLI rollup shape.
    return node;
  }
  const { checkSuite, ...rest } = parsed.data;
  return {
    ...rest,
    workflowName: checkSuite?.workflowRun?.workflow?.name ?? null,
    checkSuite: { workflowRun: { databaseId: checkSuite?.workflowRun?.databaseId ?? null } },
  };
}

function extractGraphqlBatchAliases(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const data = (body as Record<string, unknown>).data;
  if (!data || typeof data !== "object") {
    return null;
  }
  return data as Record<string, unknown>;
}

function parseGraphqlBatchAliases(stdout: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout || "{}");
  } catch {
    return {};
  }
  return extractGraphqlBatchAliases(parsed) ?? {};
}

// gh exits non-zero when any aliased sub-query errors but still prints the
// response body, so the healthy aliases in a batch are recoverable.
function extractGraphqlBatchAliasesFromError(error: unknown): Record<string, unknown> | null {
  if (!(error instanceof GitHubCommandError) || !error.stdout) {
    return null;
  }
  try {
    return extractGraphqlBatchAliases(JSON.parse(error.stdout));
  } catch {
    return null;
  }
}

function parseGraphqlErrorPaths(stdout: string): GraphqlErrorPath[] {
  try {
    const parsed = GraphqlErrorsSchema.safeParse(JSON.parse(stdout));
    return parsed.success ? (parsed.data.errors ?? []).map((error) => error.path) : [null];
  } catch {
    return [null];
  }
}

function parseGraphqlBatchRateLimit(
  stdout: string,
): z.infer<typeof GitHubGraphqlRateLimitSchema> | null {
  try {
    const aliases = extractGraphqlBatchAliases(JSON.parse(stdout));
    const parsed = GitHubGraphqlRateLimitSchema.safeParse(aliases?.rateLimit);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  cwd: string;
}

interface GitHubServiceDependencies {
  runner: GitHubCommandRunner;
  resolveGhPath: CachedCliPathResolver;
  now: () => number;
  /**
   * GitHub Enterprise host for a workspace, or null for github.com (where `gh`
   * already defaults correctly). Used to set GH_HOST so every `gh api`/`graphql`
   * call routes to the workspace's instance instead of github.com.
   */
  resolveRepoHost: (cwd: string) => Promise<string | null>;
  /**
   * owner/name slug for a workspace, resolved offline from the origin remote.
   * Batched PR status polls need the repository identity up front (GraphQL
   * repository(owner:, name:) aliases), unlike `gh pr view` which resolves it
   * per invocation.
   */
  resolveRepoSlug: (cwd: string) => Promise<string | null>;
  /**
   * owner/name of the origin remote on any host: an SSH alias or Enterprise
   * host included, which `resolveRepoSlug` leaves to `gh`.
   */
  resolveOriginRepository: (cwd: string) => Promise<string | null>;
}

export interface GitHubCommandRunnerOptions {
  cwd: string;
  envOverlay?: Record<string, string>;
  executablePath?: string;
}

export interface GitHubCommandResult {
  stdout: string;
  stderr: string;
}

export type GitHubCommandRunner = (
  args: string[],
  options: GitHubCommandRunnerOptions,
) => Promise<GitHubCommandResult>;

const DIRECT_PULL_REQUEST_MERGE_STATE_ALLOWLIST = new Set(["CLEAN", "HAS_HOOKS"]);

export interface GitHubRepositorySummary {
  id: string;
  name: string;
  nameWithOwner: string;
  description: string | null;
  visibility: "public" | "private" | "internal";
  updatedAt: string;
  cloneUrl: string;
}

export interface SearchGitHubRepositoriesOptions {
  cwd: string;
  query: string;
  limit?: number;
}

export interface FixedPullRequestStatus {
  number: number;
  /** Null means unavailable; only successful observations can wake a workspace. */
  state: "Open" | "Draft" | "Closed" | "Merged" | null;
  review: "approved" | "changes_requested" | "pending" | "none" | null;
}

export interface GitHubService extends ForgeService {
  changeRequests: ChangeRequestSource;
  readFixedPullRequestStatus(input: {
    cwd: string;
    url: string;
    signal?: AbortSignal;
  }): Promise<FixedPullRequestStatus>;
  searchRepositories(options: SearchGitHubRepositoriesOptions): Promise<GitHubRepositorySummary[]>;
}

export class GitHubCliMissingError extends ForgeCliMissingError {
  constructor() {
    super("GitHub CLI (gh) is not installed or not in PATH");
    this.name = "GitHubCliMissingError";
  }
}

export class GitHubAuthenticationError extends ForgeAuthenticationError {
  constructor(params: { stderr: string }) {
    super("GitHub CLI authentication failed", params);
    this.name = "GitHubAuthenticationError";
  }
}

export class GitHubCommandError extends ForgeCommandError {
  constructor(params: ForgeCommandFailureParams) {
    super({ brand: "GitHub", binary: "gh" }, params);
    this.name = "GitHubCommandError";
  }
}

class GitHubGraphqlPollPausedError extends Error {
  readonly remaining: number;
  readonly resetAt: string;

  constructor(params: { remaining: number; resetAt: string }) {
    super(`GitHub GraphQL polling paused until ${params.resetAt}`);
    this.name = "GitHubGraphqlPollPausedError";
    this.remaining = params.remaining;
    this.resetAt = params.resetAt;
  }
}

export class GitHubEnterpriseHostProbeError extends Error {
  readonly host: string;
  override readonly cause: Error;

  constructor(params: { host: string; cause: Error }) {
    super(`Unable to verify GitHub Enterprise host ${params.host}`);
    this.name = "GitHubEnterpriseHostProbeError";
    this.host = params.host;
    this.cause = params.cause;
  }
}

interface CreateGitHubServiceOptions {
  ttlMs?: number;
  runner?: GitHubCommandRunner;
  resolveGhPath?: () => Promise<string | null>;
  now?: () => number;
  resolveRepoHost?: (cwd: string) => Promise<string | null>;
  resolveRepoSlug?: (cwd: string) => Promise<string | null>;
  resolveOriginRepository?: (cwd: string) => Promise<string | null>;
}

type PullRequestCheckRunNode = z.infer<typeof PullRequestCheckRunNodeSchema>;
type PullRequestStatusContextNode = z.infer<typeof PullRequestStatusContextNodeSchema>;
type CurrentPullRequestStatusItem = z.infer<typeof CurrentPullRequestStatusSchema>;
type GitHubPullRequestFactsGraphql = z.infer<typeof GitHubPullRequestFactsGraphqlSchema>;
type GitHubPullRequestFactsRepository = NonNullable<
  GitHubPullRequestFactsGraphql["data"]["repository"]
>;
type GitHubPullRequestFactsPullRequest = NonNullable<
  GitHubPullRequestFactsRepository["pullRequest"]
>;

interface InFlightCacheEntry {
  cwd: string;
  promise: Promise<unknown>;
  force: boolean;
}

interface FixedPullRequest {
  owner: string;
  name: string;
  number: number;
}

interface GitHubPollTarget extends CurrentPullRequestLookup {
  fixedPr?: FixedPullRequest;
  fixedCallbacks: Set<(status: FixedPullRequestStatus) => void>;
  retainCount: number;
  /** Absolute due time on the shared poll grid; null while a poll is in flight. */
  nextDueAt: number | null;
  /**
   * When the in-flight poll cycle became due. The next cycle is anchored here
   * rather than at completion time so slow requests don't drift the poll grid.
   */
  pollCycleStartedAt: number | null;
  /** When this head sha was first retained, bounding the awaiting-checks window. */
  headFirstSeenAt: number;
  /**
   * The last checks rollup loaded for this target, with the head it described and when it
   * was loaded. A settled open PR reuses it so its state ticks skip the checks round.
   */
  lastChecksRollup: unknown[] | null;
  lastChecksHeadRefOid: string | null;
  lastChecksLoadedAt: number;
  latestStatus: CurrentPullRequestStatus | null;
  consecutiveErrors: number;
  callbacks: Set<(status: CurrentPullRequestStatus | null) => void>;
  errorCallbacks: Set<(error: unknown) => void>;
}

interface GitHubBatchPollEntry {
  target: GitHubPollTarget;
  host: string;
  originOwner: string;
  originName: string;
  owner: string;
  name: string;
  headRepositoryOwner?: string;
}

interface PendingBatchPullRequestChecks {
  entry: GitHubBatchPollEntry;
  node: BatchPollPrNode;
  repository: BatchPollRepository;
  /** Frozen-checks cache key for non-open PRs, or null when checks may still change. */
  cacheKey: string | null;
}

interface GitHubBatchDistribution {
  pendingChecks: PendingBatchPullRequestChecks[];
  legacyFallback: GitHubPollTarget[];
  redirected: GitHubBatchPollEntry[];
}

interface ResolvedPullRequestCandidate {
  status: CurrentPullRequestStatus;
  headSha?: string;
  headRepositoryOwner?: string;
  updatedAt?: string;
}

export function createGitHubService(options: CreateGitHubServiceOptions = {}): GitHubService {
  const ttlMs = options.ttlMs ?? DEFAULT_GITHUB_CACHE_TTL_MS;
  const deps: GitHubServiceDependencies = {
    runner: options.runner ?? runGhCommand,
    resolveGhPath: createCachedCliPathResolver(options.resolveGhPath ?? resolveGhPath),
    now: options.now ?? Date.now,
    resolveRepoHost: options.resolveRepoHost ?? resolveGitHubEnterpriseHost,
    resolveRepoSlug: options.resolveRepoSlug ?? resolveGitHubSlugFromOrigin,
    resolveOriginRepository: options.resolveOriginRepository ?? resolveOriginRepositoryPath,
  };
  // A resolved enterprise host is cached permanently; a null resolution (no
  // host, or the auth probe said no) expires so `gh auth login --hostname`
  // run after the first probe is picked up without a daemon restart. The
  // `resolved` marker survives a TTL refresh so poll batching can keep using
  // the last known host synchronously while the refresh is in flight.
  const repoHostByCwd = new LRUCache<
    string,
    {
      promise: Promise<string | null>;
      expiresAt: number | null;
      resolved?: { value: string | null };
    }
  >({ max: GITHUB_CWD_CACHE_MAX_ENTRIES });
  // owner/name from the origin remote, cached until invalidate() (which fires
  // on remote changes) so batched polls can group targets synchronously. Null
  // resolutions expire like the host cache's so transient git failures don't
  // permanently degrade a cwd to per-target polling.
  const repoSlugByCwd = new LRUCache<
    string,
    {
      promise: Promise<string | null>;
      expiresAt: number | null;
      resolved?: { value: string | null };
    }
  >({ max: GITHUB_CWD_CACHE_MAX_ENTRIES });
  const lastPollRemoteUrlByCwd = new LRUCache<string, string>({
    max: GITHUB_CWD_CACHE_MAX_ENTRIES,
  });
  const cache = new LRUCache<string, CacheEntry>({ max: GITHUB_CACHE_MAX_ENTRIES });
  const inFlight = new Map<string, InFlightCacheEntry>();
  const authByHost = new Map<string, { expiresAt: number }>();
  const inFlightAuthByHost = new Map<string, { promise: Promise<boolean>; force: boolean }>();
  const repoViewByKey = new LRUCache<
    string,
    { value: z.infer<typeof GitHubRepoViewSchema>; expiresAt: number }
  >({ max: GITHUB_REPO_VIEW_CACHE_MAX_ENTRIES });
  const inFlightRepoViewByKey = new Map<
    string,
    { promise: Promise<z.infer<typeof GitHubRepoViewSchema>>; force: boolean }
  >();
  const pollTargets = new Map<string, GitHubPollTarget>();
  const checkLogTailCache = new Map<string, { logTail: string; logTruncated: boolean }>();
  // Rollup nodes for merged/closed PRs keyed by repo#number@headOid: their
  // checks can no longer change, so each is fetched at most once per daemon run.
  const frozenPullRequestChecksCache = new Map<string, unknown[]>();
  const pollPausedUntilByHost = new Map<string, number>();
  const lastPollNowAtByHost = new Map<string, number>();
  /** Cost accumulating for the tick currently running on a host, reset when one starts. */
  const tickGraphqlCostByHost = new Map<string, number>();
  /**
   * What a tick on a host costs, and so what its cadence has to pay for. Tracks the running
   * tick as its rounds land rather than only completed ticks: the reschedule that consumes
   * this happens inside the tick, so a tick-end-only value would always be one tick stale.
   */
  const pacingGraphqlCostByHost = new Map<string, number>();
  /** Every measured cost inside the budget window, oldest first. */
  const graphqlCostWindowByHost = new Map<string, Array<{ atMs: number; cost: number }>>();
  const hostQueries = new Map<string, Promise<unknown>>();
  const activePollWaveHosts = new Set<string>();
  const authenticatedWatchHosts = new Set<string>();
  interface WatchedChecks {
    headSha: string;
    contexts: unknown[];
  }
  interface WatchedRequest {
    host: string;
    callbacks: Parameters<ChangeRequestSource["observe"]>[1];
    nextDueAt: number;
    checks?: {
      startedAt: number;
      result: Promise<WatchedChecks | undefined>;
    };
  }
  const watchedRequests = new Map<string, WatchedRequest>();
  const watchAuthProbeEnv = {
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_ENTERPRISE_TOKEN: "",
    GITHUB_ENTERPRISE_TOKEN: "",
  };
  const watchPollMs = 15_000;
  const rateLimitResetLoads = new Map<string, Promise<number | null>>();
  let githubPollTimer: NodeJS.Timeout | null = null;
  let api!: GitHubService;

  async function cached<T>(params: {
    cwd: string;
    method: string;
    args: unknown;
    readOptions?: ForgeReadOptions;
    load: () => Promise<T>;
  }): Promise<T> {
    if (params.readOptions?.force && !params.readOptions.reason) {
      throw new Error("ForgeService forced read requires a reason");
    }

    const key = buildCacheKey({
      cwd: params.cwd,
      method: params.method,
      args: params.args,
    });
    const cachedEntry = cache.get(key);
    const now = deps.now();
    if (!params.readOptions?.force && cachedEntry && cachedEntry.expiresAt > now) {
      return cachedEntry.value as T;
    }

    const existing = inFlight.get(key);
    if (existing && (!params.readOptions?.force || existing.force)) {
      return existing.promise as Promise<T>;
    }

    const request = params
      .load()
      .then((value) => {
        if (inFlight.get(key)?.promise === request) {
          cache.set(key, {
            value,
            cwd: params.cwd,
            expiresAt: deps.now() + ttlMs,
          });
        }
        return value;
      })
      .finally(() => {
        if (inFlight.get(key)?.promise === request) {
          inFlight.delete(key);
        }
      });
    inFlight.set(key, {
      cwd: params.cwd,
      promise: request,
      force: params.readOptions?.force === true,
    });
    return request;
  }

  function resolveRepoHostCached(cwd: string): Promise<string | null> {
    const cachedHost = repoHostByCwd.get(cwd);
    if (cachedHost && (cachedHost.expiresAt === null || deps.now() < cachedHost.expiresAt)) {
      return cachedHost.promise;
    }
    const pending = deps
      .resolveRepoHost(cwd)
      .then((host) => {
        const current = repoHostByCwd.get(cwd);
        if (current?.promise === pending) {
          current.resolved = { value: host };
          if (host === null) {
            current.expiresAt = deps.now() + REPO_HOST_NULL_TTL_MS;
          }
        }
        return host;
      })
      .catch((error: unknown) => {
        if (repoHostByCwd.get(cwd)?.promise === pending) {
          repoHostByCwd.delete(cwd);
        }
        throw error;
      });
    repoHostByCwd.set(cwd, {
      promise: pending,
      expiresAt: null,
      ...(cachedHost?.resolved ? { resolved: cachedHost.resolved } : {}),
    });
    return pending;
  }

  function peekRepoHost(cwd: string): { settled: boolean; value: string | null } {
    const entry = repoHostByCwd.get(cwd);
    if (!entry) {
      void resolveRepoHostCached(cwd).catch(() => {});
      return { settled: false, value: null };
    }
    return entry.resolved
      ? { settled: true, value: entry.resolved.value }
      : { settled: false, value: null };
  }

  function resolveRepoSlugCached(cwd: string): Promise<string | null> {
    const cachedSlug = repoSlugByCwd.get(cwd);
    if (cachedSlug && (cachedSlug.expiresAt === null || deps.now() < cachedSlug.expiresAt)) {
      return cachedSlug.promise;
    }
    // A null slug expires: resolveRepoSlug also returns null for transient git
    // failures (lock contention, timeout), and a permanent null would silently
    // pin this cwd to the legacy per-target poll path. The `resolved` marker
    // survives the refresh so batching keeps the last known slug meanwhile.
    const entry: {
      promise: Promise<string | null>;
      expiresAt: number | null;
      resolved?: { value: string | null };
    } = {
      promise: deps
        .resolveRepoSlug(cwd)
        .then((slug) => {
          if (repoSlugByCwd.get(cwd) === entry) {
            entry.resolved = { value: slug };
            if (slug === null) {
              entry.expiresAt = deps.now() + REPO_HOST_NULL_TTL_MS;
            }
          }
          return slug;
        })
        .catch(() => {
          if (repoSlugByCwd.get(cwd) === entry) {
            entry.resolved = { value: null };
            entry.expiresAt = deps.now() + REPO_HOST_NULL_TTL_MS;
          }
          return null;
        }),
      expiresAt: null,
      ...(cachedSlug?.resolved ? { resolved: cachedSlug.resolved } : {}),
    };
    repoSlugByCwd.set(cwd, entry);
    return entry.promise;
  }

  function peekRepoSlug(cwd: string): { settled: boolean; value: string | null } {
    const entry = repoSlugByCwd.get(cwd);
    if (!entry) {
      void resolveRepoSlugCached(cwd);
      return { settled: false, value: null };
    }
    return entry.resolved
      ? { settled: true, value: entry.resolved.value }
      : { settled: false, value: null };
  }

  async function run(
    args: string[],
    runOptions: GitHubCommandRunnerOptions,
    explicitHost?: string,
  ): Promise<string> {
    const initialGhPath = await deps.resolveGhPath();
    if (!initialGhPath) {
      throw new GitHubCliMissingError();
    }
    // Route every gh invocation to the workspace's host. `gh api`/`graphql`
    // otherwise default to github.com regardless of the resolved repository,
    // which silently queries the wrong server on GitHub Enterprise. GH_HOST is
    // safe even for auto-routing subcommands because it matches the repo's host.
    const host = explicitHost ?? (await resolveRepoHostCached(runOptions.cwd));
    const baseOptions: GitHubCommandRunnerOptions = host
      ? { ...runOptions, envOverlay: { ...runOptions.envOverlay, GH_HOST: host } }
      : runOptions;
    try {
      const result = await runWithResolvedCliPath({
        resolvePath: deps.resolveGhPath,
        createMissingError: () => new GitHubCliMissingError(),
        run: (ghPath) => deps.runner(args, { ...baseOptions, executablePath: ghPath }),
      });
      return result.stdout.trim();
    } catch (error) {
      const normalized = githubCliRunner.normalizeError(error, {
        args,
        cwd: runOptions.cwd,
      });
      if (normalized instanceof GitHubCliMissingError || isGitHubAuthenticationError(normalized)) {
        authByHost.delete(host ?? "github.com");
      }
      throw normalized;
    }
  }

  async function runGhJson<T>(
    args: string[],
    runOptions: GitHubCommandRunnerOptions,
    schema: z.ZodType<T>,
    emptyFallback: string,
    explicitHost?: string,
  ): Promise<T> {
    const stdout = await run(args, runOptions, explicitHost);
    return parseGitHubJsonOutput(stdout, schema, {
      args,
      cwd: runOptions.cwd,
      emptyFallback,
    });
  }

  function previewPullRequest(cwd: string, prUrl: string, readOptions: ForgeReadOptions) {
    return cached({
      cwd,
      method: "previewPullRequest",
      args: { url: prUrl },
      readOptions,
      load: async (): Promise<SearchResult> => {
        const item = await runGhJson(
          [
            "pr",
            "view",
            prUrl,
            "--json",
            "number,title,url,state,isDraft,reviewDecision,statusCheckRollup",
          ],
          { cwd },
          GitHubPullRequestSummarySchema,
          "{}",
          "github.com",
        );
        return {
          items: [
            {
              ...toPullRequestSummary(item),
              kind: "change_request",
              isDraft: item.isDraft,
              reviewDecision: item.reviewDecision || undefined,
            },
          ],
          featuresEnabled: true,
          authState: "authenticated",
        };
      },
    });
  }

  function getPollTargetKey(
    target: CurrentPullRequestLookup & { fixedPr?: FixedPullRequest },
  ): string {
    if (target.fixedPr) return `${target.cwd}:fixed-pr:${JSON.stringify(target.fixedPr)}`;
    return buildCacheKey({
      cwd: target.cwd,
      method: "getCurrentPullRequestStatus",
      args: {
        headRef: target.headRef,
        headSha: target.headSha,
        headRepositoryOwner: target.headRepositoryOwner,
        currentBranch: target.currentBranch,
      },
    });
  }

  function updatePollTargetAfterSuccess(
    update: CurrentPullRequestLookup & {
      status: CurrentPullRequestStatus | null;
      notify: boolean;
    },
  ): void {
    const target = pollTargets.get(getPollTargetKey(update));
    if (!target) {
      return;
    }

    target.latestStatus = update.status;
    target.consecutiveErrors = 0;
    if (update.notify) {
      for (const callback of target.callbacks) {
        callback(update.status);
      }
    }
    scheduleGitHubPoll(target);
  }

  function recordGraphqlCost(
    host: string,
    rateLimit: z.infer<typeof GitHubGraphqlRateLimitSchema> | null,
  ): void {
    const cost = rateLimit?.cost;
    if (cost === undefined || !Number.isFinite(cost) || cost <= 0) {
      return;
    }
    const tickCost = (tickGraphqlCostByHost.get(host) ?? 0) + cost;
    tickGraphqlCostByHost.set(host, tickCost);
    pacingGraphqlCostByHost.set(host, tickCost);
    const window = graphqlCostWindowByHost.get(host) ?? [];
    window.push({ atMs: deps.now(), cost });
    graphqlCostWindowByHost.set(host, window);
  }

  function readRollingGraphqlCost(host: string): number {
    const window = graphqlCostWindowByHost.get(host);
    if (!window) {
      return 0;
    }
    const cutoff = deps.now() - GITHUB_POLL_BUDGET_WINDOW_MS;
    while (window.length > 0 && (window[0]?.atMs ?? 0) < cutoff) {
      window.shift();
    }
    if (window.length === 0) {
      graphqlCostWindowByHost.delete(host);
      return 0;
    }
    return window.reduce((total, entry) => total + entry.cost, 0);
  }

  /**
   * How often a host may run the settled-open tier: fast enough to notice a merge, slow enough
   * that the tier's spend stays inside its share of the hourly budget. A host with more open
   * PRs pays more per tick and so gets a longer interval.
   */
  function computeOpenSettledInterval(host: string): number {
    if (readRollingGraphqlCost(host) >= GITHUB_POLL_BUDGET_POINTS_PER_HOUR) {
      return GITHUB_POLL_SLOW_INTERVAL_MS;
    }
    const tickCost = pacingGraphqlCostByHost.get(host) ?? estimateTickGraphqlCost(host);
    const scaledMs = (GITHUB_POLL_BUDGET_WINDOW_MS * tickCost) / GITHUB_POLL_BUDGET_POINTS_PER_HOUR;
    return Math.min(
      GITHUB_POLL_SLOW_INTERVAL_MS,
      Math.max(GITHUB_POLL_OPEN_SETTLED_MIN_INTERVAL_MS, scaledMs),
    );
  }

  /** Stand-in until a tick has measured its own cost: one point per batch of open PRs. */
  function estimateTickGraphqlCost(host: string): number {
    let openTargets = 0;
    for (const target of pollTargets.values()) {
      if (target.retainCount <= 0 || target.latestStatus?.state !== "open") {
        continue;
      }
      const targetHost = peekRepoHost(target.cwd);
      if ((targetHost.value ?? "github.com") === host) {
        openTargets += 1;
      }
    }
    return Math.max(1, Math.ceil(openTargets / GITHUB_POLL_BATCH_MAX));
  }

  function scheduleGitHubPoll(target: GitHubPollTarget): void {
    const host = peekRepoHost(target.cwd);
    scheduleGitHubPollAfter(
      target,
      computeGithubNextInterval({
        status: target.latestStatus,
        consecutiveErrors: target.consecutiveErrors,
        withinAwaitingChecksWindow:
          deps.now() - target.headFirstSeenAt < GITHUB_POLL_AWAITING_CHECKS_WINDOW_MS,
        openSettledIntervalMs: computeOpenSettledInterval(host.value ?? "github.com"),
      }),
    );
  }

  function scheduleImmediateGitHubPoll(target: GitHubPollTarget): void {
    scheduleGitHubPollAfter(target, 0);
  }

  function scheduleGitHubPollAfter(target: GitHubPollTarget, delayMs: number): void {
    if (target.retainCount <= 0) {
      return;
    }
    const now = deps.now();
    const baseline = target.pollCycleStartedAt ?? now;
    target.pollCycleStartedAt = null;
    const pauseUntil = getPollPauseUntil(target.cwd);
    if (delayMs <= 0) {
      target.nextDueAt = Math.max(now, pauseUntil);
      armGitHubPollTimer();
      return;
    }
    // Non-immediate polls snap to a shared time grid so targets converge on the
    // same tick and one batched GraphQL request covers all of them. The next
    // cycle anchors at the previous cycle's due time so slow requests don't
    // drift the grid — but when the cycle overran its slot entirely, re-anchor
    // at completion: scheduling in the past would poll back-to-back precisely
    // when GitHub is slow or erroring.
    const dueAt = alignGitHubPollTime(baseline + delayMs);
    const nextDueAt = dueAt >= now ? dueAt : alignGitHubPollTime(now + delayMs);
    target.nextDueAt = Math.max(nextDueAt, pauseUntil);
    armGitHubPollTimer();
  }

  function getPollPauseUntil(cwd: string): number {
    const host = peekRepoHost(cwd);
    if (!host.settled) {
      return 0;
    }
    const key = host.value ?? "github.com";
    const pauseUntil = pollPausedUntilByHost.get(key) ?? 0;
    if (pauseUntil <= deps.now()) {
      pollPausedUntilByHost.delete(key);
      return 0;
    }
    return pauseUntil;
  }

  function alignGitHubPollTime(dueAt: number): number {
    return Math.ceil(dueAt / GITHUB_POLL_ALIGNMENT_MS) * GITHUB_POLL_ALIGNMENT_MS;
  }

  async function readRepoViewCached(input: {
    cwd: string;
    repo?: string;
    force?: boolean;
  }): Promise<z.infer<typeof GitHubRepoViewSchema>> {
    const host = (await resolveRepoHostCached(input.cwd)) ?? "github.com";
    // Explicit `gh repo view <owner/name>` depends only on the host and target
    // repository, so worktrees on the same host share one lookup. Bare
    // `gh repo view` follows per-clone `gh repo set-default`, so keep it
    // scoped to `input.cwd`.
    const key = input.repo
      ? `${host}\nexplicit\n${input.repo.toLowerCase()}`
      : `${host}\ndefault\n${input.cwd}`;
    const now = deps.now();
    const cachedEntry = repoViewByKey.get(key);
    if (!input.force && cachedEntry && cachedEntry.expiresAt > now) {
      return cachedEntry.value;
    }
    const existing = inFlightRepoViewByKey.get(key);
    if (existing && (!input.force || existing.force)) {
      return existing.promise;
    }
    const request = readGitHubRepoView({ cwd: input.cwd, repo: input.repo, run })
      .then((value) => {
        if (inFlightRepoViewByKey.get(key)?.promise === request) {
          repoViewByKey.set(key, { value, expiresAt: deps.now() + ttlMs });
        }
        return value;
      })
      .finally(() => {
        if (inFlightRepoViewByKey.get(key)?.promise === request) {
          inFlightRepoViewByKey.delete(key);
        }
      });
    inFlightRepoViewByKey.set(key, { promise: request, force: input.force === true });
    return request;
  }

  async function getRepoViewCached(input: {
    cwd: string;
    repo?: string;
    force?: boolean;
  }): Promise<z.infer<typeof GitHubRepoViewSchema> | null> {
    try {
      return await readRepoViewCached(input);
    } catch (error) {
      if (
        error instanceof GitHubEnterpriseHostProbeError ||
        error instanceof GitHubCliMissingError ||
        isGitHubAuthenticationError(error)
      ) {
        throw error;
      }
      return null;
    }
  }

  function syncPollRemoteUrlIdentity(cwd: string, remoteUrl: string | undefined): void {
    if (!remoteUrl) {
      return;
    }
    const previousRemoteUrl = lastPollRemoteUrlByCwd.get(cwd);
    if (previousRemoteUrl && previousRemoteUrl !== remoteUrl) {
      repoHostByCwd.delete(cwd);
      repoSlugByCwd.delete(cwd);
    }
    lastPollRemoteUrlByCwd.set(cwd, remoteUrl);
    if (options.resolveRepoHost || options.resolveRepoSlug) {
      return;
    }
    const location = parseGitRemoteLocation(remoteUrl);
    if (!location || !isGitHubHost(location.host)) {
      return;
    }
    const resolvedHost = repoHostByCwd.get(cwd)?.resolved;
    if (!resolvedHost || resolvedHost.value !== null) {
      repoHostByCwd.set(cwd, {
        promise: Promise.resolve(null),
        expiresAt: null,
        resolved: { value: null },
      });
    }
    const slug = parseGitHubRemoteIdentity(location.path)?.repo ?? null;
    const resolvedSlug = repoSlugByCwd.get(cwd)?.resolved;
    if (slug && (!resolvedSlug || resolvedSlug.value?.toLowerCase() !== slug.toLowerCase())) {
      repoSlugByCwd.set(cwd, {
        promise: Promise.resolve(slug),
        expiresAt: null,
        resolved: { value: slug },
      });
    }
  }

  function isHostPollWaveActive(cwd: string): boolean {
    const host = peekRepoHost(cwd);
    return host.settled && activePollWaveHosts.has(host.value ?? "github.com");
  }

  function armGitHubPollTimer(): void {
    let earliest: number | null = null;
    for (const target of pollTargets.values()) {
      if (
        target.retainCount <= 0 ||
        target.nextDueAt === null ||
        isHostPollWaveActive(target.cwd)
      ) {
        continue;
      }
      if (earliest === null || target.nextDueAt < earliest) {
        earliest = target.nextDueAt;
      }
    }
    for (const watch of watchedRequests.values()) {
      if (activePollWaveHosts.has(watch.host)) continue;
      const dueAt = Math.max(watch.nextDueAt, pollPausedUntilByHost.get(watch.host) ?? 0);
      if (Number.isFinite(dueAt) && (earliest === null || dueAt < earliest)) earliest = dueAt;
    }
    if (githubPollTimer) {
      clearTimeout(githubPollTimer);
      githubPollTimer = null;
    }
    if (earliest === null) {
      return;
    }
    githubPollTimer = setTimeout(
      () => {
        githubPollTimer = null;
        void flushDueGitHubPolls();
      },
      Math.max(0, earliest - deps.now()),
    );
  }

  function dequeueDuePollTargets(now: number): {
    due: GitHubPollTarget[];
    exactGroups: Map<string, string[]>;
  } {
    const due: GitHubPollTarget[] = [];
    for (const target of pollTargets.values()) {
      if (target.retainCount <= 0 || target.nextDueAt === null || target.nextDueAt > now) {
        continue;
      }
      // Leave due targets in place while a wave for their host is running so
      // staggered arrivals coalesce into one batched wave on completion.
      if (isHostPollWaveActive(target.cwd)) {
        continue;
      }
      target.nextDueAt = null;
      target.pollCycleStartedAt = now;
      due.push(target);
    }
    const exactGroups = takeDueWatchedRequests(now);
    return { due, exactGroups };
  }
  function deferUnsettledPollTarget(target: GitHubPollTarget): void {
    target.pollCycleStartedAt = null;
    void Promise.all([
      resolveRepoHostCached(target.cwd).catch(() => null),
      resolveRepoSlugCached(target.cwd),
    ]).then(() => {
      if (target.retainCount > 0 && target.nextDueAt === null) {
        // A non-zero delay rejoins the shared polling grid.
        scheduleGitHubPollAfter(target, 1);
      }
      return undefined;
    });
  }

  async function flushDueGitHubPolls(): Promise<void> {
    const now = deps.now();
    const { due, exactGroups } = dequeueDuePollTargets(now);
    armGitHubPollTimer();

    const legacyTargets: GitHubPollTarget[] = [];
    const batchGroups = new Map<string, GitHubBatchPollEntry[]>();
    for (const target of due) {
      if (target.retainCount <= 0) {
        continue;
      }
      const host = peekRepoHost(target.cwd);
      const slug = peekRepoSlug(target.cwd);
      if (!host.settled || !slug.settled) {
        deferUnsettledPollTarget(target);
        continue;
      }
      const [owner, name, extra] = target.fixedPr
        ? [target.fixedPr.owner, target.fixedPr.name]
        : (slug.value?.split("/") ?? []);
      // A cwd with no origin slug polls through the legacy per-target path;
      // batch grouping needs a complete owner/name identity.
      if (!owner || !name || extra !== undefined) {
        legacyTargets.push(target);
        continue;
      }
      const key = host.value ?? "github.com";
      const group = batchGroups.get(key) ?? [];
      const entry = {
        target,
        host: key,
        originOwner: owner,
        originName: name,
        owner,
        name,
      };
      group.push(entry);
      batchGroups.set(key, group);
    }

    const hosts = new Set([...batchGroups.keys(), ...exactGroups.keys()]);
    for (const host of hosts) {
      activePollWaveHosts.add(host);
    }
    await Promise.all([
      ...legacyTargets.map((target) => runGitHubPoll(target)),
      ...[...hosts].map((host) =>
        runGitHubPollWave(
          host,
          batchGroups.get(host) ?? [],
          exactGroups.get(host) ?? [],
          now,
        ).finally(() => {
          activePollWaveHosts.delete(host);
          armGitHubPollTimer();
        }),
      ),
    ]);
  }

  function takeDueWatchedRequests(now: number) {
    const exactGroups = new Map<string, string[]>();
    for (const [url, watch] of watchedRequests) {
      if (Math.max(watch.nextDueAt, pollPausedUntilByHost.get(watch.host) ?? 0) > now) continue;
      watch.nextDueAt = Infinity;
      const group = exactGroups.get(watch.host) ?? [];
      group.push(url);
      exactGroups.set(watch.host, group);
    }
    return exactGroups;
  }

  async function runGitHubPollWave(
    host: string,
    entries: GitHubBatchPollEntry[],
    urls: string[],
    startedAt: number,
  ): Promise<void> {
    tickGraphqlCostByHost.delete(host);
    const read = createCoDueGitHubPollReader(host);
    if (urls.length && host !== "github.com" && !authenticatedWatchHosts.has(host)) {
      const authenticating = urls.map((url) => [url, watchedRequests.get(url)] as const);
      try {
        await run(
          githubHostAuthArgs(host),
          { cwd: process.cwd(), envOverlay: watchAuthProbeEnv },
          host,
        );
        authenticatedWatchHosts.add(host);
        urls = authenticating.flatMap(([url, watch]) =>
          watch && watchedRequests.get(url) === watch ? [url] : [],
        );
      } catch (error) {
        for (const [url, watch] of authenticating) {
          if (!watch || watchedRequests.get(url) !== watch) continue;
          watch.callbacks.error(error);
          watch.nextDueAt = alignGitHubPollTime(deps.now() + watchPollMs);
        }
        armGitHubPollTimer();
        urls = [];
      }
    }
    const workspaceSlots = Math.min(
      entries.length,
      GITHUB_POLL_BATCH_MAX - Math.min(urls.length, Math.floor(GITHUB_POLL_BATCH_MAX / 2)),
    );
    const exactSlots = GITHUB_POLL_BATCH_MAX - workspaceSlots;
    await Promise.all([
      runGitHubPollGroup(entries, startedAt, read, workspaceSlots),
      runWatchedChangeRequests(host, urls, startedAt, read, exactSlots),
    ]);
  }

  function createCoDueGitHubPollReader(host: string): GitHubPollReader {
    interface PendingQuery {
      query: GitHubPollQuery;
      resolve(response: GitHubPollResponse): void;
      reject(error: unknown): void;
    }
    let pending: PendingQuery[] = [];

    async function issue(batch: PendingQuery[]): Promise<void> {
      const cwd = batch.length === 1 ? batch[0]!.query.cwd : process.cwd();
      try {
        const response = await runPollGraphql(
          host,
          () => {
            const current = batch.flatMap(({ query }) => {
              const selections = query.selections();
              return selections.length ? [{ query, selections }] : [];
            });
            if (!current.length) throw new Error("GitHub poll targets were released.");
            const name =
              current.length === 1 ? current[0]!.query.name : "PaseoMixedPullRequestPoll";
            const selections = current.flatMap((item) => item.selections);
            const fragments = current.flatMap(({ query }) => query.fragments ?? []).join("\n");
            const graphql = renderGitHubPollQuery(name, selections, fragments);
            return run(["api", "graphql", "-f", `query=${graphql}`], { cwd }, host);
          },
          () => run(["api", "rate_limit"], { cwd }, host),
        );
        for (const task of batch) task.resolve(response);
      } catch (error) {
        for (const task of batch) task.reject(error);
      }
    }

    return (query) =>
      new Promise((resolve, reject) => {
        if (!pending.length) {
          queueMicrotask(() => {
            const due = pending;
            pending = [];
            const targetCount = due.reduce((count, task) => count + task.query.targetCount, 0);
            if (targetCount <= GITHUB_POLL_BATCH_MAX) issue(due);
            else for (const task of due) issue([task]);
          });
        }
        pending.push({ query, resolve, reject });
      });
  }

  async function runWatchedChangeRequests(
    host: string,
    urls: string[],
    startedAt: number,
    read: GitHubPollReader,
    firstBatchSize: number,
  ): Promise<void> {
    if (!urls.length) return;
    const checks = new Map<string, (result?: WatchedChecks) => void>();
    const watching = new Map(
      urls.flatMap((url) => {
        const watch = watchedRequests.get(url);
        if (!watch) return [];
        const result = new Promise<WatchedChecks | undefined>((resolve) =>
          checks.set(url, resolve),
        );
        watch.checks = { startedAt, result };
        return [[url, watch] as const];
      }),
    );
    const isObserved = (url: string) =>
      watching.has(url) && watchedRequests.get(url) === watching.get(url);
    const cwd = process.cwd();
    try {
      const results = await readGitHubChangeRequests(urls, {
        async read(selections) {
          const response = await read({
            name: "PaseoWatchedChangeRequests",
            cwd,
            targetCount: selections.length,
            selections: () =>
              selections.filter(({ url }) => isObserved(url)).map(({ graphql }) => graphql),
          });
          if (!response.rateLimit)
            throw new Error("GitHub returned no rate limit for the polling request.");
          const data = { ...response.aliases };
          const errors = z
            .array(z.object({ path: z.array(z.union([z.string(), z.number()])).optional() }))
            .optional()
            .parse(JSON.parse(response.stdout).errors);
          for (const error of errors ?? []) {
            const alias = error.path?.[0];
            if (typeof alias !== "string")
              throw new Error("GitHub could not complete the polling request.");
            delete data[alias];
          }
          return data;
        },
        batchSize: GITHUB_POLL_BATCH_MAX,
        onChecks: (url, headSha, contexts) => checks.get(url)!({ headSha, contexts }),
        knownActivity: (url) => watching.get(url)?.callbacks.knownActivity?.(),
        firstBatchSize,
        isObserved,
      });
      for (const complete of checks.values()) complete();
      await Promise.all(
        [...watching].map(async ([url, watch]) => {
          if (!isObserved(url)) return;
          const result = results.get(url)!;
          if (result instanceof Error) watch.callbacks.error(result);
          else await watch.callbacks.snapshot(result);
        }),
      );
    } catch (error) {
      if (error instanceof GitHubAuthenticationError) authenticatedWatchHosts.delete(host);
      for (const [url, watch] of watching) {
        if (isObserved(url)) watch.callbacks.error(error);
      }
    } finally {
      for (const complete of checks.values()) complete();
      for (const watch of watching.values())
        watch.nextDueAt = alignGitHubPollTime(deps.now() + watchPollMs);
      armGitHubPollTimer();
    }
  }

  async function runGitHubPollGroup(
    entries: GitHubBatchPollEntry[],
    startedAt: number,
    read: GitHubPollReader,
    firstBatchSize: number,
  ): Promise<void> {
    let start = 0;
    let size = firstBatchSize;
    while (start < entries.length) {
      const chunk = entries.slice(start, start + size);
      start += size;
      size = GITHUB_POLL_BATCH_MAX;
      if ((pollPausedUntilByHost.get(chunk[0]?.host ?? "") ?? 0) > deps.now()) {
        return;
      }
      await runGitHubPollBatch(chunk, startedAt, read);
    }
  }

  function pauseGitHubPollsAtReserve(
    host: string,
    rateLimit: z.infer<typeof GitHubGraphqlRateLimitSchema>,
  ): boolean {
    if (rateLimit.remaining > rateLimit.limit * GITHUB_GRAPHQL_RESERVE_RATIO) {
      return false;
    }
    const resetAt = Date.parse(rateLimit.resetAt);
    if (!Number.isFinite(resetAt)) {
      return false;
    }
    pauseGitHubPollHostUntil(host, resetAt + GITHUB_GRAPHQL_RESET_GRACE_MS);
    return true;
  }

  function pauseGitHubPollHostUntil(host: string, pauseUntil: number): void {
    if (pauseUntil <= deps.now()) {
      return;
    }
    const currentPause = pollPausedUntilByHost.get(host) ?? 0;
    pollPausedUntilByHost.set(host, Math.max(currentPause, pauseUntil));
    for (const target of pollTargets.values()) {
      const targetHost = peekRepoHost(target.cwd);
      if (!targetHost.settled || (targetHost.value ?? "github.com") !== host) {
        continue;
      }
      target.pollCycleStartedAt = null;
      target.nextDueAt = Math.max(target.nextDueAt ?? 0, pauseUntil);
    }
    armGitHubPollTimer();
  }

  function loadGitHubGraphqlResetAt(
    host: string,
    read: () => Promise<string>,
  ): Promise<number | null> {
    const existing = rateLimitResetLoads.get(host);
    if (existing) return existing;
    const pending = read()
      .then(
        (stdout) =>
          GitHubRateLimitResponseSchema.parse(JSON.parse(stdout)).resources.graphql.reset * 1_000,
      )
      .catch(() => null)
      .finally(() => {
        if (rateLimitResetLoads.get(host) === pending) rateLimitResetLoads.delete(host);
      });
    rateLimitResetLoads.set(host, pending);
    return pending;
  }

  function queueHostPoll<T>(host: string, poll: () => Promise<T>): Promise<T> {
    const request = (hostQueries.get(host) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        const pauseUntil = pollPausedUntilByHost.get(host) ?? 0;
        if (pauseUntil > deps.now()) {
          throw new GitHubGraphqlPollPausedError({
            remaining: 0,
            resetAt: new Date(pauseUntil).toISOString(),
          });
        }
        return poll();
      });
    hostQueries.set(host, request);
    void request
      .finally(() => {
        if (hostQueries.get(host) === request) hostQueries.delete(host);
      })
      .catch(() => undefined);
    return request;
  }

  function runPollGraphql(
    host: string,
    query: () => Promise<string>,
    readReset: () => Promise<string>,
  ) {
    return queueHostPoll(host, async () => {
      let stdout: string;
      let aliases: Record<string, unknown>;
      try {
        stdout = await query();
        aliases = parseGraphqlBatchAliases(stdout);
      } catch (error) {
        if (isGitHubRateLimitError(error)) {
          await pauseGitHubPollAfterLimitError(host, readReset);
          throw error;
        }
        const partial = extractGraphqlBatchAliasesFromError(error);
        if (!partial) throw error;
        stdout = error instanceof GitHubCommandError ? (error.stdout ?? "") : "";
        aliases = partial;
      }
      const rateLimit = parseGraphqlBatchRateLimit(stdout);
      recordGraphqlCost(host, rateLimit);
      const paused = rateLimit ? pauseGitHubPollsAtReserve(host, rateLimit) : false;
      return { stdout, aliases, rateLimit, paused };
    });
  }

  async function pauseGitHubPollAfterLimitError(host: string, readReset: () => Promise<string>) {
    const resetAt = await loadGitHubGraphqlResetAt(host, readReset);
    if (resetAt !== null) pauseGitHubPollHostUntil(host, resetAt + GITHUB_GRAPHQL_RESET_GRACE_MS);
  }

  function runWorkspacePollGraphql(entry: GitHubBatchPollEntry, args: string[]) {
    const cwd = entry.target.cwd;
    return runPollGraphql(
      entry.host,
      () => run(args, { cwd }, entry.host),
      () => run(["api", "rate_limit"], { cwd }, entry.host),
    );
  }

  async function runGitHubPollBatch(
    entries: GitHubBatchPollEntry[],
    startedAt: number,
    read: GitHubPollReader,
  ): Promise<void> {
    const firstEntry = entries[0];
    if (!firstEntry) {
      return;
    }
    const selections = buildBatchPullRequestStatusSelections(entries);
    const document = {
      name: "PaseoBatchPullRequestStatus",
      cwd: firstEntry.target.cwd,
      targetCount: entries.length,
      selections: () => selections,
      fragments: BATCH_PR_STATUS_FRAGMENT,
    };
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${renderGitHubPollQuery(document.name, selections, document.fragments)}`,
    ];
    const response = await read(document).catch((error) => {
      reportGitHubBatchError(entries, error);
      return undefined;
    });
    if (!response) return;
    if (response.paused && response.rateLimit) {
      reportGitHubBatchError(entries, new GitHubGraphqlPollPausedError(response.rateLimit));
      return;
    }

    const distribution = distributeGitHubPollBatch({
      entries,
      aliases: response.aliases,
      errorPaths: entries.some(({ target }) => target.fixedPr)
        ? parseGraphqlErrorPaths(response.stdout)
        : [],
      args,
      startedAt,
    });
    if (distribution.pendingChecks.length > 0) {
      await loadBatchPullRequestChecks(distribution.pendingChecks, startedAt);
    }
    await Promise.all(distribution.legacyFallback.map((target) => runGitHubPoll(target)));
    if (distribution.redirected.length > 0) {
      await runGitHubPollBatch(distribution.redirected, startedAt, read);
    }
  }

  function reportGitHubBatchError(entries: GitHubBatchPollEntry[], error: unknown): void {
    for (const entry of entries) {
      updatePollTargetAfterError(entry.target, error);
    }
  }

  function finalizeFixedPollTarget(input: {
    entry: GitHubBatchPollEntry;
    alias: string;
    repository: unknown;
    errorPaths: GraphqlErrorPath[];
  }): void {
    const parsed = FixedPollRepositorySchema.safeParse(input.repository);
    const node = parsed.success ? parsed.data.pullRequest : null;
    const hasFieldError = (field: string) =>
      input.errorPaths.some((path) => {
        if (!path?.length) return true;
        if (path[0] !== input.alias) return false;
        if (path.length === 1) return true;
        if (path[1] !== "pullRequest") return false;
        return path.length === 2 || path[2] === field;
      });
    if (!node || hasFieldError("number")) {
      updatePollTargetAfterError(
        input.entry.target,
        new Error("Watched GitHub PR is unavailable or incomplete"),
      );
      return;
    }
    const lifecycle = FixedPollStateSchema.safeParse(node);
    let state: FixedPullRequestStatus["state"] = null;
    if (lifecycle.success && !hasFieldError("state") && !hasFieldError("isDraft")) {
      state = lifecycle.data.isDraft ? "Draft" : "Open";
      if (lifecycle.data.state === "CLOSED") state = "Closed";
      if (lifecycle.data.state === "MERGED") state = "Merged";
    }
    const decision = FixedPollReviewSchema.safeParse(node.reviewDecision);
    let review: FixedPullRequestStatus["review"] = null;
    if (decision.success && !hasFieldError("reviewDecision")) {
      review = mapReviewDecision(decision.data) ?? "none";
    }
    for (const callback of input.entry.target.fixedCallbacks) {
      callback({ number: node.number, state, review });
    }
  }

  function distributeGitHubPollBatch(input: {
    entries: GitHubBatchPollEntry[];
    aliases: Record<string, unknown>;
    errorPaths: GraphqlErrorPath[];
    args: string[];
    startedAt: number;
  }): GitHubBatchDistribution {
    const distribution: GitHubBatchDistribution = {
      pendingChecks: [],
      legacyFallback: [],
      redirected: [],
    };
    for (const [index, entry] of input.entries.entries()) {
      const aliasValue = input.aliases[batchAlias(index)];
      // Fixed watches never redirect, follow branches, or fetch CI.
      if (entry.target.fixedPr) {
        finalizeFixedPollTarget({
          entry,
          alias: batchAlias(index),
          repository: aliasValue,
          errorPaths: input.errorPaths,
        });
        continue;
      }
      const repository = aliasValue ? BatchPollRepositorySchema.safeParse(aliasValue) : null;
      if (!repository?.success) {
        updatePollTargetAfterError(
          entry.target,
          new GitHubCommandError({
            args: input.args,
            cwd: entry.target.cwd,
            exitCode: null,
            stderr: `GitHub batch PR status response is missing repository ${entry.owner}/${entry.name}`,
          }),
        );
        continue;
      }
      const node = selectBatchPollNode(entry, repository.data);
      if (!node) {
        // A fork's own PR list is checked first and only a miss goes to the
        // parent: a long-lived personal fork opens PRs against itself, and gh's
        // own base-repo resolution never sees those. The redirect is decided per
        // entry per tick rather than remembered per repository, because sibling
        // branches of one fork can live in different repositories.
        const redirect = redirectForkPollEntry(entry, repository.data);
        if (redirect) {
          distribution.redirected.push(redirect);
          continue;
        }
        // Legacy fallback covers the two ways "no match" can be wrong: a fork
        // whose parent is not visible, and a full candidate page — ten newer
        // same-named fork PRs can crowd the checkout's own PR out of the
        // first:N window, so absence is only conclusive on a partial page.
        if (
          repository.data.isFork ||
          repository.data.pullRequests.nodes.length >= BATCH_PR_CANDIDATE_LIMIT
        ) {
          distribution.legacyFallback.push(entry.target);
        } else {
          finalizeBatchPollTarget({
            entry,
            node: null,
            repository: repository.data,
            rollup: null,
            startedAt: input.startedAt,
          });
        }
        continue;
      }
      if (
        isTerminalOnDefaultBranch(entry, node, repository.data, input.aliases[`origin${index}`])
      ) {
        finalizeBatchPollTarget({
          entry,
          node: null,
          repository: repository.data,
          rollup: null,
          startedAt: input.startedAt,
        });
        continue;
      }
      const frozenKey =
        node.state !== "OPEN" && node.headRefOid.length > 0
          ? `${entry.owner}/${entry.name}#${node.number}@${node.headRefOid}`
          : null;
      const cachedRollup = frozenKey ? frozenPullRequestChecksCache.get(frozenKey) : undefined;
      if (frozenKey && cachedRollup) {
        rememberFrozenPullRequestChecks(frozenKey, cachedRollup);
        finalizeBatchPollTarget({
          entry,
          node,
          repository: repository.data,
          rollup: cachedRollup,
          startedAt: input.startedAt,
        });
        continue;
      }
      const reusableRollup = selectReusableChecksRollup(entry.target, node);
      if (reusableRollup) {
        finalizeBatchPollTarget({
          entry,
          node,
          repository: repository.data,
          rollup: reusableRollup,
          startedAt: input.startedAt,
        });
        continue;
      }
      distribution.pendingChecks.push({
        entry,
        node,
        repository: repository.data,
        cacheKey: frozenKey,
      });
    }
    return distribution;
  }

  /**
   * The checks round is the expensive half of a poll and the half that rarely changes once a
   * PR has settled. Reuse the last rollup while the head is unchanged, so a settled open PR's
   * extra state ticks cost one point per batch instead of two.
   *
   * Nothing is reused while checks could still be moving: a pending rollup is what the fast
   * tier watches, and an open PR inside the awaiting-checks window has CI about to start —
   * both would otherwise be frozen behind an empty or stale rollup.
   */
  function selectReusableChecksRollup(
    target: GitHubPollTarget,
    node: BatchPollPrNode,
  ): unknown[] | null {
    if (node.state !== "OPEN" || !target.lastChecksRollup) {
      return null;
    }
    if (target.lastChecksHeadRefOid !== node.headRefOid) {
      return null;
    }
    const now = deps.now();
    if (now - target.lastChecksLoadedAt >= GITHUB_POLL_CHECKS_INTERVAL_MS) {
      return null;
    }
    // An open PR reporting no checks yet may still have CI about to start, and the empty
    // rollup would otherwise be reused right through the window that exists to catch it.
    if (
      target.lastChecksRollup.length === 0 &&
      now - target.headFirstSeenAt < GITHUB_POLL_AWAITING_CHECKS_WINDOW_MS
    ) {
      return null;
    }
    if (
      parseStatusCheckRollup(target.lastChecksRollup).some((check) => check.status === "pending")
    ) {
      return null;
    }
    return target.lastChecksRollup;
  }

  function redirectForkPollEntry(
    entry: GitHubBatchPollEntry,
    repository: BatchPollRepository,
  ): GitHubBatchPollEntry | null {
    const parent = repository.parent;
    if (!repository.isFork || !parent || !isOriginRepository(entry)) return null;
    return {
      ...entry,
      owner: parent.owner.login,
      name: parent.name,
      headRepositoryOwner: repository.owner?.login ?? entry.owner,
    };
  }

  function isTerminalOnDefaultBranch(
    entry: GitHubBatchPollEntry,
    node: BatchPollPrNode,
    repository: BatchPollRepository,
    originAlias: unknown,
  ): boolean {
    if (node.state === "OPEN") {
      return false;
    }
    const origin = isOriginRepository(entry)
      ? repository
      : GitHubDefaultBranchSchema.safeParse(originAlias).data;
    return isOnDefaultBranch(entry.target, origin?.defaultBranchRef?.name);
  }

  function selectBatchPollNode(
    entry: GitHubBatchPollEntry,
    repository: BatchPollRepository,
  ): BatchPollPrNode | null {
    // Prefer the canonical owner from the response: the origin slug can carry
    // stale casing or a pre-transfer owner that repository() redirects from.
    const selfOwner = (repository.owner?.login ?? entry.owner).toLowerCase();
    const headRepositoryOwner = entry.target.headRepositoryOwner ?? entry.headRepositoryOwner;
    const nodeByCandidate = new Map<ResolvedPullRequestCandidate, BatchPollPrNode>();
    const candidates: ResolvedPullRequestCandidate[] = [];
    for (const node of repository.pullRequests.nodes) {
      const candidate = toCurrentPullRequestCandidate(
        toBatchCurrentPullRequestItem(node, undefined),
        entry.target.headRef,
      );
      if (!candidate) {
        continue;
      }
      // pullRequests(headRefName:) also matches forks whose branch shares the
      // name. Without a fork-owner hint the workspace branch lives in this
      // repository, so only self-owned heads are real candidates (mirrors
      // `gh pr view` resolving the current branch's own PR).
      if (!headRepositoryOwner && candidate.headRepositoryOwner?.toLowerCase() !== selfOwner) {
        continue;
      }
      nodeByCandidate.set(candidate, node);
      candidates.push(candidate);
    }
    const match = pickPullRequestCandidate({
      candidates,
      headRef: entry.target.headRef,
      headSha: entry.target.headSha,
      headRepositoryOwner,
    });
    return match ? (nodeByCandidate.get(match) ?? null) : null;
  }

  async function loadBatchPullRequestChecks(
    pending: PendingBatchPullRequestChecks[],
    startedAt: number,
  ): Promise<void> {
    const resolved = await Promise.all(
      pending.map(async (item) => {
        if (item.entry.target.retainCount <= 0) return null;
        const { host, owner, name } = item.entry;
        const url = `https://${host}/${owner.toLowerCase()}/${name.toLowerCase()}/pull/${item.node.number}`;
        const watch = watchedRequests.get(url)?.checks;
        if (!watch || watch.startedAt < startedAt) return item;
        const checks = await watch.result;
        if (!checks || checks.headSha !== item.node.headRefOid) return item;
        finalizeBatchPullRequestChecks(item, checks.contexts, startedAt);
        return null;
      }),
    );
    pending = resolved.filter((item) => item !== null);
    const firstItem = pending[0];
    if (!firstItem) return;
    const query = buildBatchPullRequestChecksQuery(
      pending.map((item) => ({
        owner: item.entry.owner,
        name: item.entry.name,
        number: item.node.number,
      })),
    );
    const args = ["api", "graphql", "-f", `query=${query}`];
    const response = await runWorkspacePollGraphql(firstItem.entry, args).catch((error) => {
      for (const item of pending) updatePollTargetAfterError(item.entry.target, error);
      return undefined;
    });
    if (!response) return;
    const aliasData = response.aliases;

    for (const [index, item] of pending.entries()) {
      const aliasValue = aliasData[batchAlias(index)];
      const parsed = aliasValue ? BatchChecksRepositorySchema.safeParse(aliasValue) : null;
      if (!parsed?.success || !parsed.data.pullRequest) {
        updatePollTargetAfterError(
          item.entry.target,
          new GitHubCommandError({
            args,
            cwd: item.entry.target.cwd,
            exitCode: null,
            stderr: `GitHub batch PR checks response is missing ${item.entry.owner}/${item.entry.name}#${item.node.number}`,
          }),
        );
        continue;
      }
      const contexts =
        parsed.data.pullRequest.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
      finalizeBatchPullRequestChecks(item, contexts, startedAt);
    }
  }

  function finalizeBatchPullRequestChecks(
    item: PendingBatchPullRequestChecks,
    contexts: unknown[],
    startedAt: number,
  ): void {
    const rollup = contexts.map(toBatchStatusCheckRollupNode);
    item.entry.target.lastChecksRollup = rollup;
    item.entry.target.lastChecksHeadRefOid = item.node.headRefOid;
    item.entry.target.lastChecksLoadedAt = deps.now();
    // Freeze only fully terminal rollups so pending checks can still settle.
    const hasPendingChecks = parseStatusCheckRollup(rollup).some(
      (check) => check.status === "pending",
    );
    if (item.cacheKey && !hasPendingChecks) {
      rememberFrozenPullRequestChecks(item.cacheKey, rollup);
    }
    finalizeBatchPollTarget({
      entry: item.entry,
      node: item.node,
      repository: item.repository,
      rollup,
      startedAt,
    });
  }

  function rememberFrozenPullRequestChecks(key: string, rollup: unknown[]): void {
    frozenPullRequestChecksCache.delete(key);
    frozenPullRequestChecksCache.set(key, rollup);
    while (frozenPullRequestChecksCache.size > FROZEN_PR_CHECKS_CACHE_MAX_ENTRIES) {
      const oldestKey = frozenPullRequestChecksCache.keys().next().value;
      if (!oldestKey) {
        break;
      }
      frozenPullRequestChecksCache.delete(oldestKey);
    }
  }

  function finalizeBatchPollTarget(input: {
    entry: GitHubBatchPollEntry;
    node: BatchPollPrNode | null;
    repository: BatchPollRepository;
    rollup: unknown[] | null;
    /** When this poll cycle became due; cache writes newer than this win. */
    startedAt: number;
  }): void {
    const { entry, node, repository } = input;
    let status: CurrentPullRequestStatus | null = null;
    if (node) {
      const facts: GitHubPullRequestStatusFacts = {
        mergeStateStatus: node.mergeStateStatus ?? null,
        autoMergeRequest: toGitHubAutoMergeRequest(node.autoMergeRequest),
        viewerCanEnableAutoMerge: node.viewerCanEnableAutoMerge ?? false,
        viewerCanDisableAutoMerge: node.viewerCanDisableAutoMerge ?? false,
        viewerCanMergeAsAdmin: node.viewerCanMergeAsAdmin ?? false,
        viewerCanUpdateBranch: node.viewerCanUpdateBranch ?? false,
        repository: toGitHubRepositoryMergePolicy(repository),
        isMergeQueueEnabled: node.isMergeQueueEnabled ?? false,
        isInMergeQueue: node.isInMergeQueue ?? false,
      };
      const built = toCurrentPullRequestStatus(
        toBatchCurrentPullRequestItem(node, input.rollup ?? undefined),
        entry.target.headRef,
      );
      status = built ? { ...built, forgeSpecific: { forge: "github", ...facts } } : null;
    }
    const cacheKey = getPollTargetKey(entry.target);
    // Drop stale results from a poll target that was unsubscribed or replaced
    // (e.g., origin changed while the wave was in flight).
    if (entry.target.retainCount <= 0 || pollTargets.get(cacheKey) !== entry.target) {
      return;
    }
    // A direct or forced read can finish between this batch becoming due and
    // its checks query returning. Its cache write is newer than this cycle, so
    // converge on it instead of overwriting fresher data with the batch's.
    const existing = cache.get(cacheKey);
    if (existing && existing.expiresAt - ttlMs > input.startedAt) {
      updatePollTargetAfterSuccess({
        ...entry.target,
        status: existing.value as CurrentPullRequestStatus | null,
        notify: true,
      });
      return;
    }
    // Mirror the cached() write of getCurrentPullRequestStatus so direct reads
    // between polls reuse the batch result instead of spawning gh again.
    cache.set(cacheKey, { value: status, cwd: entry.target.cwd, expiresAt: deps.now() + ttlMs });
    updatePollTargetAfterSuccess({
      ...entry.target,
      status,
      notify: true,
    });
  }

  async function runGitHubPoll(target: GitHubPollTarget): Promise<void> {
    const cwd = target.cwd;
    const host = peekRepoHost(cwd).value ?? "github.com";
    try {
      await queueHostPoll(host, async () => {
        try {
          await api.getCurrentPullRequestStatus({
            cwd,
            headRef: target.headRef,
            headSha: target.headSha,
            headRepositoryOwner: target.headRepositoryOwner,
            currentBranch: target.currentBranch,
            reason: "self-heal-github",
          });
        } catch (error) {
          if (isGitHubRateLimitError(error)) {
            await pauseGitHubPollAfterLimitError(host, () =>
              run(["api", "rate_limit"], { cwd }, host),
            );
          }
          throw error;
        }
      });
    } catch (error) {
      updatePollTargetAfterError(target, error);
    }
  }

  function updatePollTargetAfterError(target: GitHubPollTarget, error: unknown): void {
    if (target.retainCount <= 0) {
      return;
    }
    target.consecutiveErrors += 1;
    for (const callback of target.errorCallbacks) {
      callback(error);
    }
    scheduleGitHubPoll(target);
  }

  function closeGitHubPollTarget(target: GitHubPollTarget): void {
    target.nextDueAt = null;
    target.pollCycleStartedAt = null;
    target.retainCount = 0;
    target.callbacks.clear();
    target.errorCallbacks.clear();
    target.fixedCallbacks.clear();
  }

  // FORK(workspace-snooze): both branch subscriptions and one-shot fixed reads share targets.
  function retainPollTarget(
    input: Parameters<NonNullable<ForgeService["retainCurrentPullRequestStatusPoll"]>>[0] & {
      fixedPr?: FixedPullRequest;
      onFixedStatus?: (status: FixedPullRequestStatus) => void;
    },
  ) {
    syncPollRemoteUrlIdentity(input.cwd, input.pollRemoteUrl);
    const key = getPollTargetKey(input);
    let target = pollTargets.get(key);
    if (!target) {
      target = {
        fixedPr: input.fixedPr,
        fixedCallbacks: new Set(),
        cwd: input.cwd,
        headRef: input.headRef,
        headSha: input.headSha,
        headRepositoryOwner: input.headRepositoryOwner,
        currentBranch: input.currentBranch,
        retainCount: 0,
        nextDueAt: null,
        pollCycleStartedAt: null,
        headFirstSeenAt: deps.now(),
        lastChecksRollup: null,
        lastChecksHeadRefOid: null,
        lastChecksLoadedAt: 0,
        latestStatus: null,
        consecutiveErrors: 0,
        callbacks: new Set(),
        errorCallbacks: new Set(),
      };
      pollTargets.set(key, target);
      // Warm the host and slug caches so the first poll flush can already
      // batch this target instead of taking the legacy per-target path.
      void resolveRepoHostCached(input.cwd).catch(() => {});
      void resolveRepoSlugCached(input.cwd);
    }

    if (input.onFixedStatus) target.fixedCallbacks.add(input.onFixedStatus);
    const isNewlyRetained = target.retainCount === 0;
    target.retainCount += 1;
    if (input.onStatus) {
      target.callbacks.add(input.onStatus);
    }
    if (input.onError) {
      target.errorCallbacks.add(input.onError);
    }
    if (isNewlyRetained) {
      scheduleImmediateGitHubPoll(target);
    } else if (!target.fixedPr) {
      scheduleGitHubPoll(target);
    }

    let unsubscribed = false;
    return {
      unsubscribe: () => {
        if (unsubscribed) {
          return;
        }
        unsubscribed = true;
        if (input.onFixedStatus) target.fixedCallbacks.delete(input.onFixedStatus);
        if (input.onStatus) {
          target.callbacks.delete(input.onStatus);
        }
        if (input.onError) {
          target.errorCallbacks.delete(input.onError);
        }
        target.retainCount -= 1;
        if (target.retainCount > 0) {
          return;
        }
        closeGitHubPollTarget(target);
        pollTargets.delete(key);
        armGitHubPollTimer();
      },
    };
  }

  api = {
    authProbeCanThrow: true,

    listPullRequests(input) {
      return cached({
        cwd: input.cwd,
        method: "listPullRequests",
        args: { query: input.query ?? "", limit: input.limit ?? 20 },
        readOptions: input,
        load: async () => {
          const items = await runGhJson(
            [
              "pr",
              "list",
              ...(/(?:^|\s)(?:is|state):(closed|merged|all)\b/i.test(input.query ?? "")
                ? ["--state", "all"]
                : []),
              "--search",
              input.query ?? "",
              "--json",
              "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt,statusCheckRollup,additions,deletions",
              "--limit",
              String(input.limit ?? 20),
            ],
            { cwd: input.cwd },
            z.array(GitHubPullRequestSummarySchema),
            "[]",
          );
          return items.map(toPullRequestSummary);
        },
      });
    },

    listIssues(input) {
      return cached({
        cwd: input.cwd,
        method: "listIssues",
        args: { query: input.query ?? "", limit: input.limit ?? 20 },
        readOptions: input,
        load: async () => {
          const items = await runGhJson(
            [
              "issue",
              "list",
              "--search",
              input.query ?? "",
              "--json",
              "number,title,url,state,body,labels,updatedAt",
              "--limit",
              String(input.limit ?? 20),
            ],
            { cwd: input.cwd },
            z.array(GitHubIssueSummarySchema),
            "[]",
          );
          return items.map(toIssueSummary);
        },
      });
    },

    getPullRequest(input) {
      return cached({
        cwd: input.cwd,
        method: "getPullRequest",
        args: { number: input.number },
        readOptions: input,
        load: async () => {
          const item = await runGhJson(
            [
              "pr",
              "view",
              String(input.number),
              "--json",
              "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
            ],
            { cwd: input.cwd },
            GitHubPullRequestSummarySchema,
            "{}",
          );
          return toPullRequestSummary(item);
        },
      });
    },

    async getPullRequestHeadRef(input) {
      const pullRequest = await this.getPullRequest(input);
      return pullRequest.headRefName;
    },

    defaultCheckoutRefs({ changeRequestNumber }) {
      return buildPullHeadCheckoutRefs(changeRequestNumber);
    },

    buildPrLocalBranchName({ headRef, checkoutTarget }) {
      return buildForkLocalBranchName({ headRef, ...checkoutTarget });
    },

    supportsCrossRepoCheckoutWithoutRefs: true,

    getPullRequestCheckoutTarget(input) {
      return cached({
        cwd: input.cwd,
        method: "getPullRequestCheckoutTarget",
        args: { number: input.number },
        readOptions: input,
        load: async () => {
          const repo = await getRepoViewCached({ cwd: input.cwd, force: input.force === true });
          const owner = repo?.owner?.login;
          const name = repo?.name;
          if (!owner || !name) {
            throw new Error("Unable to resolve GitHub repository for pull request checkout");
          }

          const parsed = await runGhJson(
            [
              "api",
              "graphql",
              "-f",
              `query=${PULL_REQUEST_CHECKOUT_TARGET_QUERY}`,
              "-F",
              `owner=${owner}`,
              "-F",
              `name=${name}`,
              "-F",
              `number=${input.number}`,
            ],
            { cwd: input.cwd },
            PullRequestCheckoutTargetSchema,
            "{}",
          );
          const remoteNames = await listRemotesForRepository(input.cwd, `${owner}/${name}`);
          return toPullRequestCheckoutTarget(parsed, remoteNames);
        },
      });
    },

    getCurrentPullRequestStatus(input) {
      return cached({
        cwd: input.cwd,
        method: "getCurrentPullRequestStatus",
        args: {
          headRef: input.headRef,
          headSha: input.headSha,
          headRepositoryOwner: input.headRepositoryOwner,
          currentBranch: input.currentBranch,
        },
        readOptions: input,
        load: async () => {
          const status = await loadCurrentPullRequestView({
            cwd: input.cwd,
            headRef: input.headRef,
            headSha: input.headSha,
            headRepositoryOwner: input.headRepositoryOwner,
            currentBranch: input.currentBranch,
            resolveOriginRepo: () => resolveRepoSlugCached(input.cwd),
            readRepoView: (repo) =>
              getRepoViewCached({ cwd: input.cwd, repo, force: input.force === true }),
            run,
          });
          return addCurrentPullRequestGithubFacts({ cwd: input.cwd, status, run });
        },
      }).then((status) => {
        updatePollTargetAfterSuccess({
          cwd: input.cwd,
          headRef: input.headRef,
          headSha: input.headSha,
          headRepositoryOwner: input.headRepositoryOwner,
          currentBranch: input.currentBranch,
          status,
          notify: input.reason === "self-heal-github",
        });
        return status;
      });
    },

    getPullRequestTimeline(input) {
      return cached({
        cwd: input.cwd,
        method: "getPullRequestTimeline",
        args: { prNumber: input.prNumber },
        readOptions: input,
        load: async () => {
          try {
            const parsed = await runGhJson(
              [
                "api",
                "graphql",
                "-f",
                `query=${PULL_REQUEST_TIMELINE_QUERY}`,
                "-F",
                `owner=${input.repoOwner}`,
                "-F",
                `name=${input.repoName}`,
                "-F",
                `number=${input.prNumber}`,
              ],
              { cwd: input.cwd },
              PullRequestTimelineGraphqlSchema,
              "{}",
            );
            return toPullRequestTimeline(parsed, {
              prNumber: input.prNumber,
              repoOwner: input.repoOwner,
              repoName: input.repoName,
            });
          } catch (error) {
            return {
              prNumber: input.prNumber,
              repoOwner: input.repoOwner,
              repoName: input.repoName,
              items: [],
              truncated: false,
              error: mapPullRequestTimelineError(error),
            };
          }
        },
      });
    },

    getCheckDetails(input) {
      const { repoOwner, repoName, checkRunId } = input;
      if (!repoOwner || !repoName) {
        throw new Error("GitHub getCheckDetails requires repoOwner and repoName");
      }
      if (checkRunId === undefined) {
        throw new Error("GitHub getCheckDetails requires checkRunId");
      }
      return cached({
        cwd: input.cwd,
        method: "getCheckDetails",
        args: {
          repoOwner,
          repoName,
          checkRunId,
          workflowRunId: input.workflowRunId,
        },
        readOptions: input,
        load: async () => {
          const repoPath = `repos/${repoOwner}/${repoName}`;
          const checkRun = toGitHubCheckRunDetails(
            await runGhJson(
              ["api", `${repoPath}/check-runs/${checkRunId}`],
              { cwd: input.cwd },
              GitHubCheckRunDetailsSchema,
              "{}",
            ),
          );
          const annotations = toGitHubCheckAnnotations(
            await runGhJson(
              [
                "api",
                `${repoPath}/check-runs/${checkRunId}/annotations?per_page=${CHECK_ANNOTATION_PAGE_MAX}`,
              ],
              {
                cwd: input.cwd,
              },
              GitHubCheckAnnotationsSchema,
              "[]",
            ),
          );
          const workflowRunId = input.workflowRunId ?? checkRun.workflowRunId ?? null;
          const failedJobs: CheckFailedJob[] = [];
          let truncated = annotations.length >= CHECK_ANNOTATION_PAGE_MAX;

          if (typeof workflowRunId === "number") {
            const jobs = toGitHubActionsJobs(
              await runGhJson(
                [
                  "api",
                  `${repoPath}/actions/runs/${workflowRunId}/jobs?per_page=${ACTIONS_JOB_PAGE_MAX}`,
                ],
                {
                  cwd: input.cwd,
                },
                GitHubActionsJobsSchema,
                "{}",
              ),
            );
            const failed = jobs.filter(isFailedActionsJob);
            truncated ||= jobs.length >= ACTIONS_JOB_PAGE_MAX;
            truncated ||= failed.length > FAILED_CHECK_JOB_LIMIT;
            for (const job of failed.slice(0, FAILED_CHECK_JOB_LIMIT)) {
              const log = await getCachedCheckLogTail({
                cwd: input.cwd,
                repoPath,
                job,
                run,
                cache: checkLogTailCache,
              });
              truncated ||= log?.logTruncated ?? false;
              failedJobs.push({
                jobId: job.jobId,
                name: job.name,
                status: job.status,
                conclusion: job.conclusion,
                url: job.url,
                ...log,
              });
            }
          }

          return {
            checkRunId: checkRun.checkRunId,
            workflowRunId,
            name: checkRun.name,
            status: checkRun.status,
            conclusion: checkRun.conclusion,
            url: checkRun.url,
            detailsUrl: checkRun.detailsUrl,
            output: checkRun.output,
            annotations,
            failedJobs,
            truncated,
          };
        },
      });
    },

    async searchRepositories(input) {
      const limit = input.limit ?? 20;
      const query = input.query.trim();
      if (query.length === 0) {
        const [stdout, cloneProtocol] = await Promise.all([
          run(
            [
              "repo",
              "list",
              "--json",
              "id,name,nameWithOwner,description,isPrivate,updatedAt,sshUrl,url",
              "--limit",
              String(limit),
            ],
            { cwd: input.cwd },
          ),
          resolveConfiguredCloneProtocol(input.cwd, run),
        ]);
        return parseRepositoryList(stdout, cloneProtocol);
      }

      const searchArgs = [
        "search",
        "repos",
        query,
        "--json",
        "id,name,fullName,description,isPrivate,updatedAt,url",
        "--limit",
        String(limit),
      ];
      const hasVisibilityFilter = /(?:^|\s)-?is:(?:public|private|internal)(?=\s|$)/i.test(query);
      // The general search can hit its limit before returning a single private match.
      const [stdout, privateStdout, cloneProtocol] = await Promise.all([
        run([...searchArgs, "--sort", "updated", "--order", "desc"], { cwd: input.cwd }),
        hasVisibilityFilter
          ? "[]"
          : run([...searchArgs, "--visibility=private"], { cwd: input.cwd }),
        resolveConfiguredCloneProtocol(input.cwd, run),
      ]);
      const repositories = parseRepositorySearch(stdout, cloneProtocol);
      const privateMatches = parseRepositorySearch(privateStdout, cloneProtocol);
      const ranked = new Map(
        [
          ...privateMatches,
          ...repositories.filter((repository) => repository.visibility === "private"),
          ...repositories,
        ].map((repository) => [repository.id, repository]),
      );
      return [...ranked.values()].slice(0, limit);
    },

    async searchIssuesAndPrs(input) {
      if (input.force && !input.reason) {
        throw new Error("ForgeService forced read requires a reason");
      }

      const { cwd, query: rawQuery, limit, kinds: requestedKinds, ...readOptions } = input;
      const kinds = normalizeForgeSearchKinds(requestedKinds);
      const shouldFetchIssues = kinds.includes("issue");
      const shouldFetchPullRequests = kinds.includes("change_request");
      const prUrl =
        shouldFetchPullRequests && !shouldFetchIssues
          ? canonicalGitHubPullRequestUrl(rawQuery)
          : null;
      if (prUrl) {
        return previewPullRequest(cwd, prUrl, readOptions);
      }
      const enterpriseHost = await resolveRepoHostCached(cwd).catch(() => null);
      const query = normalizeGitHubSearchQuery(rawQuery, enterpriseHost);
      const [issuesResult, prsResult] = await Promise.allSettled([
        shouldFetchIssues
          ? this.listIssues({
              cwd,
              query,
              limit,
              ...readOptions,
            })
          : Promise.resolve(null),
        shouldFetchPullRequests
          ? this.listPullRequests({
              cwd,
              query,
              limit,
              ...readOptions,
            })
          : Promise.resolve(null),
      ]);

      const items: SearchResult["items"] = [];
      const requestedResults = [
        shouldFetchIssues ? issuesResult : null,
        shouldFetchPullRequests ? prsResult : null,
      ].filter((result) => result !== null);
      if (
        requestedResults.length > 0 &&
        requestedResults.every(
          (result) =>
            result.status === "rejected" &&
            (result.reason instanceof GitHubCliMissingError ||
              result.reason instanceof GitHubAuthenticationError),
        )
      ) {
        const hasMissingCli = requestedResults.some(
          (result) =>
            result.status === "rejected" && result.reason instanceof GitHubCliMissingError,
        );
        return createUnavailableSearchResult(hasMissingCli ? "cli_missing" : "unauthenticated");
      }

      if (issuesResult.status === "fulfilled" && issuesResult.value) {
        for (const item of issuesResult.value) {
          items.push({
            kind: "issue",
            number: item.number,
            title: item.title,
            url: item.url,
            state: item.state,
            body: item.body,
            labels: item.labels,
            baseRefName: null,
            headRefName: null,
            updatedAt: item.updatedAt,
          });
        }
      }

      if (prsResult.status === "fulfilled" && prsResult.value) {
        for (const item of prsResult.value) {
          items.push({
            ...(item.checks !== undefined ? { checks: item.checks } : {}),
            diffStat: item.diffStat,
            kind: "change_request",
            number: item.number,
            title: item.title,
            url: item.url,
            state: item.state,
            body: item.body,
            labels: item.labels,
            baseRefName: item.baseRefName,
            headRefName: item.headRefName,
            updatedAt: item.updatedAt,
          });
        }
      }

      items.sort((left, right) => {
        const leftTime = parseOptionalTime(left.updatedAt ?? null);
        const rightTime = parseOptionalTime(right.updatedAt ?? null);
        return rightTime - leftTime;
      });

      return {
        items,
        featuresEnabled: true,
        authState: "authenticated",
        githubFeaturesEnabled: true,
      };
    },

    async createPullRequest(input) {
      const origin = await deps.resolveOriginRepository(input.cwd);
      let slug = origin;
      if (origin) {
        // Only a configured default overrides origin. gh repo view also
        // selects remotes by name, even when the user has set no default.
        try {
          const selected = await run(["repo", "set-default", "--view"], { cwd: input.cwd });
          slug = parseGitHubRemoteIdentity(selected)?.repo ?? origin;
        } catch (error) {
          if (!(error instanceof GitHubCommandError)) throw error;
        }
      } else {
        const repo = await getGitHubRepoView({ cwd: input.cwd, run });
        slug = repo?.owner?.login && repo.name ? `${repo.owner.login}/${repo.name}` : null;
      }
      if (!slug) {
        throw new Error("Unable to resolve GitHub repository for pull request creation");
      }
      const args = ["api", "-X", "POST", `repos/${slug}/pulls`, "-f", `title=${input.title}`];
      let head = input.head;
      if (origin && origin.toLowerCase() !== slug.toLowerCase() && !head.includes(":")) {
        // A remote URL can still use the old owner after a repository transfer.
        const repo = await getGitHubRepoView({ cwd: input.cwd, run, repo: origin });
        const currentOrigin =
          repo?.owner?.login && repo.name ? `${repo.owner.login}/${repo.name}` : origin;
        if (currentOrigin.toLowerCase() !== slug.toLowerCase()) {
          head = `${currentOrigin.split("/")[0]}:${head}`;
        }
      }
      args.push("-f", `head=${head}`);
      args.push("-f", `base=${input.base}`);
      if (input.body) {
        args.push("-f", `body=${input.body}`);
      }
      const parsed = await runGhJson(
        args,
        { cwd: input.cwd },
        z.object({
          html_url: z.string(),
          number: z.number(),
        }),
        "{}",
      );
      return { url: parsed.html_url, number: parsed.number };
    },

    async mergePullRequest(input) {
      assertDirectPullRequestMergeReady(input);
      await run(["pr", "merge", String(input.prNumber), `--${input.mergeMethod}`], {
        cwd: input.cwd,
        envOverlay: { GH_PROMPT_DISABLED: "1" },
      });
      return { success: true };
    },

    async enablePullRequestAutoMerge(input) {
      assertPullRequestAutoMergeEnableReady(input);
      await run(["pr", "merge", String(input.prNumber), "--auto", `--${input.mergeMethod}`], {
        cwd: input.cwd,
        envOverlay: { GH_PROMPT_DISABLED: "1" },
      });
      return { success: true };
    },

    async disablePullRequestAutoMerge(input) {
      assertPullRequestAutoMergeDisableReady(input);
      await run(["pr", "merge", String(input.prNumber), "--disable-auto"], {
        cwd: input.cwd,
        envOverlay: { GH_PROMPT_DISABLED: "1" },
      });
      return { success: true };
    },

    getReferenceRepository(input) {
      return cached({
        cwd: input.cwd,
        method: "getReferenceRepository",
        args: {},
        readOptions: input,
        load: async () => {
          const repo = await deps.resolveOriginRepository(input.cwd);
          if (!repo) {
            return null;
          }
          // A failed lookup must reject: "no parent" is cached as a final answer.
          const view = await readRepoViewCached({
            cwd: input.cwd,
            repo,
            force: input.force === true,
          });
          const parentOwner = view.parent?.owner?.login;
          const parentName = view.parent?.name;
          return parentOwner && parentName ? `${parentOwner}/${parentName}` : null;
        },
      });
    },

    async isAuthenticated(input) {
      if (input.force && !input.reason) {
        throw new Error("ForgeService forced read requires a reason");
      }
      const host = (await resolveRepoHostCached(input.cwd)) ?? "github.com";
      const cachedAuth = authByHost.get(host);
      if (!input.force && cachedAuth && cachedAuth.expiresAt > deps.now()) {
        return true;
      }
      const existing = inFlightAuthByHost.get(host);
      if (existing && (!input.force || existing.force)) {
        return existing.promise;
      }
      let request!: Promise<boolean>;
      request = (async () => {
        try {
          await run(githubHostAuthArgs(host), { cwd: input.cwd });
          if (inFlightAuthByHost.get(host)?.promise === request) {
            authByHost.set(host, { expiresAt: deps.now() + ttlMs });
          }
          return true;
        } catch (error) {
          authByHost.delete(host);
          if (isGitHubAuthenticationError(error)) {
            throw error;
          }
          if (error instanceof GitHubCommandError && isAuthFailureText(error.stderr)) {
            throw new GitHubAuthenticationError({ stderr: error.stderr });
          }
          throw error;
        } finally {
          if (inFlightAuthByHost.get(host)?.promise === request) {
            inFlightAuthByHost.delete(host);
          }
        }
      })();
      inFlightAuthByHost.set(host, { promise: request, force: input.force === true });
      return request;
    },

    retainCurrentPullRequestStatusPoll: retainPollTarget,
    async readFixedPullRequestStatus(input) {
      const url = new URL(input.url);
      const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
      const host = await resolveRepoHostCached(input.cwd);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        url.hostname !== (host ?? "github.com") ||
        !match
      ) {
        throw new Error("Watched PR must belong to the workspace's authenticated GitHub host");
      }
      const number = Number(match[3]);
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid PR number");
      const signal = AbortSignal.any([
        input.signal ?? new AbortController().signal,
        AbortSignal.timeout(60_000),
      ]);
      signal.throwIfAborted();
      return new Promise<FixedPullRequestStatus>((resolve, reject) => {
        const done = (error: unknown, status?: FixedPullRequestStatus) => {
          subscription.unsubscribe();
          signal.removeEventListener("abort", abort);
          if (error || !status) reject(error ?? new Error("Watched PR is unavailable"));
          else resolve(status);
        };
        const abort = () => done(new Error("GitHub check delayed or interrupted; will retry"));
        const subscription = retainPollTarget({
          cwd: input.cwd,
          headRef: "",
          fixedPr: { owner: match[1], name: match[2], number },
          onFixedStatus: (status) => done(null, status),
          onError: (error) => done(error),
        });
        signal.addEventListener("abort", abort, { once: true });
      });
    },

    pollRetainedPullRequestStatusesNow() {
      const now = deps.now();
      // Group first, then decide per host, so one debounced host doesn't consume the
      // allowance on behalf of the others and vice versa.
      const targetsByHost = new Map<string, GitHubPollTarget[]>();
      for (const target of pollTargets.values()) {
        if (target.retainCount <= 0 || target.nextDueAt === null) {
          continue;
        }
        // Merged and closed are terminal. Refocus polling exists to catch open → merged,
        // and a target with no status yet has never resolved one.
        if (target.latestStatus && target.latestStatus.state !== "open") {
          continue;
        }
        const host = peekRepoHost(target.cwd);
        const key = host.value ?? "github.com";
        const group = targetsByHost.get(key) ?? [];
        group.push(target);
        targetsByHost.set(key, group);
      }

      for (const [host, targets] of targetsByHost) {
        if ((pollPausedUntilByHost.get(host) ?? 0) > now) {
          continue;
        }
        if (now - (lastPollNowAtByHost.get(host) ?? 0) < GITHUB_POLL_NOW_MIN_INTERVAL_MS) {
          continue;
        }
        lastPollNowAtByHost.set(host, now);
        // Every target lands on the same due time, so the flush that follows batches them
        // into one round rather than one request each.
        for (const target of targets) {
          scheduleImmediateGitHubPoll(target);
        }
      }
    },

    invalidate(input) {
      // Local checkout mutations that can alter the current PR identity or PR status
      // must call this with the affected cwd before broadcasting fresh git state.
      const cacheKeysToDelete: string[] = [];
      for (const [key, entry] of cache.entries()) {
        if (entry.cwd === input.cwd) {
          cacheKeysToDelete.push(key);
        }
      }
      for (const key of cacheKeysToDelete) {
        cache.delete(key);
      }
      for (const [key, entry] of inFlight.entries()) {
        if (entry.cwd === input.cwd) {
          inFlight.delete(key);
        }
      }
      const cachedHostEntry = repoHostByCwd.get(input.cwd);
      const hostToInvalidate = cachedHostEntry?.resolved
        ? (cachedHostEntry.resolved.value ?? "github.com")
        : "github.com";
      authByHost.delete(hostToInvalidate);
      inFlightAuthByHost.delete(hostToInvalidate);
      if (cachedHostEntry?.resolved) {
        const defaultRepoKey = `${hostToInvalidate}\ndefault\n${input.cwd}`;
        repoViewByKey.delete(defaultRepoKey);
        inFlightRepoViewByKey.delete(defaultRepoKey);
      } else {
        const defaultSuffix = `\ndefault\n${input.cwd}`;
        const repoViewKeysToDelete: string[] = [];
        for (const key of repoViewByKey.keys()) {
          if (key.endsWith(defaultSuffix)) {
            repoViewKeysToDelete.push(key);
          }
        }
        for (const key of repoViewKeysToDelete) {
          repoViewByKey.delete(key);
        }
        for (const key of inFlightRepoViewByKey.keys()) {
          if (key.endsWith(defaultSuffix)) {
            inFlightRepoViewByKey.delete(key);
          }
        }
      }
      const cachedSlug = repoSlugByCwd.get(input.cwd)?.resolved?.value;
      if (cachedSlug) {
        const explicitRepoKey = `${hostToInvalidate}\nexplicit\n${cachedSlug.toLowerCase()}`;
        repoViewByKey.delete(explicitRepoKey);
        inFlightRepoViewByKey.delete(explicitRepoKey);
      }
      // Drop the cached host and slug so a changed remote re-resolves GH_HOST
      // and the batch-poll repository identity instead of reusing stale ones.
      repoHostByCwd.delete(input.cwd);
      repoSlugByCwd.delete(input.cwd);
      lastPollRemoteUrlByCwd.delete(input.cwd);
    },

    changeRequests: {
      resolve: resolveGitHubChangeRequest,
      describe: describeGitHubChangeRequest,
      observe(url, callbacks) {
        const host = githubChangeRequestHost(url);
        const watch = { host, callbacks, nextDueAt: deps.now() + 25 };
        const resetAt = pollPausedUntilByHost.get(host) ?? 0;
        if (resetAt > deps.now())
          queueMicrotask(() => {
            if (watchedRequests.get(url) === watch) {
              callbacks.error(
                new GitHubGraphqlPollPausedError({
                  remaining: 0,
                  resetAt: new Date(resetAt).toISOString(),
                }),
              );
            }
          });
        watchedRequests.set(url, watch);
        armGitHubPollTimer();
        return () => {
          if (watchedRequests.get(url) === watch) watchedRequests.delete(url);
          armGitHubPollTimer();
        };
      },
    },

    dispose() {
      if (githubPollTimer) {
        clearTimeout(githubPollTimer);
        githubPollTimer = null;
      }
      for (const target of pollTargets.values()) {
        closeGitHubPollTarget(target);
      }
      pollTargets.clear();
      watchedRequests.clear();
      pollPausedUntilByHost.clear();
      lastPollNowAtByHost.clear();
      tickGraphqlCostByHost.clear();
      pacingGraphqlCostByHost.clear();
      graphqlCostWindowByHost.clear();
      rateLimitResetLoads.clear();
      cache.clear();
      repoViewByKey.clear();
      repoHostByCwd.clear();
      repoSlugByCwd.clear();
      lastPollRemoteUrlByCwd.clear();
      authByHost.clear();
      checkLogTailCache.clear();
      frozenPullRequestChecksCache.clear();
    },
  };

  return api;
}

function getGithubStatusFacts(
  status: PullRequestCommandStatus | null | undefined,
): GitHubPullRequestStatusFacts | null {
  const forgeSpecific = status?.forgeSpecific;
  return isGitHubPullRequestStatusFacts(forgeSpecific) ? forgeSpecific : null;
}

function assertDirectPullRequestMergeReady(input: MergePullRequestOptions): void {
  const github = getGithubStatusFacts(input.status);
  if (!github) {
    throw new Error("GitHub merge facts are unavailable for this pull request");
  }

  if (!DIRECT_PULL_REQUEST_MERGE_STATE_ALLOWLIST.has(github.mergeStateStatus ?? "")) {
    throw new Error("GitHub does not report this pull request as ready for direct merge");
  }
  if (github.isMergeQueueEnabled || github.isInMergeQueue) {
    throw new Error("Direct merge is not available because this repository uses a merge queue");
  }
  if (github.autoMergeRequest !== null) {
    throw new Error("Direct merge is not available because auto-merge is already enabled");
  }
  if (!isPullRequestMergeMethodAllowed(github.repository, input.mergeMethod)) {
    throw new Error(`Direct merge is not available because ${input.mergeMethod} is disabled`);
  }
}

export function assertPullRequestAutoMergeEnableReady(
  input: Pick<EnablePullRequestAutoMergeOptions, "mergeMethod" | "status">,
): void {
  const github = getGithubStatusFacts(input.status);
  if (!github) {
    throw new Error("GitHub auto-merge facts are unavailable for this pull request");
  }

  if (github.mergeStateStatus !== "BLOCKED") {
    throw new Error("GitHub does not report this pull request as blocked for auto-merge");
  }
  if (!github.viewerCanEnableAutoMerge) {
    throw new Error("GitHub does not allow this viewer to enable auto-merge");
  }
  if (!github.repository.autoMergeAllowed) {
    throw new Error("Auto-merge is disabled for this repository");
  }
  if (!isPullRequestMergeMethodAllowed(github.repository, input.mergeMethod)) {
    throw new Error(`Auto-merge is not available because ${input.mergeMethod} is disabled`);
  }
  if (github.autoMergeRequest !== null) {
    throw new Error("Auto-merge is already enabled for this pull request");
  }
  if (github.isMergeQueueEnabled || github.isInMergeQueue) {
    throw new Error("Auto-merge is not available because this repository uses a merge queue");
  }
  if (input.status?.mergeable === "CONFLICTING") {
    throw new Error("Auto-merge is not available because this pull request has conflicts");
  }
}

export function assertPullRequestAutoMergeDisableReady(
  input: Pick<DisablePullRequestAutoMergeOptions, "status">,
): void {
  const github = getGithubStatusFacts(input.status);
  if (!github) {
    throw new Error("GitHub auto-merge facts are unavailable for this pull request");
  }

  if (github.autoMergeRequest === null) {
    throw new Error("Auto-merge is not enabled for this pull request");
  }
  if (!github.viewerCanDisableAutoMerge) {
    throw new Error("GitHub does not allow this viewer to disable auto-merge");
  }
  if (github.isMergeQueueEnabled || github.isInMergeQueue) {
    throw new Error("Auto-merge is not available because this repository uses a merge queue");
  }
}

export function isPullRequestMergeMethodAllowed(
  repository: GitHubPullRequestStatusFacts["repository"],
  method: PullRequestMergeMethod,
): boolean {
  if (method === "squash") {
    return repository.squashMergeAllowed;
  }
  if (method === "merge") {
    return repository.mergeCommitAllowed;
  }
  return repository.rebaseMergeAllowed;
}

export function computeGithubNextInterval(input: {
  status: CurrentPullRequestStatus | null;
  consecutiveErrors: number;
  withinAwaitingChecksWindow?: boolean;
  /**
   * Cadence for an open PR whose checks have settled. Passed in rather than computed here so
   * this stays pure — the caller owns the measured GraphQL budget it derives from.
   */
  openSettledIntervalMs?: number;
}): number {
  const { consecutiveErrors } = input;
  const baseInterval = selectGithubBaseInterval(input);
  if (consecutiveErrors <= 1) {
    return baseInterval;
  }

  return Math.min(baseInterval * 2 ** (consecutiveErrors - 1), GITHUB_POLL_ERROR_BACKOFF_CAP_MS);
}

function selectGithubBaseInterval({
  status,
  withinAwaitingChecksWindow = false,
  openSettledIntervalMs,
}: {
  status: CurrentPullRequestStatus | null;
  withinAwaitingChecksWindow?: boolean;
  openSettledIntervalMs?: number;
}): number {
  if (
    isGitHubStatusPending(status) ||
    (withinAwaitingChecksWindow && isGitHubStatusAwaitingChecks(status))
  ) {
    return GITHUB_POLL_FAST_INTERVAL_MS;
  }
  // Merged and closed are terminal and a target with no PR has nothing to watch; only an open
  // PR earns the middle tier.
  if (status?.state === "open" && openSettledIntervalMs !== undefined) {
    return Math.min(GITHUB_POLL_SLOW_INTERVAL_MS, openSettledIntervalMs);
  }
  return GITHUB_POLL_SLOW_INTERVAL_MS;
}

function isGitHubStatusPending(status: CurrentPullRequestStatus | null): boolean {
  if (!status) {
    return false;
  }
  if (status.checksStatus === "pending") {
    return true;
  }
  return status.checks.some((check) => check.status === "pending");
}

/** An open PR reporting no checks yet — CI may still be about to start. */
function isGitHubStatusAwaitingChecks(status: CurrentPullRequestStatus | null): boolean {
  return status?.state === "open" && status.checksStatus === "none";
}

async function resolveGhPath(): Promise<string | null> {
  return findExecutable("gh");
}

/**
 * Detect whether a self-hosted host is GitHub Enterprise Server by asking the
 * local gh CLI whether it is already authenticated to that exact hostname.
 * Cloud github.com short-circuits via the registry's host match before this runs.
 */
export async function probeGitHubHost(host: string): Promise<boolean> {
  try {
    return await probeGitHubHostAuthentication(host);
  } catch {
    return false;
  }
}

// gh api uses the active login, just like the repository commands it gates.
function githubHostAuthArgs(host: string): string[] {
  return ["api", "--hostname", host, "--silent", "user"];
}

async function probeGitHubHostAuthentication(host: string): Promise<boolean> {
  const ghPath = await findExecutable("gh");
  if (!ghPath) {
    throw new GitHubCliMissingError();
  }

  const args = githubHostAuthArgs(host);
  try {
    await execCommand(ghPath, args, {
      envOverlay: { ...GITHUB_ENV, GH_PROMPT_DISABLED: "1" },
      timeout: CLI_AUTH_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return true;
  } catch (error) {
    const normalized = githubCliRunner.normalizeError(error, {
      args,
      cwd: process.cwd(),
      timeoutMs: CLI_AUTH_PROBE_TIMEOUT_MS,
    });
    if (isGitHubAuthenticationError(normalized)) {
      return false;
    }
    throw new GitHubEnterpriseHostProbeError({ host, cause: normalized });
  }
}

const githubCliRunner = createForgeCliRunner({
  binary: "gh",
  envOverlay: GITHUB_ENV,
  timeoutMs: GITHUB_COMMAND_TIMEOUT_MS,
  isAuthFailureText,
  errorClasses: {
    isAlreadyClassified: (candidate) =>
      candidate instanceof GitHubAuthenticationError || candidate instanceof GitHubCliMissingError,
    isCommandError: (candidate): candidate is GitHubCommandError =>
      candidate instanceof GitHubCommandError,
    createAuthError: (stderr) => new GitHubAuthenticationError({ stderr }),
    createMissingError: () => new GitHubCliMissingError(),
    createCommandError: (params) => new GitHubCommandError(params),
  },
});

async function runGhCommand(
  args: string[],
  options: GitHubCommandRunnerOptions,
): Promise<GitHubCommandResult> {
  return githubCliRunner.run(args, options);
}

// Anchored to github.com so a pasted URL from an unrelated tracker (a GitLab
// or Gitea link that happens to share the /owner/repo/(pull|issues)/N shape)
// passes through as literal search text instead of being misread as a number.
// The workspace's resolved GitHub Enterprise host (if any) is accepted too.
const GITHUB_COM_ISSUE_OR_PR_URL_PATTERN =
  /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:pull|issues)\/(\d+)(?:[/?#].*)?$/i;

function buildEnterpriseIssueOrPrUrlPattern(host: string): RegExp {
  const escapedHost = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^https?://${escapedHost}/[^/\\s]+/[^/\\s]+/(?:pull|issues)/(\\d+)(?:[/?#].*)?$`,
    "i",
  );
}

function normalizeGitHubSearchQuery(query: string, enterpriseHost: string | null): string {
  const trimmed = query.trim();
  const cloudMatch = trimmed.match(GITHUB_COM_ISSUE_OR_PR_URL_PATTERN);
  if (cloudMatch) {
    return cloudMatch[1];
  }
  if (enterpriseHost) {
    const enterpriseMatch = trimmed.match(buildEnterpriseIssueOrPrUrlPattern(enterpriseHost));
    if (enterpriseMatch) {
      return enterpriseMatch[1];
    }
  }
  return query;
}

function buildCacheKey(params: { cwd: string; method: string; args: unknown }): string {
  return `${params.cwd}:${params.method}:${stableStringify(params.args)}`;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  const sorted: Record<string, unknown> = {};
  for (const [key, entryValue] of entries) {
    sorted[key] = sortJsonValue(entryValue);
  }
  return sorted;
}

function parseGitHubJsonOutput<T>(
  stdout: string,
  schema: z.ZodType<T>,
  context: { args: string[]; cwd: string; emptyFallback: string },
): T {
  return parseCliJsonOutput({
    commandName: "gh",
    args: context.args,
    cwd: context.cwd,
    stdout: stdout || context.emptyFallback,
    schema,
    createCommandError: (params) => new GitHubCommandError(params),
  });
}

function isGitHubAuthenticationError(error: unknown): error is GitHubAuthenticationError {
  return error instanceof GitHubAuthenticationError;
}

function isAuthFailureText(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("gh auth login") ||
    normalized.includes("not logged into any github hosts") ||
    normalized.includes("authentication failed") ||
    normalized.includes("authentication required") ||
    normalized.includes("bad credentials") ||
    normalized.includes("http 401")
  );
}

function isNoPullRequestFoundError(error: unknown): boolean {
  if (!(error instanceof GitHubCommandError)) {
    return false;
  }
  const text = error.stderr.toLowerCase();
  return text.includes("no pull requests found");
}

function isStatusCheckRollupPermissionError(error: unknown): boolean {
  if (!(error instanceof GitHubCommandError)) {
    return false;
  }
  return error.stderr.toLowerCase().includes("statuscheckrollup");
}

function isGitHubRateLimitError(error: unknown): boolean {
  return (
    error instanceof GitHubCommandError &&
    /(?:rate limit|rate_limit).*(?:exceed|exhaust)|(?:exceed|exhaust).*rate limit/i.test(
      error.stderr,
    )
  );
}

async function loadCurrentPullRequestView(
  options: CurrentPullRequestLookup & {
    resolveOriginRepo(): Promise<string | null>;
    readRepoView?(repo?: string): Promise<z.infer<typeof GitHubRepoViewSchema> | null>;
    run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
  },
): Promise<CurrentPullRequestStatus | null> {
  const fetchRepoView =
    options.readRepoView ?? ((repo?: string) => getGitHubRepoView({ ...options, repo }));
  let repoRead: ReturnType<typeof getGitHubRepoView> | undefined;
  const readRepo = () => (repoRead ??= fetchRepoView());
  const status = await resolveCurrentPullRequestView({ ...options, readRepo });
  if (!status || status.state === "open") {
    return status;
  }

  const originRepo = await options.resolveOriginRepo();
  const repo = await repoRead;
  const repoName = repo?.owner?.login && repo.name ? `${repo.owner.login}/${repo.name}` : null;
  const origin =
    originRepo && originRepo.toLowerCase() !== repoName?.toLowerCase()
      ? await fetchRepoView(originRepo)
      : await readRepo();
  return isOnDefaultBranch(options, origin?.defaultBranchRef?.name) ? null : status;
}

async function resolveOwnForkPullRequestView(
  options: Parameters<typeof resolveCurrentPullRequestView>[0],
  forkOwner: string,
  forkName: string | undefined,
): Promise<ResolvedPullRequestCandidate | null> {
  if (forkName) {
    const forkCandidates = await listCurrentPullRequestCandidates({
      cwd: options.cwd,
      headRef: options.headRef,
      run: options.run,
      repo: `${forkOwner}/${forkName}`,
    });
    const forkMatch = pickPullRequestCandidate({
      candidates: forkCandidates,
      headRef: options.headRef,
      headSha: options.headSha,
      headRepositoryOwner: forkOwner,
    });
    if (forkMatch) {
      return forkMatch;
    }
  }
  return null;
}

function githubRepoSlug(
  repo: { owner?: { login?: string } | null; name?: string } | null | undefined,
) {
  const owner = repo?.owner?.login;
  return owner && repo?.name ? `${owner}/${repo.name}` : null;
}

async function resolveCurrentPullRequestView(
  options: CurrentPullRequestLookup & {
    readRepo(): Promise<z.infer<typeof GitHubRepoViewSchema> | null>;
    run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
  },
): Promise<CurrentPullRequestStatus | null> {
  const viewCandidate = await tryCurrentPullRequestView(options);
  const viewMatch = pickPullRequestCandidate({
    candidates: viewCandidate ? [viewCandidate] : [],
    headRef: options.headRef,
    headSha: options.headSha,
    headRepositoryOwner: options.headRepositoryOwner,
  });
  if (viewMatch?.status.state === "open") {
    return viewMatch.status;
  }

  let headRepositoryOwner = options.headRepositoryOwner;

  if (!headRepositoryOwner) {
    const repo = await options.readRepo();
    const forkOwner = repo?.owner?.login;
    const parent = githubRepoSlug(repo?.parent);
    if (!forkOwner) {
      return viewMatch?.status ?? null;
    }
    if (parent) {
      return resolveLocalOrParentPullRequest(options, {
        forkOwner,
        forkName: repo?.name,
        viewMatch,
        repo: parent,
      });
    }
    headRepositoryOwner = forkOwner;
  }

  const candidates = await listCurrentPullRequestCandidates({
    cwd: options.cwd,
    headRef: options.headRef,
    run: options.run,
  });
  const match = pickPullRequestCandidate({
    candidates: viewMatch ? [...candidates, viewMatch] : candidates,
    headRef: options.headRef,
    headSha: options.headSha,
    headRepositoryOwner,
  });
  return match?.status ?? null;
}

async function resolveLocalOrParentPullRequest(
  lookup: Parameters<typeof resolveCurrentPullRequestView>[0],
  input: {
    forkOwner: string;
    forkName?: string;
    viewMatch: ResolvedPullRequestCandidate | null;
    repo: string;
  },
): Promise<CurrentPullRequestStatus | null> {
  const { forkOwner, forkName, viewMatch, repo } = input;
  // gh's default repo selection can omit pull requests a personal fork opens against itself.
  const own = await resolveOwnForkPullRequestView(lookup, forkOwner, forkName);
  if (own?.status.state === "open") return own.status;
  return resolveForkPullRequestView({
    ...lookup,
    forkOwner,
    viewMatch: pickPullRequestCandidate({
      candidates: [own, viewMatch].filter(
        (candidate): candidate is ResolvedPullRequestCandidate => candidate !== null,
      ),
      headRef: lookup.headRef,
      headSha: lookup.headSha,
      headRepositoryOwner: forkOwner,
    }),
    repo,
  });
}

// A fork checkout's pull request lives in the parent repository, where only
// its head repository tells it apart from every other fork's pull request on
// the same branch name. `gh pr list --head` cannot ask that question: it
// forwards the whole value as a head branch name, so "owner:branch" matches
// nothing (cli/cli#10945), and the bare branch name loses a common name like
// `main` among the other forks crowding the candidate page. The REST pulls
// endpoint is the only lookup that takes a head repository, so it names the
// pull requests and the ordinary view path reads each one's status.
async function resolveForkPullRequestView(options: {
  cwd: string;
  headRef: string;
  headSha?: string;
  forkOwner: string;
  viewMatch: ResolvedPullRequestCandidate | null;
  repo: string;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
}): Promise<CurrentPullRequestStatus | null> {
  const numbers = await listForkPullRequestNumbers(options);
  const candidates = await Promise.all(
    numbers.map((number) =>
      tryCurrentPullRequestView({
        cwd: options.cwd,
        headRef: options.headRef,
        run: options.run,
        args: ["pr", "view", String(number), "--repo", options.repo],
      }),
    ),
  );
  const match = pickPullRequestCandidate({
    candidates: [
      ...candidates.filter(
        (candidate): candidate is ResolvedPullRequestCandidate =>
          candidate !== null && candidate.headRepositoryOwner === options.forkOwner,
      ),
      ...(options.viewMatch ? [options.viewMatch] : []),
    ],
    headRef: options.headRef,
    headSha: options.headSha,
  });
  return match?.status ?? null;
}

// The endpoint answers with the fork branch's pull requests, newest first, so
// a branch reused for several attempts can carry the checkout's head commit on
// an older one. Those are read first, and the rest of the window is filled
// newest-first, so the full read stays bounded without dropping the attempt the
// checkout is actually sitting on.
async function listForkPullRequestNumbers(options: {
  cwd: string;
  headRef: string;
  headSha?: string;
  forkOwner: string;
  repo: string;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
}): Promise<number[]> {
  const query = new URLSearchParams({
    state: "all",
    per_page: String(FORK_PR_PAGE_SIZE),
    head: `${options.forkOwner}:${options.headRef}`,
  });
  const args = ["api", `repos/${options.repo}/pulls?${query.toString()}`];
  const stdout = await options.run(args, { cwd: options.cwd });
  const refs = parseGitHubJsonOutput(stdout, ForkPullRequestRefsSchema, {
    args,
    cwd: options.cwd,
    emptyFallback: "[]",
  });
  function carriesHeadSha(ref: (typeof refs)[number]): boolean {
    return options.headSha !== undefined && ref.head?.sha === options.headSha;
  }
  return [...refs.filter(carriesHeadSha), ...refs.filter((ref) => !carriesHeadSha(ref))]
    .slice(0, FORK_PR_VIEW_LIMIT)
    .map((ref) => ref.number);
}

async function addCurrentPullRequestGithubFacts(options: {
  cwd: string;
  status: CurrentPullRequestStatus | null;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
}): Promise<CurrentPullRequestStatus | null> {
  const { status } = options;
  if (!status?.repoOwner || !status.repoName || typeof status.number !== "number") {
    return status;
  }

  const facts = await loadPullRequestGithubFacts({
    cwd: options.cwd,
    owner: status.repoOwner,
    name: status.repoName,
    number: status.number,
    run: options.run,
  });
  if (!facts) {
    return status;
  }
  return {
    ...status,
    forgeSpecific: { forge: "github", ...facts },
  };
}

async function loadPullRequestGithubFacts(options: {
  cwd: string;
  owner: string;
  name: string;
  number: number;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
}): Promise<GitHubPullRequestStatusFacts | null> {
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${PULL_REQUEST_STATUS_FACTS_QUERY}`,
    "-F",
    `owner=${options.owner}`,
    "-F",
    `name=${options.name}`,
    "-F",
    `number=${options.number}`,
  ];
  try {
    const stdout = await options.run(args, { cwd: options.cwd });
    return parsePullRequestGithubFacts(stdout, { args, cwd: options.cwd });
  } catch (error) {
    if (error instanceof GitHubCommandError) {
      return null;
    }
    throw error;
  }
}

async function tryCurrentPullRequestView(options: {
  cwd: string;
  headRef: string;
  args?: string[];
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
}): Promise<ResolvedPullRequestCandidate | null> {
  const args = options.args ?? ["pr", "view"];
  try {
    const stdout = await runCurrentPullRequestStatusCommand({
      cwd: options.cwd,
      run: options.run,
      args,
    });
    return parseCurrentPullRequestCandidate(stdout, options.headRef, {
      args: [...args, "--json", CURRENT_PR_STATUS_FIELDS],
      cwd: options.cwd,
    });
  } catch (error) {
    if (isNoPullRequestFoundError(error)) {
      return null;
    }
    throw error;
  }
}

async function listCurrentPullRequestCandidates(options: {
  cwd: string;
  headRef: string;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
  repo?: string;
}): Promise<ResolvedPullRequestCandidate[]> {
  const args = ["pr", "list"];
  if (options.repo) {
    args.push("--repo", options.repo);
  }
  args.push("--state", "all", "--head", options.headRef, "--limit", "10");
  try {
    const stdout = await runCurrentPullRequestStatusCommand({
      cwd: options.cwd,
      run: options.run,
      args,
    });
    return parseCurrentPullRequestCandidateList(stdout, options.headRef, {
      args: [...args, "--json", CURRENT_PR_STATUS_FIELDS],
      cwd: options.cwd,
    });
  } catch (error) {
    if (isNoPullRequestFoundError(error)) {
      return [];
    }
    throw error;
  }
}

async function runCurrentPullRequestStatusCommand(options: {
  cwd: string;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
  args: string[];
}): Promise<string> {
  try {
    return await options.run([...options.args, "--json", CURRENT_PR_STATUS_FIELDS], {
      cwd: options.cwd,
    });
  } catch (error) {
    if (!isStatusCheckRollupPermissionError(error)) {
      throw error;
    }
    return options.run([...options.args, "--json", CURRENT_PR_STATUS_BASE_FIELDS], {
      cwd: options.cwd,
    });
  }
}

async function resolveGitHubSlugFromOrigin(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await runGitCommand(["config", "--get", "remote.origin.url"], {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      timeout: GIT_ORIGIN_URL_READ_TIMEOUT_MS,
    }));
  } catch {
    return null;
  }
  return parseGitHubRemoteUrl(stdout.trim())?.repo ?? null;
}

async function resolveOriginRepositoryPath(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await runGitCommand(["config", "--get", "remote.origin.url"], {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      timeout: GIT_ORIGIN_URL_READ_TIMEOUT_MS,
    }));
  } catch {
    return null;
  }
  const location = parseGitRemoteLocation(stdout.trim());
  return location ? (parseGitHubRemoteIdentity(location.path)?.repo ?? null) : null;
}

async function listRemotesForRepository(cwd: string, repo: string): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await runGitCommand(["config", "--get-regexp", "^remote\\..+\\.url$"], {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      timeout: GIT_ORIGIN_URL_READ_TIMEOUT_MS,
      acceptExitCodes: [0, 1],
    }));
  } catch {
    return [];
  }
  const wanted = repo.toLowerCase();
  const remoteNames: string[] = [];
  for (const line of stdout.split("\n")) {
    const [key, url] = line.trim().split(/\s+/u);
    if (!key || !url) continue;
    const location = parseGitRemoteLocation(url);
    const remoteRepo = location ? parseGitHubRemoteIdentity(location.path)?.repo : undefined;
    if (remoteRepo?.toLowerCase() === wanted) {
      remoteNames.push(key.slice("remote.".length, -".url".length));
    }
  }
  return remoteNames;
}

interface GitHubRepoViewOptions {
  cwd: string;
  /** owner/name to ask about; `gh` picks the default repository for the directory when absent. */
  repo?: string;
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
}

async function readGitHubRepoView(
  options: GitHubRepoViewOptions,
): Promise<z.infer<typeof GitHubRepoViewSchema>> {
  const args = [
    "repo",
    "view",
    ...(options.repo ? [options.repo] : []),
    "--json",
    "owner,name,parent,defaultBranchRef",
  ];
  const stdout = await options.run(args, {
    cwd: options.cwd,
  });
  return parseGitHubJsonOutput(stdout, GitHubRepoViewSchema, {
    args,
    cwd: options.cwd,
    emptyFallback: "{}",
  });
}

async function getGitHubRepoView(
  options: GitHubRepoViewOptions,
): Promise<z.infer<typeof GitHubRepoViewSchema> | null> {
  try {
    return await readGitHubRepoView(options);
  } catch (error) {
    // A missing CLI or an auth failure must surface as its typed class so the
    // caller reports the real problem; only a genuine "not a resolvable repo"
    // (gh command failure / malformed output) degrades to null.
    if (
      error instanceof GitHubEnterpriseHostProbeError ||
      error instanceof GitHubCliMissingError ||
      isGitHubAuthenticationError(error)
    ) {
      throw error;
    }
    return null;
  }
}

function parseCurrentPullRequestCandidate(
  stdout: string,
  fallbackHeadRefName: string,
  context: { args: string[]; cwd: string },
): ResolvedPullRequestCandidate | null {
  const item = parseGitHubJsonOutput(stdout, CurrentPullRequestStatusSchema, {
    ...context,
    emptyFallback: "{}",
  });
  return toCurrentPullRequestCandidate(item, fallbackHeadRefName);
}

function parseCurrentPullRequestCandidateList(
  stdout: string,
  fallbackHeadRefName: string,
  context: { args: string[]; cwd: string },
): ResolvedPullRequestCandidate[] {
  const items = parseGitHubJsonOutput(stdout, z.array(CurrentPullRequestStatusSchema), {
    ...context,
    emptyFallback: "[]",
  });
  return items
    .map((item) => toCurrentPullRequestCandidate(item, fallbackHeadRefName))
    .filter((candidate): candidate is ResolvedPullRequestCandidate => candidate !== null);
}

function parsePullRequestGithubFacts(
  stdout: string,
  context: { args: string[]; cwd: string },
): GitHubPullRequestStatusFacts | null {
  const parsed = parseGitHubJsonOutput(stdout, GitHubPullRequestFactsGraphqlSchema, {
    ...context,
    emptyFallback: "{}",
  });
  const repository = parsed.data.repository;
  const pullRequest = repository?.pullRequest;
  if (!repository || !pullRequest) {
    return null;
  }

  return {
    mergeStateStatus: pullRequest.mergeStateStatus ?? null,
    autoMergeRequest: toGitHubAutoMergeRequest(pullRequest.autoMergeRequest),
    viewerCanEnableAutoMerge: pullRequest.viewerCanEnableAutoMerge ?? false,
    viewerCanDisableAutoMerge: pullRequest.viewerCanDisableAutoMerge ?? false,
    viewerCanMergeAsAdmin: pullRequest.viewerCanMergeAsAdmin ?? false,
    viewerCanUpdateBranch: pullRequest.viewerCanUpdateBranch ?? false,
    repository: toGitHubRepositoryMergePolicy(repository),
    isMergeQueueEnabled: pullRequest.isMergeQueueEnabled ?? false,
    isInMergeQueue: pullRequest.isInMergeQueue ?? false,
  };
}

function toGitHubAutoMergeRequest(
  request: GitHubPullRequestFactsPullRequest["autoMergeRequest"],
): GitHubPullRequestStatusFacts["autoMergeRequest"] {
  if (!request) {
    return null;
  }
  return {
    enabledAt: request.enabledAt ?? null,
    mergeMethod: request.mergeMethod ?? null,
    enabledBy: request.enabledBy?.login ?? null,
  };
}

function toGitHubRepositoryMergePolicy(
  repository: GitHubPullRequestFactsRepository,
): GitHubPullRequestStatusFacts["repository"] {
  return {
    autoMergeAllowed: repository.autoMergeAllowed ?? false,
    mergeCommitAllowed: repository.mergeCommitAllowed ?? false,
    squashMergeAllowed: repository.squashMergeAllowed ?? false,
    rebaseMergeAllowed: repository.rebaseMergeAllowed ?? false,
    viewerDefaultMergeMethod: repository.viewerDefaultMergeMethod ?? null,
  };
}

// Reshape a batched GraphQL PR node into the gh CLI JSON shape so candidate
// picking and status construction stay shared with the per-target path.
function toBatchCurrentPullRequestItem(
  node: BatchPollPrNode,
  statusCheckRollup: unknown[] | undefined,
): CurrentPullRequestStatusItem {
  return {
    number: node.number,
    url: node.url,
    title: node.title,
    state: node.state,
    isDraft: node.isDraft ?? false,
    baseRefName: node.baseRefName,
    headRefName: node.headRefName,
    ...(node.headRefOid ? { headRefOid: node.headRefOid } : {}),
    updatedAt: node.updatedAt,
    mergedAt: node.mergedAt ?? null,
    ...(statusCheckRollup ? { statusCheckRollup } : {}),
    reviewDecision: node.reviewDecision,
    mergeable: node.mergeable,
    headRepositoryOwner: node.headRepositoryOwner,
  };
}

function toCurrentPullRequestCandidate(
  item: CurrentPullRequestStatusItem,
  fallbackHeadRefName: string,
): ResolvedPullRequestCandidate | null {
  const status = toCurrentPullRequestStatus(item, fallbackHeadRefName);
  if (!status) {
    return null;
  }
  const headRepositoryOwner = item.headRepositoryOwner?.login;
  const headSha = item.headRefOid;
  return {
    status,
    updatedAt: item.updatedAt,
    ...(headSha ? { headSha } : {}),
    ...(headRepositoryOwner ? { headRepositoryOwner } : {}),
  };
}

function isCandidateForHeadRef(candidate: ResolvedPullRequestCandidate, headRef: string): boolean {
  return candidate.status.headRefName === headRef && hasResolvedRepoIdentity(candidate.status);
}

function hasResolvedRepoIdentity(status: CurrentPullRequestStatus): boolean {
  return Boolean(status.repoOwner && status.repoName);
}

function pickPullRequestCandidate(options: {
  candidates: ResolvedPullRequestCandidate[];
  headRef: string;
  headSha?: string;
  headRepositoryOwner?: string;
}): ResolvedPullRequestCandidate | null {
  const matching = options.candidates.filter((candidate) => {
    if (!isCandidateForHeadRef(candidate, options.headRef)) {
      return false;
    }
    if (!options.headRepositoryOwner) {
      return true;
    }
    return candidate.headRepositoryOwner === options.headRepositoryOwner;
  });
  matching.sort((left, right) =>
    comparePullRequestCandidatePreference(left, right, options.headSha),
  );
  return matching[0] ?? null;
}

function comparePullRequestCandidatePreference(
  left: ResolvedPullRequestCandidate,
  right: ResolvedPullRequestCandidate,
  headSha?: string,
): number {
  const stateRank = getPullRequestStateRank(left.status) - getPullRequestStateRank(right.status);
  if (stateRank !== 0) {
    return stateRank;
  }
  const leftExact = headSha !== undefined && left.headSha === headSha;
  const rightExact = headSha !== undefined && right.headSha === headSha;
  if (leftExact !== rightExact) {
    return leftExact ? -1 : 1;
  }
  return (
    (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "") ||
    (right.status.number ?? 0) - (left.status.number ?? 0)
  );
}

function getPullRequestStateRank(status: CurrentPullRequestStatus): number {
  if (status.state === "open") {
    return 0;
  }
  return 1;
}

type GitHubCloneProtocol = "https" | "ssh";

async function resolveConfiguredCloneProtocol(
  cwd: string,
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>,
): Promise<GitHubCloneProtocol> {
  try {
    const protocol = (
      await run(["config", "get", "git_protocol", "--host", "github.com"], {
        cwd,
      })
    )
      .trim()
      .toLowerCase();
    return protocol === "ssh" ? "ssh" : "https";
  } catch (error) {
    if (error instanceof GitHubCommandError) {
      return "https";
    }
    throw error;
  }
}

function parseRepositoryList(
  stdout: string,
  cloneProtocol: GitHubCloneProtocol,
): GitHubRepositorySummary[] {
  const parsed = z.array(GitHubRepositoryListItemSchema).parse(JSON.parse(stdout || "[]"));
  return parsed.map((repository) =>
    normalizeRepositorySummary({
      ...repository,
      nameWithOwner: repository.nameWithOwner,
      cloneUrl: cloneProtocol === "ssh" ? repository.sshUrl : repository.url,
    }),
  );
}

function parseRepositorySearch(
  stdout: string,
  cloneProtocol: GitHubCloneProtocol,
): GitHubRepositorySummary[] {
  const parsed = z.array(GitHubRepositorySearchItemSchema).parse(JSON.parse(stdout || "[]"));
  return parsed.map((repository) =>
    normalizeRepositorySummary({
      ...repository,
      nameWithOwner: repository.fullName,
      cloneUrl:
        cloneProtocol === "ssh" ? `git@github.com:${repository.fullName}.git` : repository.url,
    }),
  );
}

function normalizeRepositorySummary(repository: {
  id: string | number;
  name: string;
  nameWithOwner: string;
  description?: string | null;
  isPrivate: boolean;
  updatedAt: string;
  cloneUrl: string;
}): GitHubRepositorySummary {
  const nameWithOwner = repository.nameWithOwner.trim();
  if (!nameWithOwner.includes("/")) {
    throw new Error(`GitHub repository is missing owner identity: ${nameWithOwner}`);
  }
  return {
    id: String(repository.id).trim(),
    name: repository.name.trim(),
    nameWithOwner,
    description: repository.description ?? null,
    // We query isPrivate, not visibility: `gh repo list --json visibility` is unsupported before
    // gh 2.28 (Debian Bookworm ships 2.23), while isPrivate works on every version. The wire schema
    // requires the visibility enum, so old clients still get a value they can parse.
    visibility: repository.isPrivate ? "private" : "public",
    updatedAt: repository.updatedAt,
    cloneUrl: repository.cloneUrl.trim(),
  };
}

// A fork has its own pull request numbers, so the pull request ref is fetched only from the
// remotes that point at the repository it was looked up in. Without such a remote, origin
// and then upstream are tried.
function toPullRequestCheckoutTarget(
  parsed: z.infer<typeof PullRequestCheckoutTargetSchema>,
  repositoryRemoteNames: string[],
): PullRequestCheckoutTarget {
  const pullRequest = parsed.data.repository.pullRequest;
  if (!pullRequest) {
    throw new Error("Pull request not found");
  }
  const remoteNames =
    repositoryRemoteNames.length > 0 ? repositoryRemoteNames : ["origin", "upstream"];
  return {
    number: pullRequest.number,
    baseRefName: pullRequest.baseRefName,
    headRefName: pullRequest.headRefName,
    checkoutRefs: remoteNames.map((remoteName) => ({
      remoteName,
      remoteRef: `refs/pull/${pullRequest.number}/head`,
    })),
    headOwnerLogin: pullRequest.headRepositoryOwner?.login || null,
    headRepositorySshUrl: pullRequest.headRepository?.sshUrl || null,
    headRepositoryUrl: pullRequest.headRepository?.url || null,
    isCrossRepository: pullRequest.isCrossRepository,
    headRefKind: "branch",
  };
}

function toPullRequestSummary(
  item: z.infer<typeof GitHubPullRequestSummarySchema>,
): PullRequestSummary {
  return {
    ...(item.additions !== undefined && item.deletions !== undefined
      ? { diffStat: { additions: item.additions, deletions: item.deletions } }
      : {}),
    ...(item.statusCheckRollup !== undefined
      ? { checks: parseStatusCheckRollup(item.statusCheckRollup) }
      : {}),
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    body: item.body,
    baseRefName: item.baseRefName,
    headRefName: item.headRefName,
    labels: item.labels.map((label) => label.name ?? "").filter((name) => name.length > 0),
    updatedAt: item.updatedAt,
  };
}

function toIssueSummary(item: z.infer<typeof GitHubIssueSummarySchema>): IssueSummary {
  return {
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    body: item.body,
    labels: item.labels.map((label) => label.name ?? "").filter((name) => name.length > 0),
    updatedAt: item.updatedAt,
  };
}

function toPullRequestTimeline(
  parsed: z.infer<typeof PullRequestTimelineGraphqlSchema>,
  identity: { prNumber: number; repoOwner: string; repoName: string },
): PullRequestTimeline {
  const pullRequest = parsed.data?.repository?.pullRequest;
  const reviewThreadItems = pullRequest
    ? pullRequest.reviewThreads.nodes.flatMap(toPullRequestTimelineReviewThreadItems)
    : [];
  const reviewThreadItemIds = new Set(
    reviewThreadItems.map((item) => item.id).filter((id) => id.length > 0),
  );
  const items = pullRequest
    ? [
        ...pullRequest.reviews.nodes.flatMap(toPullRequestTimelineReviewItem),
        ...pullRequest.comments.nodes
          .filter((comment) => !reviewThreadItemIds.has(comment.id))
          .map(toPullRequestTimelineCommentItem),
        ...reviewThreadItems,
      ].sort(compareTimelineItems)
    : [];
  return {
    prNumber: pullRequest?.number ?? identity.prNumber,
    repoOwner: identity.repoOwner,
    repoName: identity.repoName,
    items,
    // S3 deliberately caps timeline fetches at the first 100 reviews, comments, and review threads.
    truncated: Boolean(
      pullRequest?.reviews.pageInfo.hasNextPage ||
      pullRequest?.comments.pageInfo.hasNextPage ||
      pullRequest?.reviewThreads.pageInfo.hasNextPage ||
      pullRequest?.reviewThreads.nodes.some((thread) => thread.comments.pageInfo.hasNextPage),
    ),
    error: pullRequest ? null : { kind: "not_found", message: "Pull request not found" },
  };
}

function toPullRequestTimelineReviewItem(
  review: z.infer<typeof PullRequestTimelineReviewNodeSchema>,
): PullRequestTimelineItem[] {
  const reviewState = mapTimelineReviewState(review.state, review.body ?? "");
  if (!reviewState) {
    return [];
  }
  return [
    {
      kind: "review",
      id: review.id,
      author: review.author?.login ?? "unknown",
      authorUrl: review.author?.url ?? null,
      avatarUrl: review.author?.avatarUrl ?? null,
      body: normalizeGitHubTimelineBody(review.body ?? "", review.bodyHTML ?? ""),
      createdAt: parseOptionalTime(review.submittedAt ?? null),
      url: review.url,
      reviewState,
    },
  ];
}

function toPullRequestTimelineCommentItem(
  comment: z.infer<typeof PullRequestTimelineCommentNodeSchema>,
): PullRequestTimelineItem {
  return {
    kind: "comment",
    id: comment.id,
    author: comment.author?.login ?? "unknown",
    authorUrl: comment.author?.url ?? null,
    avatarUrl: comment.author?.avatarUrl ?? null,
    body: normalizeGitHubTimelineBody(comment.body ?? "", comment.bodyHTML ?? ""),
    createdAt: parseOptionalTime(comment.createdAt ?? null),
    url: comment.url,
  };
}

interface ImageSourceReference {
  src: string;
  start: number;
  end: number;
}

const RAW_MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*([^\s)]+)(?:\s+["'][^)]*["'])?\s*\)/g;
const HTML_IMAGE_RE = /<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1[^>]*>/gi;
const GITHUB_RENDERED_IMAGE_HOSTS = new Set([
  "camo.githubusercontent.com",
  "private-user-images.githubusercontent.com",
]);

function normalizeGitHubTimelineBody(body: string, bodyHTML: string): string {
  const rawImages = extractRawImageSourceReferences(body);
  if (rawImages.length === 0) {
    return body;
  }

  const renderedSources = extractRenderedImageSources(bodyHTML);
  if (renderedSources.length !== rawImages.length) {
    return body;
  }

  let cursor = 0;
  let normalized = "";
  for (let index = 0; index < rawImages.length; index += 1) {
    const rawImage = rawImages[index];
    const renderedSrc = renderedSources[index];
    if (
      !rawImage ||
      !renderedSrc ||
      !isRawGitHubAttachmentSource(rawImage.src) ||
      !isGitHubRenderedImageSource(renderedSrc)
    ) {
      return body;
    }
    normalized += body.slice(cursor, rawImage.start);
    normalized += renderedSrc;
    cursor = rawImage.end;
  }
  normalized += body.slice(cursor);
  return normalized;
}

function extractRawImageSourceReferences(source: string): ImageSourceReference[] {
  const references = [
    ...extractHtmlImageSourceReferences(source),
    ...extractMarkdownImageSourceReferences(source),
  ];
  return references.sort((left, right) => left.start - right.start);
}

function extractRenderedImageSources(source: string): string[] {
  return extractHtmlImageSourceReferences(source).map((reference) => reference.src);
}

function extractHtmlImageSourceReferences(source: string): ImageSourceReference[] {
  const references: ImageSourceReference[] = [];
  HTML_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_IMAGE_RE.exec(source)) !== null) {
    const src = decodeHtmlAttribute(match[2] ?? "");
    if (!src) {
      continue;
    }
    const rawAttributeSrc = match[2] ?? "";
    const start = match.index + match[0].indexOf(rawAttributeSrc);
    references.push({ src, start, end: start + rawAttributeSrc.length });
  }
  return references;
}

function extractMarkdownImageSourceReferences(source: string): ImageSourceReference[] {
  const references: ImageSourceReference[] = [];
  RAW_MARKDOWN_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_MARKDOWN_IMAGE_RE.exec(source)) !== null) {
    const src = match[1] ?? "";
    if (!src) {
      continue;
    }
    const start = match.index + match[0].indexOf(src);
    references.push({ src, start, end: start + src.length });
  }
  return references;
}

function isRawGitHubAttachmentSource(src: string): boolean {
  try {
    const url = new URL(src);
    return (
      url.protocol === "https:" &&
      url.hostname === "github.com" &&
      url.pathname.startsWith("/user-attachments/assets/")
    );
  } catch {
    return false;
  }
}

function isGitHubRenderedImageSource(src: string): boolean {
  try {
    const url = new URL(src);
    return url.protocol === "https:" && GITHUB_RENDERED_IMAGE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function decodeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function toPullRequestTimelineReviewThreadItems(
  thread: z.infer<typeof PullRequestReviewThreadNodeSchema>,
): PullRequestTimelineItem[] {
  return thread.comments.nodes.map((comment) => ({
    ...toPullRequestTimelineCommentItem(comment),
    ...(comment.pullRequestReview?.id ? { reviewId: comment.pullRequestReview.id } : {}),
    location: {
      path: thread.path,
      ...(thread.line !== null && thread.line !== undefined ? { line: thread.line } : {}),
      ...(thread.startLine !== null && thread.startLine !== undefined
        ? { startLine: thread.startLine }
        : {}),
      ...(thread.id ? { threadId: thread.id } : {}),
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
    },
  }));
}

function toGitHubCheckRunDetails(
  parsed: z.infer<typeof GitHubCheckRunDetailsSchema>,
): CheckDetails {
  return {
    checkRunId: parsed.id,
    workflowRunId: parsed.check_suite?.workflow_run?.id ?? null,
    name: parsed.name,
    status: parsed.status,
    conclusion: parsed.conclusion,
    url: parsed.html_url,
    detailsUrl: parsed.details_url,
    output: parsed.output,
    annotations: [],
    failedJobs: [],
    truncated: false,
  };
}

function toGitHubCheckAnnotations(
  annotations: z.infer<typeof GitHubCheckAnnotationsSchema>,
): CheckAnnotation[] {
  return annotations.map((annotation) => {
    const result: CheckAnnotation = {};
    if (annotation.path) result.path = annotation.path;
    if (annotation.start_line !== undefined) result.startLine = annotation.start_line;
    if (annotation.end_line !== undefined) result.endLine = annotation.end_line;
    if (annotation.annotation_level) result.annotationLevel = annotation.annotation_level;
    if (annotation.message) result.message = annotation.message;
    if (annotation.title) result.title = annotation.title;
    if (annotation.raw_details) result.rawDetails = annotation.raw_details;
    return result;
  });
}

function toGitHubActionsJobs(parsed: z.infer<typeof GitHubActionsJobsSchema>): CheckFailedJob[] {
  return parsed.jobs.map((job) => {
    const result: CheckFailedJob = {
      jobId: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      url: job.html_url,
    };
    if (job.completed_at) result.completedAt = job.completed_at;
    return result;
  });
}

function isFailedActionsJob(job: CheckFailedJob): boolean {
  return (
    job.conclusion === "failure" ||
    job.conclusion === "cancelled" ||
    job.conclusion === "timed_out" ||
    job.conclusion === "action_required"
  );
}

async function getCachedCheckLogTail(input: {
  cwd: string;
  repoPath: string;
  job: CheckFailedJob & { completedAt?: string };
  run: (args: string[], options: GitHubCommandRunnerOptions) => Promise<string>;
  cache: Map<string, { logTail: string; logTruncated: boolean }>;
}): Promise<{ logTail: string; logTruncated: boolean } | undefined> {
  const key = `${input.job.jobId}:${input.job.completedAt ?? ""}`;
  const cached = input.cache.get(key);
  if (cached) {
    input.cache.delete(key);
    input.cache.set(key, cached);
    return cached;
  }

  const log = await input
    .run(["api", `${input.repoPath}/actions/jobs/${input.job.jobId}/logs`], { cwd: input.cwd })
    .catch(() => undefined);
  if (log === undefined) {
    return undefined;
  }
  const capped = capCheckLogTail(log);
  input.cache.set(key, capped);
  while (input.cache.size > CHECK_LOG_TAIL_CACHE_MAX_ENTRIES) {
    const oldestKey = input.cache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    input.cache.delete(oldestKey);
  }
  return capped;
}

function capCheckLogTail(log: string): { logTail: string; logTruncated: boolean } {
  const lines = log.split("\n");
  let truncated = lines.length > CHECK_LOG_TAIL_MAX_LINES;
  let tail = lines.slice(-CHECK_LOG_TAIL_MAX_LINES).join("\n");

  if (Buffer.byteLength(tail, "utf8") > CHECK_LOG_TAIL_MAX_BYTES) {
    truncated = true;
    tail = utf8SuffixWithinBytes(tail, CHECK_LOG_TAIL_MAX_BYTES);
  }

  return { logTail: tail, logTruncated: truncated };
}

function utf8SuffixWithinBytes(value: string, maxBytes: number): string {
  let lowerBound = 0;
  let upperBound = value.length;

  while (lowerBound < upperBound) {
    const midpoint = Math.floor((lowerBound + upperBound) / 2);
    if (Buffer.byteLength(value.slice(midpoint), "utf8") > maxBytes) {
      lowerBound = midpoint + 1;
    } else {
      upperBound = midpoint;
    }
  }

  return value.slice(lowerBound);
}

function mapTimelineReviewState(
  state: string,
  body: string,
): PullRequestTimelineReviewState | null {
  switch (state) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes_requested";
    case "COMMENTED":
      return "commented";
    case "DISMISSED":
    case "PENDING":
      return body.trim().length > 0 ? "commented" : null;
    default:
      return body.trim().length > 0 ? "commented" : null;
  }
}

function mapPullRequestTimelineError(error: unknown): PullRequestTimelineError {
  if (error instanceof GitHubCommandError) {
    return {
      kind: classifyPullRequestTimelineError(error.stderr),
      message: error.stderr || error.message,
    };
  }
  if (error instanceof GitHubAuthenticationError) {
    return {
      kind: "forbidden",
      message: error.stderr || error.message,
    };
  }
  return {
    kind: "unknown",
    message: error instanceof Error ? error.message : String(error),
  };
}

function classifyPullRequestTimelineError(stderr: string): PullRequestTimelineErrorKind {
  const normalized = stderr.toLowerCase();
  if (
    normalized.includes("could not resolve to a pullrequest") ||
    normalized.includes("pull request not found") ||
    normalized.includes("pullrequest not found")
  ) {
    return "not_found";
  }
  if (
    normalized.includes("forbidden") ||
    normalized.includes("resource not accessible") ||
    normalized.includes("permission") ||
    normalized.includes("access denied") ||
    normalized.includes("requires authentication") ||
    normalized.includes("http 403")
  ) {
    return "forbidden";
  }
  return "unknown";
}

function toCurrentPullRequestStatus(
  item: CurrentPullRequestStatusItem,
  fallbackHeadRefName: string,
): CurrentPullRequestStatus | null {
  if (!item.url || !item.title) {
    return null;
  }
  const repoIdentity = parseGitHubPullRequestRepo(item.url);
  const mergedAt =
    typeof item.mergedAt === "string" && item.mergedAt.trim().length > 0 ? item.mergedAt : null;
  let state: string;
  if (mergedAt !== null) {
    state = "merged";
  } else if (item.state.trim().length > 0) {
    state = item.state.toLowerCase();
  } else {
    state = "";
  }
  const checks = parseStatusCheckRollup(item.statusCheckRollup);
  return {
    ...(typeof item.number === "number" ? { number: item.number } : {}),
    ...(repoIdentity ? { repoOwner: repoIdentity.owner, repoName: repoIdentity.name } : {}),
    url: item.url,
    title: item.title,
    state,
    baseRefName: item.baseRefName,
    headRefName: item.headRefName || fallbackHeadRefName,
    ...(item.headRefOid ? { headSha: item.headRefOid } : {}),
    isMerged: mergedAt !== null,
    isDraft: item.isDraft ?? false,
    mergeable: item.mergeable,
    checks,
    checksStatus: computeChecksStatus(checks),
    reviewDecision: mapReviewDecision(item.reviewDecision),
  };
}

async function resolveGitHubEnterpriseHost(cwd: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await runGitCommand(["config", "--get", "remote.origin.url"], {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      timeout: 5_000,
    }));
  } catch {
    return null;
  }

  const location = parseGitRemoteLocation(stdout.trim());
  if (!location) {
    return null;
  }
  let host = location.host;
  if (!isGitHubHost(host) && (location.transport === "scp" || location.transport === "ssh")) {
    // An SSH alias (Host github-work → HostName ghe.acme.com) must be resolved
    // before probing/routing, or gh would be pointed at the alias name.
    host = (await resolveSshHostname(host)) ?? host;
  }
  // github.com (including via ssh alias) needs no GH_HOST — gh defaults there.
  // Only a self-hosted/Enterprise host must be passed explicitly.
  if (isGitHubHost(host)) {
    return null;
  }
  if (await probeGitHubHostAuthentication(host)) {
    return host;
  }
  // A non-cloud (Enterprise) host that isn't authenticated must NOT resolve to
  // "no host": that would let gh default to github.com and silently query the
  // wrong server for a GHES workspace. Surface the auth gap instead, so read
  // paths (and authState) report unauthenticated rather than hitting github.com.
  throw new GitHubAuthenticationError({
    stderr: `GitHub CLI is not authenticated for host ${host}`,
  });
}

function parseGitHubPullRequestRepo(url: string): { owner: string; name: string } | null {
  try {
    const parsed = new URL(url);
    // Host-agnostic on purpose: a GitHub Enterprise PR URL carries the instance
    // host, and the owner/name still live in the same `/owner/name/pull/N` path.
    const [owner, name, kind] = parsed.pathname.split("/").filter(Boolean);
    if (!owner || !name || kind !== "pull") {
      return null;
    }
    return { owner, name };
  } catch {
    return null;
  }
}

export function parseStatusCheckRollup(value: unknown, nowMs = Date.now()): PullRequestCheck[] {
  const directContexts = PullRequestStatusCheckRollupArraySchema.safeParse(value);
  if (!directContexts.success) {
    const legacyContexts = LegacyPullRequestStatusCheckRollupSchema.safeParse(value);
    if (!legacyContexts.success) {
      return [];
    }
    return parseStatusCheckRollup(legacyContexts.data.contexts, nowMs);
  }

  const dedupedChecks = new Map<string, PullRequestCheck & { recency: number }>();
  for (const entry of directContexts.data) {
    const parsed = PullRequestStatusCheckRollupNodeSchema.safeParse(entry);
    if (!parsed.success) {
      continue;
    }
    const check = buildPullRequestCheck(parsed.data, nowMs);
    if (!check) {
      continue;
    }
    const existing = dedupedChecks.get(check.name);
    if (!existing || check.recency > existing.recency) {
      dedupedChecks.set(check.name, check);
    }
  }

  return Array.from(dedupedChecks.values(), ({ recency: _recency, ...check }) => check);
}

function buildPullRequestCheck(
  context: z.infer<typeof PullRequestStatusCheckRollupNodeSchema>,
  nowMs: number,
): (PullRequestCheck & { recency: number }) | null {
  if (context.__typename === "CheckRun") {
    return {
      name: context.name,
      status: mapCheckRunStatus(context.status, context.conclusion),
      url: typeof context.detailsUrl === "string" ? context.detailsUrl : null,
      ...(typeof context.workflowName === "string" && context.workflowName.trim().length > 0
        ? { workflow: context.workflowName }
        : {}),
      ...(typeof context.databaseId === "number" ? { checkRunId: context.databaseId } : {}),
      ...(typeof context.checkSuite?.workflowRun?.databaseId === "number"
        ? { workflowRunId: context.checkSuite.workflowRun.databaseId }
        : {}),
      ...formatCheckRunDuration(context, nowMs),
      recency: getCheckRunRecency(context),
    };
  }
  if (context.__typename === "StatusContext") {
    return {
      name: context.context,
      status: mapStatusContextState(context.state),
      url: typeof context.targetUrl === "string" ? context.targetUrl : null,
      recency: getStatusContextRecency(context),
    };
  }
  return null;
}

function mapCheckRunStatus(status: unknown, conclusion: unknown): PullRequestCheckStatus {
  if (status !== "COMPLETED") {
    return "pending";
  }
  switch (conclusion) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
      return "failure";
    case "CANCELLED":
      return "cancelled";
    case "SKIPPED":
    case "NEUTRAL":
      return "skipped";
    default:
      return "pending";
  }
}

function mapStatusContextState(state: unknown): PullRequestCheckStatus {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "EXPECTED":
    case "PENDING":
      return "pending";
    default:
      return "pending";
  }
}

function getCheckRunRecency(context: PullRequestCheckRunNode): number {
  const workflowRunId = context.checkSuite?.workflowRun?.databaseId;
  if (typeof workflowRunId === "number") {
    return workflowRunId;
  }
  return parseOptionalTime(context.completedAt ?? context.startedAt ?? null);
}

/**
 * How long the check ran for. A finished run measures to its completion; a run still
 * going measures to now, so a client can say how long it has been waiting instead of
 * showing nothing. Raw timestamps never reach the client, so this is where the choice
 * between the two has to be made.
 */
function formatCheckRunDuration(
  context: PullRequestCheckRunNode,
  nowMs: number,
): { duration?: string } {
  const startedAt = parseOptionalTime(context.startedAt ?? null);
  if (startedAt <= 0) {
    return {};
  }
  const completedAt = parseOptionalTime(context.completedAt ?? null);
  const endedAt = completedAt > 0 ? completedAt : nowMs;
  if (endedAt < startedAt) {
    return {};
  }
  const durationSeconds = Math.floor((endedAt - startedAt) / 1_000);
  return { duration: formatDurationSeconds(durationSeconds) };
}

function formatDurationSeconds(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0) {
    parts.push(`${minutes}m`);
  }
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${seconds}s`);
  }
  return parts.join(" ");
}

function getStatusContextRecency(context: PullRequestStatusContextNode): number {
  return parseOptionalTime(context.createdAt ?? null);
}

function mapReviewDecision(value: unknown): PullRequestReviewDecision {
  const reviewDecision = PullRequestReviewDecisionSchema.parse(value);
  if (reviewDecision === "APPROVED") {
    return "approved";
  }
  if (reviewDecision === "CHANGES_REQUESTED") {
    return "changes_requested";
  }
  if (reviewDecision === "REVIEW_REQUIRED") {
    return "pending";
  }
  return null;
}
