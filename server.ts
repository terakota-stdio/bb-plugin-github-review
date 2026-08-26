// bb-plugin-github-review — backend entry.
//
// A gh-CLI-backed pull-request browser and review workspace launcher. The
// panel in app.tsx lists PRs per project (filtered to open / needs-my-review),
// shows a PR's diff, and starts a "review workspace": a dedicated git worktree
// with the PR checked out plus a bb thread running in it, so the reviewer can
// chat with an agent that sees the real code and can build it.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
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
  type PrFilter,
  type ReviewCommentRow,
} from "./lib/github";

const execFileAsync = promisify(execFile);

const PR_LIST_LIMIT = 50;

const repoSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  path: z.string(),
  hostId: z.string(),
  owner: z.string(),
  repo: z.string(),
});
export type Repo = z.infer<typeof repoSchema>;

const prSummarySchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  isDraft: z.boolean(),
  reviewDecision: z.string().nullable(),
  updatedAt: z.string(),
  additions: z.number(),
  deletions: z.number(),
});
export type PrSummary = z.infer<typeof prSummarySchema>;

const prDetailSchema = prSummarySchema.extend({
  body: z.string(),
  state: z.string(),
  createdAt: z.string(),
  headRefOid: z.string().nullable(),
  checks: z.object({
    success: z.number(),
    failure: z.number(),
    pending: z.number(),
    total: z.number(),
  }),
});
export type PrDetail = z.infer<typeof prDetailSchema>;

const prFileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  // Absent for binary files and diffs GitHub considers too large.
  patch: z.string().nullable(),
});
export type PrFile = z.infer<typeof prFileSchema>;

const reviewSchema = z.object({
  threadId: z.string(),
  worktreePath: z.string(),
  branch: z.string(),
});
export type Review = z.infer<typeof reviewSchema>;

const discussionCommentSchema = z.object({
  id: z.number(),
  path: z.string(),
  line: z.number().nullable(),
  side: z.enum(["LEFT", "RIGHT"]),
  body: z.string(),
  author: z.string(),
  createdAt: z.string(),
  inReplyTo: z.number().nullable(),
  outdated: z.boolean(),
});
export type DiscussionComment = z.infer<typeof discussionCommentSchema>;

const stagedCommentSchema = z.object({
  id: z.string(),
  path: z.string(),
  line: z.number().int().positive(),
  side: z.enum(["LEFT", "RIGHT"]),
  body: z.string(),
  /** PR head SHA the comment was written against (pins the review). */
  commitId: z.string().nullable(),
  createdAt: z.string(),
});
export type StagedComment = z.infer<typeof stagedCommentSchema>;

