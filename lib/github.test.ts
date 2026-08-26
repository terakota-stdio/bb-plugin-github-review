import { describe, expect, it } from "vitest";
import {
  buildReviewRequest,
  importAnchor,
  mapReviewComment,
  parseGitHubRemote,
  prListArgs,
  prReviewArgs,
  reviewBranchFor,
  reviewPrimer,
  summarizeChecks,
  worktreePathFor,
} from "./github";

describe("parseGitHubRemote", () => {
  it("parses https remotes with and without .git", () => {
    expect(parseGitHubRemote("https://github.com/acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(parseGitHubRemote("https://github.com/acme/widgets")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
  });

  it("parses ssh scp-style and ssh:// remotes", () => {
    expect(parseGitHubRemote("git@github.com:acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
    expect(parseGitHubRemote("ssh://git@github.com/acme/widgets.git")).toEqual({
      owner: "acme",
      repo: "widgets",
    });
  });

  it("rejects non-GitHub remotes instead of misclassifying them", () => {
    expect(parseGitHubRemote("https://gitlab.com/acme/widgets.git")).toBeNull();
    expect(parseGitHubRemote("git@bitbucket.org:acme/widgets.git")).toBeNull();
    expect(parseGitHubRemote("")).toBeNull();
  });

  it("keeps dots in repository names", () => {
    expect(parseGitHubRemote("git@github.com:acme/widgets.js.git")).toEqual({
      owner: "acme",
      repo: "widgets.js",
    });
  });
});

describe("worktreePathFor", () => {
  it("defaults to a sibling of the repository", () => {
    expect(worktreePathFor("/work/widgets", 42, "")).toBe("/work/widgets-pr-42");
  });

  it("collects worktrees under a configured root", () => {
    expect(worktreePathFor("/work/widgets", 42, "/tmp/reviews")).toBe(
      "/tmp/reviews/widgets-pr-42",
    );
  });

  it("treats a whitespace-only root as unset", () => {
    expect(worktreePathFor("/work/widgets", 7, "   ")).toBe("/work/widgets-pr-7");
  });
});

describe("prListArgs", () => {
  it("lists open PRs without a search qualifier", () => {
    const args = prListArgs("open", 50);
    expect(args).toContain("--state");
    expect(args).not.toContain("--search");
  });

  it("scopes the review filter to PRs requesting my review", () => {
    const args = prListArgs("review-requested", 50);
    expect(args).toContain("--search");
    expect(args[args.indexOf("--search") + 1]).toBe("review-requested:@me");
  });
});

describe("prReviewArgs", () => {
  it("maps each action to its gh flag", () => {
    expect(prReviewArgs(4, "approve", "")).toEqual(["pr", "review", "4", "--approve"]);
    expect(prReviewArgs(4, "request-changes", "needs tests")).toEqual([
      "pr",
      "review",
      "4",
      "--request-changes",
      "--body",
      "needs tests",
    ]);
    expect(prReviewArgs(4, "comment", "looks fine")).toEqual([
      "pr",
      "review",
      "4",
      "--comment",
      "--body",
      "looks fine",
    ]);
  });

  it("omits the body flag for a bodyless approval", () => {
    expect(prReviewArgs(9, "approve", "   ")).not.toContain("--body");
  });
});

describe("buildReviewRequest", () => {
  const comment = { path: "src/a.ts", line: 3, side: "RIGHT" as const, body: "why?" };

  it("maps the action to the GitHub review event", () => {
    expect(buildReviewRequest("approve", "", [], null)).toEqual({
      event: "APPROVE",
    });
    expect(buildReviewRequest("request-changes", "needs work", [], null)).toEqual({
      event: "REQUEST_CHANGES",
      body: "needs work",
    });
  });

  it("carries staged line comments and the pinned commit", () => {
    expect(buildReviewRequest("comment", "", [comment], "abc123")).toEqual({
      event: "COMMENT",
      comments: [{ path: "src/a.ts", line: 3, side: "RIGHT", body: "why?" }],
      commit_id: "abc123",
    });
  });

  it("omits an empty body so comments-only reviews stay valid", () => {
    expect(buildReviewRequest("comment", "   ", [comment], null)).not.toHaveProperty(
      "body",
    );
  });
});

describe("summarizeChecks", () => {
  it("counts check runs and status contexts into one summary", () => {
    const summary = summarizeChecks([
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { status: "COMPLETED", conclusion: "FAILURE" },
      { status: "IN_PROGRESS", conclusion: null },
      { state: "SUCCESS" },
      { state: "PENDING" },
    ]);
    expect(summary).toEqual({ success: 2, failure: 1, pending: 2, total: 5 });
  });

  it("treats neutral and skipped conclusions as passing", () => {
    const summary = summarizeChecks([
      { status: "COMPLETED", conclusion: "NEUTRAL" },
      { status: "COMPLETED", conclusion: "SKIPPED" },
    ]);
    expect(summary).toEqual({ success: 2, failure: 0, pending: 0, total: 2 });
  });

  it("returns zeros for a missing rollup", () => {
    expect(summarizeChecks(null)).toEqual({
      success: 0,
      failure: 0,
      pending: 0,
      total: 0,
    });
  });
});

describe("mapReviewComment", () => {
  it("maps a live thread comment onto its current line", () => {
    expect(
      mapReviewComment({
        id: 7,
        path: "src/a.ts",
        line: 12,
        side: "LEFT",
        body: "why?",
        user: { login: "octocat" },
        created_at: "2026-08-01T00:00:00Z",
        in_reply_to_id: 3,
      }),
    ).toEqual({
      id: 7,
      path: "src/a.ts",
      line: 12,
      side: "LEFT",
      body: "why?",
      author: "octocat",
      createdAt: "2026-08-01T00:00:00Z",
      inReplyTo: 3,
      outdated: false,
    });
  });

  it("marks a null-line comment as outdated", () => {
    const mapped = mapReviewComment({ id: 1, path: "a.ts", line: null, body: "x" });
    expect(mapped.outdated).toBe(true);
    expect(mapped.line).toBeNull();
  });
});

describe("importAnchor", () => {
  it("prefers the current line and falls back to the original", () => {
    expect(importAnchor({ line: 5, original_line: 3, side: "RIGHT" })).toEqual({
      line: 5,
      side: "RIGHT",
    });
    expect(importAnchor({ line: null, original_line: 3, side: "LEFT" })).toEqual({
      line: 3,
      side: "LEFT",
    });
  });

  it("returns null when no line survives to anchor on", () => {
    expect(importAnchor({ line: null, original_line: null })).toBeNull();
  });
});

describe("reviewPrimer", () => {
  it("names the worktree, branch, and PR so the agent can orient itself", () => {
    const primer = reviewPrimer({
      number: 42,
      title: "Add widget cache",
      url: "https://github.com/acme/widgets/pull/42",
      author: "octocat",
      headRefName: "feature/cache",
      baseRefName: "main",
      worktreePath: "/work/widgets-pr-42",
      branch: reviewBranchFor(42),
    });
    expect(primer).toContain("#42");
    expect(primer).toContain("/work/widgets-pr-42");
    expect(primer).toContain("review/pr-42");
    expect(primer).toContain("gh pr diff 42");
    expect(primer).toContain("origin/main");
  });
});
