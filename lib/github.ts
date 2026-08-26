// Pure helpers for the GitHub Review plugin. No bb imports, no I/O — this
// module is shared by server.ts and covered by unit tests.
import { basename, dirname, join } from "node:path";

export interface RepoRef {
  owner: string;
  repo: string;
}

/**
 * Parse a git remote URL into owner/repo when it points at github.com.
 * Handles https, ssh (git@github.com:o/r.git), and ssh:// forms.
 */
export function parseGitHubRemote(url: string): RepoRef | null {
  const trimmed = url.trim();
  const patterns = [
    /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
    /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match !== null) return { owner: match[1]!, repo: match[2]! };
  }
  return null;
}

/**
 * Where the review worktree for a PR lives. With no configured root the
 * worktree is a sibling of the repo (`<repo>-pr-<n>`) so relative tooling and
 * builds behave like the main checkout; a configured root collects them in
 * one place instead.
 */
export function worktreePathFor(
  repoDir: string,
  prNumber: number,
  worktreeRoot: string,
): string {
  const name = `${basename(repoDir)}-pr-${prNumber}`;
  const root = worktreeRoot.trim();
  return root === "" ? join(dirname(repoDir), name) : join(root, name);
}

/** Local branch the PR head is checked out on inside the review worktree. */
export function reviewBranchFor(prNumber: number): string {
  return `review/pr-${prNumber}`;
}

export type PrFilter = "open" | "review-requested";

export const PR_LIST_FIELDS = [
  "number",
  "title",
  "url",
  "author",
  "headRefName",
  "baseRefName",
  "isDraft",
  "reviewDecision",
  "updatedAt",
  "additions",
  "deletions",
] as const;

/** Arguments for `gh pr list` implementing the panel's filter tabs. */
export function prListArgs(filter: PrFilter, limit: number): string[] {
  const args = [
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    String(limit),
    "--json",
    PR_LIST_FIELDS.join(","),
  ];
  if (filter === "review-requested") {
    args.push("--search", "review-requested:@me");
  }
  return args;
}

export type ReviewAction = "approve" | "request-changes" | "comment";

/**
 * Arguments for `gh pr review`. The body is omitted when empty — GitHub
 * allows a bodyless approval, while comment / request-changes reviews are
 * required to carry one (enforced by the caller before invoking gh).
 */
export function prReviewArgs(
  prNumber: number,
  action: ReviewAction,
  body: string,
): string[] {
  const flag = {
    approve: "--approve",
    "request-changes": "--request-changes",
    comment: "--comment",
  }[action];
  const args = ["pr", "review", String(prNumber), flag];
  if (body.trim() !== "") args.push("--body", body.trim());
  return args;
}

export interface StagedCommentInput {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
}

const REVIEW_EVENTS = {
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
  comment: "COMMENT",
} as const;

/**
 * Request body for `POST /repos/:o/:r/pulls/:n/reviews` — one atomic review
 * carrying the verdict, the summary body, and every staged line comment.
 * `commitId` pins the review to the head the comments were written against,
 * so a PR update between staging and submitting marks them outdated instead
 * of misplacing them.
 */
export function buildReviewRequest(
  action: ReviewAction,
  body: string,
  comments: StagedCommentInput[],
  commitId: string | null,
): Record<string, unknown> {
  const request: Record<string, unknown> = { event: REVIEW_EVENTS[action] };
  if (body.trim() !== "") request.body = body.trim();
  if (comments.length > 0) {
    request.comments = comments.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: comment.side,
      body: comment.body,
    }));
  }
  if (commitId !== null) request.commit_id = commitId;
  return request;
}

/** The subset of a GitHub REST review-comment row this plugin consumes. */
export interface ReviewCommentRow {
  id?: number;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  side?: string | null;
  body?: string;
  user?: { login?: string } | null;
  created_at?: string;
  in_reply_to_id?: number | null;
}

export interface DiscussionComment {
  id: number;
  path: string;
  /** Line in the current diff; null when the comment is outdated. */
  line: number | null;
  side: "LEFT" | "RIGHT";
  body: string;
  author: string;
  createdAt: string;
  inReplyTo: number | null;
  outdated: boolean;
}