export const rpcContract = defineRpcContract({
  repos_list: {
    input: z.null(),
    output: z.object({ repos: z.array(repoSchema) }),
  },
  prs_list: {
    input: z.object({
      projectId: z.string(),
      filter: z.enum(["open", "review-requested"]),
    }),
    output: z.object({ prs: z.array(prSummarySchema) }),
  },
  pr_get: {
    input: z.object({ projectId: z.string(), number: z.number().int().positive() }),
    output: z.object({
      pr: prDetailSchema,
      files: z.array(prFileSchema),
      discussions: z.array(discussionCommentSchema),
    }),
  },
  pending_review_get: {
    input: z.object({ projectId: z.string(), number: z.number().int().positive() }),
    output: z.object({
      pending: z.object({ reviewId: z.number(), comments: z.number() }).nullable(),
    }),
  },
  review_import_pending: {
    input: z.object({ projectId: z.string(), number: z.number().int().positive() }),
    output: z.object({ imported: z.number(), draftDeleted: z.boolean() }),
  },
  review_get: {
    input: z.object({ projectId: z.string(), number: z.number().int().positive() }),
    output: z.object({ review: reviewSchema.nullable() }),
  },
  review_start: {
    input: z.object({ projectId: z.string(), number: z.number().int().positive() }),
    output: z.object({ review: reviewSchema, created: z.boolean() }),
  },
  review_submit: {
    input: z.object({
      projectId: z.string(),
      number: z.number().int().positive(),
      action: z.enum(["approve", "request-changes", "comment"]),
      body: z.string().max(65_536),
    }),
    output: z.object({ ok: z.literal(true), submittedComments: z.number() }),
  },
  comments_list: {
    input: z.object({ projectId: z.string(), number: z.number().int().positive() }),
    output: z.object({ comments: z.array(stagedCommentSchema) }),
  },
  comment_add: {
    input: z.object({
      projectId: z.string(),
      number: z.number().int().positive(),
      path: z.string(),
      line: z.number().int().positive(),
      side: z.enum(["LEFT", "RIGHT"]),
      body: z.string().trim().min(1).max(65_536),
      commitId: z.string().nullable(),
    }),
    output: z.object({ comment: stagedCommentSchema }),
  },
  comment_update: {
    input: z.object({
      projectId: z.string(),
      number: z.number().int().positive(),
      id: z.string(),
      body: z.string().trim().min(1).max(65_536),
    }),
    output: z.object({ comment: stagedCommentSchema }),
  },
  comment_delete: {
    input: z.object({
      projectId: z.string(),
      number: z.number().int().positive(),
      id: z.string(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
});

/** GitHub REST /pulls/:n/files row (the fields we forward). */
interface RestPrFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    worktreeRoot: {
      type: "string",
      label: "Review worktree root (empty = sibling of the repo)",
      default: "",
    },
  });

  // bb may run as a GUI app whose PATH misses Homebrew; extend it rather than
  // hardcoding tool locations so user PATH order still wins.
  const execPath = [
    process.env.PATH ?? "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]
    .filter((part) => part !== "")
    .join(delimiter);

  async function run(
    command: "git" | "gh",
    args: string[],
    cwd: string,
  ): Promise<string> {
    try {
      const { stdout } = await execFileAsync(command, args, {
        cwd,
        env: { ...process.env, PATH: execPath },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 120_000,
      });
      return stdout;
    } catch (cause) {
      const err = cause as NodeJS.ErrnoException & { stderr?: string };
      if (err.code === "ENOENT") {
        throw new Error(
          `The \`${command}\` CLI was not found on this machine. Install it${command === "gh" ? " and run \`gh auth login\`" : ""}, then retry.`,
        );
      }
      const detail = (err.stderr ?? err.message ?? "").trim();
      throw new Error(
        `\`${command} ${args.slice(0, 3).join(" ")}…\` failed${detail === "" ? "" : `: ${detail.slice(0, 500)}`}`,
      );
    }
  }

  /** Resolve a project to its local GitHub repo, or explain why it isn't one. */
  async function resolveRepo(projectId: string): Promise<Repo> {
    const project = await bb.sdk.projects.get({ projectId });
    const repo = await repoFromProject(project);
    if (repo === null) {
      throw new Error(
        `Project ${project.name} has no local GitHub repository bb can reach.`,
      );
    }
    return repo;
  }

  async function repoFromProject(project: {
    id: string;
    name: string;
    sources: { path: string; hostId: string; isDefault: boolean }[];
  }): Promise<Repo | null> {
    const source =
      project.sources.find((candidate) => candidate.isDefault) ??
      project.sources[0];
    // Only sources that exist on this machine: git runs on the bb server.
    if (source === undefined || !existsSync(source.path)) return null;
    let remoteUrl: string;
    try {
      remoteUrl = (
        await run("git", ["remote", "get-url", "origin"], source.path)
      ).trim();
    } catch {
      return null;
    }
    const ref = parseGitHubRemote(remoteUrl);
    if (ref === null) return null;
    return {
      projectId: project.id,
      projectName: project.name,
      path: source.path,
      hostId: source.hostId,
      owner: ref.owner,
      repo: ref.repo,
    };
  }

  async function listRepos(): Promise<Repo[]> {
    const projects = await bb.sdk.projects.list();
    const repos = await Promise.all(projects.map(repoFromProject));
    return repos.filter((repo): repo is Repo => repo !== null);
  }

  async function listPrs(projectId: string, filter: PrFilter): Promise<PrSummary[]> {
    const repo = await resolveRepo(projectId);
    const stdout = await run("gh", prListArgs(filter, PR_LIST_LIMIT), repo.path);
    const rows = JSON.parse(stdout) as Record<string, unknown>[];
    return rows.map((row) => ({
      number: row.number as number,
      title: row.title as string,
      url: row.url as string,
      author: (row.author as { login?: string } | null)?.login ?? "unknown",
      headRefName: row.headRefName as string,
      baseRefName: row.baseRefName as string,
      isDraft: row.isDraft === true,
      reviewDecision:
        typeof row.reviewDecision === "string" && row.reviewDecision !== ""
          ? row.reviewDecision
          : null,
      updatedAt: row.updatedAt as string,
      additions: (row.additions as number) ?? 0,
      deletions: (row.deletions as number) ?? 0,
    }));
  }

  async function getPr(
    projectId: string,
    number: number,
  ): Promise<{ pr: PrDetail; files: PrFile[]; discussions: DiscussionComment[] }> {
    const repo = await resolveRepo(projectId);
    const [viewOut, filesOut, commentsOut] = await Promise.all([
      run(
        "gh",
        [
          "pr",
          "view",
          String(number),
          "--json",
          "number,title,url,author,headRefName,baseRefName,isDraft,reviewDecision,updatedAt,createdAt,additions,deletions,body,state,statusCheckRollup,headRefOid",
        ],
        repo.path,
      ),
      run(
        "gh",
        [
          "api",
          `repos/${repo.owner}/${repo.repo}/pulls/${number}/files`,
          "--paginate",
          "--slurp",
        ],
        repo.path,
      ),
      run(
        "gh",
        [
          "api",
          `repos/${repo.owner}/${repo.repo}/pulls/${number}/comments`,
          "--paginate",
          "--slurp",
        ],
        repo.path,
      ),
    ]);
    const view = JSON.parse(viewOut) as Record<string, unknown>;
    const pages = JSON.parse(filesOut) as RestPrFile[][];
    const discussions = (JSON.parse(commentsOut) as ReviewCommentRow[][])
      .flat()
      .map(mapReviewComment);
    const files = pages.flat().map((file) => ({
      path: file.filename,
      previousPath: file.previous_filename ?? null,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch ?? null,
    }));
    const pr: PrDetail = {
      number: view.number as number,
      title: view.title as string,
      url: view.url as string,
      author: (view.author as { login?: string } | null)?.login ?? "unknown",
      headRefName: view.headRefName as string,
      baseRefName: view.baseRefName as string,
      isDraft: view.isDraft === true,
      reviewDecision:
        typeof view.reviewDecision === "string" && view.reviewDecision !== ""
          ? view.reviewDecision
          : null,
      updatedAt: view.updatedAt as string,
      createdAt: view.createdAt as string,
      additions: (view.additions as number) ?? 0,
      deletions: (view.deletions as number) ?? 0,
      body: (view.body as string) ?? "",
      state: (view.state as string) ?? "OPEN",
      headRefOid: typeof view.headRefOid === "string" ? view.headRefOid : null,
      checks: summarizeChecks(view.statusCheckRollup),
    };
    return { pr, files, discussions };
  }

  // The authenticated GitHub login, resolved once per plugin load.
  let viewerLoginPromise: Promise<string> | null = null;
  function viewerLogin(cwd: string): Promise<string> {
    viewerLoginPromise ??= run("gh", ["api", "user", "--jq", ".login"], cwd)
      .then((out) => out.trim())
      .catch((cause) => {
        viewerLoginPromise = null;
        throw cause;
      });
    return viewerLoginPromise;
  }

  /** The viewer's PENDING (draft) review on a PR, if GitHub holds one. */
  async function findPendingReview(
    repo: Repo,
    number: number,
  ): Promise<{ reviewId: number; commitId: string | null } | null> {
    const [login, reviewsOut] = await Promise.all([
      viewerLogin(repo.path),
      run(
        "gh",
        [
          "api",
          `repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews`,
          "--paginate",
          "--slurp",
        ],
        repo.path,
      ),
    ]);
    const reviews = (
      JSON.parse(reviewsOut) as {
        id: number;
        state?: string;
        user?: { login?: string } | null;
        commit_id?: string;
      }[][]
    ).flat();
    const pending = reviews.find(
      (review) => review.state === "PENDING" && review.user?.login === login,
    );
    if (pending === undefined) return null;
    return { reviewId: pending.id, commitId: pending.commit_id ?? null };
  }

  async function pendingReviewComments(
    repo: Repo,
    number: number,
    reviewId: number,
  ): Promise<ReviewCommentRow[]> {
    const out = await run(
      "gh",
      [
        "api",
        `repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews/${reviewId}/comments`,
        "--paginate",
        "--slurp",
      ],
      repo.path,
    );
    return (JSON.parse(out) as ReviewCommentRow[][]).flat();
  }

  const reviewKey = (projectId: string, number: number) =>
    `review:${projectId}:${number}`;
  const commentsKey = (projectId: string, number: number) =>
    `comments:${projectId}:${number}`;

  async function readComments(
    projectId: string,
    number: number,
  ): Promise<StagedComment[]> {
    return (
      (await bb.storage.kv.get<StagedComment[]>(commentsKey(projectId, number))) ??
      []
    );
  }

  async function writeComments(
    projectId: string,
    number: number,
    comments: StagedComment[],
  ): Promise<void> {
    if (comments.length === 0) {
      await bb.storage.kv.delete(commentsKey(projectId, number));
    } else {
      await bb.storage.kv.set(commentsKey(projectId, number), comments);
    }
  }

  /** A stored review is only offered back if its thread and worktree survive. */
  async function getValidReview(
    projectId: string,
    number: number,
  ): Promise<Review | null> {
    const stored = await bb.storage.kv.get<Review>(reviewKey(projectId, number));
    if (stored === undefined || stored === null) return null;
    if (!existsSync(stored.worktreePath)) return null;
    try {
      await bb.sdk.threads.get({ threadId: stored.threadId });
    } catch {
      return null;
    }
    return stored;
  }

  async function startReview(
    projectId: string,
    number: number,
  ): Promise<{ review: Review; created: boolean }> {
    const existing = await getValidReview(projectId, number);
    if (existing !== null) return { review: existing, created: false };

    const repo = await resolveRepo(projectId);
    const { worktreeRoot } = await settings.get();
    const worktreePath = worktreePathFor(repo.path, number, worktreeRoot);
    const branch = reviewBranchFor(number);

    // Fetch the PR head into a plugin-owned ref (works for fork PRs too),
    // then check it out in a dedicated worktree. Prune first so a manually
    // deleted worktree directory doesn't leave the branch "checked out".
    await run(
      "git",
      ["fetch", "origin", `+refs/pull/${number}/head:refs/bb-review/pr-${number}`],
      repo.path,
    );
    await run("git", ["worktree", "prune"], repo.path);
    if (!existsSync(worktreePath)) {
      await run(
        "git",
        ["worktree", "add", "-B", branch, worktreePath, `refs/bb-review/pr-${number}`],
        repo.path,
      );
    }

    const { pr } = await getPr(projectId, number);
    const thread = await bb.sdk.threads.spawn({
      projectId,
      environment: {
        type: "host",
        hostId: repo.hostId,
        workspace: { type: "unmanaged", path: worktreePath },
      },
      title: `Review PR #${number}: ${pr.title}`,
      prompt: reviewPrimer({
        number,
        title: pr.title,
        url: pr.url,
        author: pr.author,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        worktreePath,
        branch,
      }),
    });

    const review: Review = { threadId: thread.id, worktreePath, branch };
    await bb.storage.kv.set(reviewKey(projectId, number), review);
    bb.log.info(
      `started review workspace for ${repo.owner}/${repo.repo}#${number} at ${worktreePath} (thread ${thread.id})`,
    );
    return { review, created: true };
  }

  bb.rpc.register(rpcContract, {
    repos_list: async () => ({ repos: await listRepos() }),
    prs_list: async ({ projectId, filter }) => ({
      prs: await listPrs(projectId, filter),
    }),
    pr_get: ({ projectId, number }) => getPr(projectId, number),
    review_get: async ({ projectId, number }) => ({
      review: await getValidReview(projectId, number),
    }),
    pending_review_get: async ({ projectId, number }) => {
      const repo = await resolveRepo(projectId);
      const pending = await findPendingReview(repo, number);
      if (pending === null) return { pending: null };
      const comments = await pendingReviewComments(repo, number, pending.reviewId);
      return { pending: { reviewId: pending.reviewId, comments: comments.length } };
    },
    review_import_pending: async ({ projectId, number }) => {
      const repo = await resolveRepo(projectId);
      const pending = await findPendingReview(repo, number);
      if (pending === null) {
        throw new Error("GitHub holds no pending review of yours on this PR.");
      }
      const rows = await pendingReviewComments(repo, number, pending.reviewId);
      const staged = await readComments(projectId, number);
      const seen = new Set(
        staged.map((comment) => `${comment.path}:${comment.side}:${comment.line}:${comment.body}`),
      );
      const imported: StagedComment[] = [];
      for (const row of rows) {
        const anchor = importAnchor(row);
        if (anchor === null || row.path === undefined || row.path === "") continue;
        const body = row.body ?? "";
        if (body.trim() === "") continue;
        const key = `${row.path}:${anchor.side}:${anchor.line}:${body}`;
        if (seen.has(key)) continue;
        seen.add(key);
        imported.push({
          id: randomUUID().slice(0, 8),
          path: row.path,
          line: anchor.line,
          side: anchor.side,
          body,
          commitId: pending.commitId,
          createdAt: new Date().toISOString(),
        });
      }
      await writeComments(projectId, number, [...staged, ...imported]);
      // Delete the GitHub draft so submitting from here doesn't collide with
      // GitHub's one-pending-review-per-user rule. The comments are already
      // staged locally, so a failed delete loses nothing.
      let draftDeleted = true;
      try {
        await run(
          "gh",
          [
            "api",
            "--method",
            "DELETE",
            `repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews/${pending.reviewId}`,
          ],
          repo.path,
        );
      } catch (cause) {
        draftDeleted = false;
        bb.log.warn(
          `imported ${imported.length} pending comments but could not delete the GitHub draft: ${String(cause)}`,
        );
      }
      bb.log.info(
        `imported ${imported.length} pending review comments for ${repo.owner}/${repo.repo}#${number} (draft deleted: ${draftDeleted})`,
      );
      return { imported: imported.length, draftDeleted };
    },
    review_start: ({ projectId, number }) => startReview(projectId, number),
    review_submit: async ({ projectId, number, action, body }) => {
      const staged = await readComments(projectId, number);
      if (action !== "approve" && body.trim() === "" && staged.length === 0) {
        throw new Error(
          action === "comment"
            ? "A comment review needs a body or at least one line comment."
            : "Requesting changes needs a body or at least one line comment.",
        );
      }
      const repo = await resolveRepo(projectId);
      if (staged.length === 0) {
        await run("gh", prReviewArgs(number, action, body), repo.path);
      } else {
        // One atomic review carrying verdict + all staged line comments,
        // pinned to the newest head the comments were written against.
        const commitId = staged.reduce<string | null>(
          (latest, comment) => comment.commitId ?? latest,
          null,
        );
        const request = buildReviewRequest(action, body, staged, commitId);
        const inputPath = join(tmpdir(), `bb-github-review-${randomUUID()}.json`);
        await writeFile(inputPath, JSON.stringify(request), "utf8");
        try {
          await run(
            "gh",
            [
              "api",
              "--method",
              "POST",
              `repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews`,
              "--input",
              inputPath,
            ],
            repo.path,
          );
        } finally {
          await unlink(inputPath).catch(() => {});
        }
        await writeComments(projectId, number, []);
      }
      bb.log.info(
        `submitted ${action} review on ${repo.owner}/${repo.repo}#${number} with ${staged.length} line comments`,
      );
      return { ok: true as const, submittedComments: staged.length };
    },
    comments_list: async ({ projectId, number }) => ({
      comments: await readComments(projectId, number),
    }),
    comment_add: async ({ projectId, number, path, line, side, body, commitId }) => {
      const comment: StagedComment = {
        id: randomUUID().slice(0, 8),
        path,
        line,
        side,
        body,
        commitId,
        createdAt: new Date().toISOString(),
      };
      const comments = await readComments(projectId, number);
      await writeComments(projectId, number, [...comments, comment]);
      return { comment };
    },
    comment_update: async ({ projectId, number, id, body }) => {
      const comments = await readComments(projectId, number);
      const comment = comments.find((candidate) => candidate.id === id);
      if (comment === undefined) {
        throw new Error("That staged comment no longer exists.");
      }
      comment.body = body;
      await writeComments(projectId, number, comments);
      return { comment };
    },
    comment_delete: async ({ projectId, number, id }) => {
      const comments = await readComments(projectId, number);
      const remaining = comments.filter((candidate) => candidate.id !== id);
      await writeComments(projectId, number, remaining);
      return { ok: true as const };
    },
  });

  bb.log.info("loaded");
}