/**
 * Map a REST review comment (published thread or pending-review draft) to
 * the plugin's shape. `line: null` means GitHub considers it outdated
 * against the current head — it renders at file level, not on a line.
 */
export function mapReviewComment(row: ReviewCommentRow): DiscussionComment {
  const line = typeof row.line === "number" ? row.line : null;
  return {
    id: row.id ?? 0,
    path: row.path ?? "",
    line,
    side: row.side === "LEFT" ? "LEFT" : "RIGHT",
    body: row.body ?? "",
    author: row.user?.login ?? "unknown",
    createdAt: row.created_at ?? "",
    inReplyTo: row.in_reply_to_id ?? null,
    outdated: line === null,
  };
}

/**
 * Where an imported pending-review comment should be staged: the current
 * line when GitHub still tracks one, else the line it was written against.
 */
export function importAnchor(
  row: ReviewCommentRow,
): { line: number; side: "LEFT" | "RIGHT" } | null {
  const line =
    typeof row.line === "number"
      ? row.line
      : typeof row.original_line === "number"
        ? row.original_line
        : null;
  if (line === null || line <= 0) return null;
  return { line, side: row.side === "LEFT" ? "LEFT" : "RIGHT" };
}

export interface CheckSummary {
  success: number;
  failure: number;
  pending: number;
  total: number;
}

/**
 * Collapse gh's statusCheckRollup (a mix of CheckRun and StatusContext
 * entries) into counts the UI can render as one line.
 */
export function summarizeChecks(rollup: unknown): CheckSummary {
  const summary: CheckSummary = { success: 0, failure: 0, pending: 0, total: 0 };
  if (!Array.isArray(rollup)) return summary;
  for (const entry of rollup) {
    if (typeof entry !== "object" || entry === null) continue;
    const { status, conclusion, state } = entry as {
      status?: string;
      conclusion?: string;
      state?: string;
    };
    // CheckRun: status COMPLETED + conclusion; StatusContext: state.
    const verdict = (state ?? (status === "COMPLETED" ? conclusion : "PENDING") ?? "PENDING").toUpperCase();
    summary.total += 1;
    if (verdict === "SUCCESS" || verdict === "NEUTRAL" || verdict === "SKIPPED") {
      summary.success += 1;
    } else if (verdict === "PENDING" || verdict === "EXPECTED" || verdict === "QUEUED" || verdict === "IN_PROGRESS") {
      summary.pending += 1;
    } else {
      summary.failure += 1;
    }
  }
  return summary;
}

export interface ReviewPrimerInput {
  number: number;
  title: string;
  url: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  worktreePath: string;
  branch: string;
}

/**
 * The first message of a review thread. It orients the agent: it is sitting
 * in a real worktree with the PR checked out, assisting a human reviewer.
 */
export function reviewPrimer(input: ReviewPrimerInput): string {
  return [
    `You are assisting me while I review GitHub pull request #${input.number}: "${input.title}" by @${input.author}.`,
    `PR: ${input.url}`,
    `Branches: ${input.headRefName} -> ${input.baseRefName}`,
    "",
    `Your working directory is a dedicated git worktree at ${input.worktreePath} with the PR checked out on branch \`${input.branch}\`. You can read the real code, trace call sites, run builds and tests — use that instead of reasoning from the diff alone.`,
    "",
    "Useful commands:",
    `- \`gh pr view ${input.number}\` / \`gh pr diff ${input.number}\` for the PR description and full diff.`,
    `- \`git diff $(git merge-base HEAD origin/${input.baseRefName})...HEAD\` for the change relative to the base branch.`,
    `- \`git fetch origin pull/${input.number}/head && git reset --hard FETCH_HEAD\` to update to the latest PR state (discards local changes in this worktree).`,
    "",
    "Start by reading the diff and give me a concise orientation: what the PR does, how it is structured, and which parts deserve the closest review. After that, answer my questions and investigate what I point you at. Do not modify code or post anything to GitHub unless I explicitly ask.",
  ].join("\n");
}
