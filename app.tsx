// bb-plugin-github-review — frontend entry.
//
// One nav panel, two views routed by subPath:
//   ""                         → PR list (repo picker + Open / Needs my review)
//   "pr/<projectId>/<number>"  → PR review: diff on the left, agent chat right
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  Markdown,
  ThreadChat,
  UrlLink,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { PatchDiff, type DiffLineAnnotation } from "@pierre/diffs/react";
import { toast } from "sonner";
import type {
  rpcContract,
  DiscussionComment,
  PrDetail,
  PrFile,
  PrSummary,
  Repo,
  Review,
  StagedComment,
} from "./server";
import type { ReviewAction } from "./lib/github";
import {
  fromPierreSide,
  normalizePatch,
  toPierreSide,
  type CommentSide,
} from "./lib/patch";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type PrFilter = "open" | "review-requested";

const PANEL_PATH = "github";
const REPO_STORAGE_KEY = "github-review:selected-repo";

/** "3h ago" style timestamps for PR rows. */
function relativeTime(iso: string): string {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function ReviewDecisionBadge({ decision }: { decision: string | null }) {
  if (decision === null) return null;
  const styles: Record<string, { label: string; className: string }> = {
    APPROVED: { label: "Approved", className: "text-green-600 dark:text-green-400" },
    CHANGES_REQUESTED: { label: "Changes requested", className: "text-destructive" },
    REVIEW_REQUIRED: { label: "Review required", className: "text-amber-600 dark:text-amber-400" },
  };
  const style = styles[decision];
  if (style === undefined) return null;
  return (
    <span className={cn("shrink-0 text-xs font-medium", style.className)}>
      {style.label}
    </span>
  );
}

function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="shrink-0 font-mono text-xs">
      <span className="text-green-600 dark:text-green-400">+{additions}</span>{" "}
      <span className="text-destructive">-{deletions}</span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// PR list view
// ---------------------------------------------------------------------------

function PrRow({ pr, onOpen }: { pr: PrSummary; onOpen: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-accent/50"
      >
        <Icon
          name={pr.isDraft ? "GitPullRequestDraft" : "GitPullRequest"}
          className={cn(
            "size-4 shrink-0",
            pr.isDraft ? "text-muted-foreground" : "text-green-600 dark:text-green-400",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{pr.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            #{pr.number} by {pr.author} · {pr.headRefName} → {pr.baseRefName} ·{" "}
            {relativeTime(pr.updatedAt)}
          </span>
        </span>
        <ReviewDecisionBadge decision={pr.reviewDecision} />
        <DiffStat additions={pr.additions} deletions={pr.deletions} />
      </button>
    </li>
  );
}

function PrListView({ rpc }: { rpc: Rpc }) {
  const navigate = useBbNavigate();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [selected, setSelected] = useState<string | null>(() =>
    typeof window === "undefined" ? null : window.localStorage.getItem(REPO_STORAGE_KEY),
  );
  const [filter, setFilter] = useState<PrFilter>("open");
  const [prs, setPrs] = useState<PrSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    rpc.call("repos_list").then(({ repos: next }) => {
      setRepos(next);
      setSelected((current) =>
        current !== null && next.some((repo) => repo.projectId === current)
          ? current
          : (next[0]?.projectId ?? null),
      );
    }, (cause) => setError(errorMessage(cause)));
  }, [rpc]);

  const refetch = useCallback(() => {
    if (selected === null) return;
    setLoading(true);
    rpc.call("prs_list", { projectId: selected, filter }).then(
      ({ prs: next }) => {
        setPrs(next);
        setError(null);
        setLoading(false);
      },
      (cause) => {
        setError(errorMessage(cause));
        setLoading(false);
      },
    );
  }, [rpc, selected, filter]);

  useEffect(() => {
    setPrs(null);
    refetch();
  }, [refetch]);

  const selectRepo = (projectId: string) => {
    setSelected(projectId);
    window.localStorage.setItem(REPO_STORAGE_KEY, projectId);
  };

  const repo = repos?.find((candidate) => candidate.projectId === selected) ?? null;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selected ?? ""}
            onChange={(event) => selectRepo(event.target.value)}
            aria-label="Repository"
            className="h-8 rounded-md border border-border bg-background px-2 text-sm"
          >
            {repos === null ? (
              <option value="">Loading repositories…</option>
            ) : repos.length === 0 ? (
              <option value="">No GitHub repositories found</option>
            ) : (
              repos.map((candidate) => (
                <option key={candidate.projectId} value={candidate.projectId}>
                  {candidate.owner}/{candidate.repo}
                </option>
              ))
            )}
          </select>
          <div className="flex overflow-hidden rounded-md border border-border" role="tablist">
            {(
              [
                ["open", "Open"],
                ["review-requested", "Needs my review"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={filter === value}
                onClick={() => setFilter(value)}
                className={cn(
                  "px-3 py-1.5 text-sm",
                  filter === value
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto size-8 text-muted-foreground hover:text-foreground"
            aria-label="Refresh pull requests"
            onClick={refetch}
          >
            <Icon
              name="ArrowReloadHorizontal"
              className={cn("size-4", loading && "animate-spin")}
            />
          </Button>
        </div>

        {error !== null ? (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="mt-4">
          {repos !== null && repos.length === 0 ? (
            <EmptyState>
              None of your bb projects points at a local GitHub repository.
            </EmptyState>
          ) : prs === null ? (
            <EmptyState>Loading pull requests…</EmptyState>
          ) : prs.length === 0 ? (
            <EmptyState>
              {filter === "review-requested"
                ? "No open pull requests are waiting on your review."
                : "No open pull requests."}
            </EmptyState>
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
              {prs.map((pr) => (
                <PrRow
                  key={pr.number}
                  pr={pr}
                  onOpen={() =>
                    repo !== null &&
                    navigate.toPluginPanel(PANEL_PATH, {
                      subPath: `pr/${repo.projectId}/${pr.number}`,
                    })
                  }
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// PR review view
// ---------------------------------------------------------------------------

const MAX_RENDERED_PATCH_BYTES = 120_000;

function CommentEditor({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial: string;
  submitLabel: string;
  onSubmit: (body: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [body, setBody] = useState(initial);
  const [pending, setPending] = useState(false);
  const submit = async () => {
    if (body.trim() === "" || pending) return;
    setPending(true);
    try {
      await onSubmit(body);
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="mx-2 my-1.5 rounded-md border border-border bg-background p-2 font-sans">
      <textarea
        value={body}
        onChange={(event) => setBody(event.target.value)}
        placeholder="Leave a comment on this line"
        aria-label="Line comment"
        rows={3}
        autoFocus
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            void submit();
          } else if (event.key === "Escape") {
            onCancel();
          }
        }}
        className="w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <div className="mt-1.5 flex justify-end gap-2">
        <Button variant="ghost" size="sm" className="h-7" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          className="h-7"
          onClick={() => void submit()}
          disabled={pending || body.trim() === ""}
        >
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

function StagedCommentCard({
  comment,
  onUpdate,
  onDelete,
}: {
  comment: StagedComment;
  onUpdate: (body: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <CommentEditor
        initial={comment.body}
        submitLabel="Save"
        onSubmit={async (body) => {
          await onUpdate(body);
          setEditing(false);
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }
  return (
    <div className="mx-2 my-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 font-sans">
      <div className="flex items-start gap-2">
        <Icon
          name="MessageSquare"
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
        />
        <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm">{comment.body}</p>
        <span className="shrink-0 text-[10px] uppercase text-muted-foreground">
          pending
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="Edit staged comment"
          onClick={() => setEditing(true)}
        >
          <Icon name="Edit" className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
          aria-label="Delete staged comment"
          onClick={() => void onDelete()}
        >
          <Icon name="Trash2" className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

/** A published (read-only) review comment from GitHub. */
function DiscussionCard({ comment }: { comment: DiscussionComment }) {
  return (
    <div
      className={cn(
        "mx-2 my-1.5 rounded-md border border-border bg-card px-3 py-2 font-sans",
        comment.inReplyTo !== null && "ml-8",
      )}
    >
      <div className="flex items-baseline gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{comment.author}</span>
        <span>{relativeTime(comment.createdAt)}</span>
        {comment.outdated ? (
          <span className="rounded-sm bg-muted px-1 uppercase tracking-wide">
            outdated
          </span>
        ) : null}
      </div>
      <div className="mt-1 text-sm">
        <Markdown content={comment.body} />
      </div>
    </div>
  );
}

interface CommentAnchor {
  side: CommentSide;
  line: number;
}

/**
 * The commentable diff: Pierre's own PatchDiff (the renderer bb's diff viewer
 * wraps, runtime-shimmed so it costs nothing to import) with syntax
 * highlighting, a hover "+" gutter to stage a comment on any line, and staged
 * comments rendered inline as line annotations.
 */
function CommentableDiff({
  patch,
  path,
  previousPath,
  status,
  comments,
  discussions,
  onAdd,
  onUpdate,
  onDelete,
}: {
  patch: string;
  path: string;
  previousPath: string | null;
  status: string;
  comments: StagedComment[];
  discussions: DiscussionComment[];
  onAdd: (line: number, side: CommentSide, body: string) => Promise<void>;
  onUpdate: (id: string, body: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [active, setActive] = useState<CommentAnchor | null>(null);
  const normalized = useMemo(
    () => normalizePatch(path, previousPath, status, patch),
    [path, previousPath, status, patch],
  );

  // One annotation per commented (or editing) line+side; the annotation node
  // renders that anchor's published threads, staged comments, and editor.
  const annotations = useMemo(() => {
    const anchors = new Map<string, CommentAnchor>();
    for (const discussion of discussions) {
      if (discussion.line === null) continue;
      anchors.set(`${discussion.side}:${discussion.line}`, {
        side: discussion.side,
        line: discussion.line,
      });
    }
    for (const comment of comments) {
      anchors.set(`${comment.side}:${comment.line}`, {
        side: comment.side,
        line: comment.line,
      });
    }
    if (active !== null) anchors.set(`${active.side}:${active.line}`, active);
    return [...anchors.values()].map(
      (anchor): DiffLineAnnotation<CommentAnchor> => ({
        side: toPierreSide(anchor.side),
        lineNumber: anchor.line,
        metadata: anchor,
      }),
    );
  }, [comments, discussions, active]);

  // Pierre allows exactly one gutter utility API: we use renderGutterUtility
  // (the node resolves the hovered line itself on click), so options must NOT
  // also set onGutterUtilityClick.
  const options = useMemo(
    () => ({
      disableFileHeader: true,
      themeType: "system" as const,
      lineHoverHighlight: "line" as const,
      enableGutterUtility: true,
    }),
    [],
  );

  return (
    <PatchDiff<CommentAnchor>
      patch={normalized}
      options={options}
      lineAnnotations={annotations}
      renderGutterUtility={(getHoveredLine) => (
        <button
          type="button"
          aria-label="Comment on this line"
          onClick={() => {
            const hovered = getHoveredLine();
            if (hovered === undefined) return;
            setActive({
              side: fromPierreSide(hovered.side),
              line: hovered.lineNumber,
            });
          }}
          className="flex size-[18px] cursor-pointer items-center justify-center rounded-sm bg-primary text-xs font-bold leading-none text-primary-foreground shadow-sm"
        >
          +
        </button>
      )}
      renderAnnotation={(annotation) => {
        const anchor = annotation.metadata;
        const anchorDiscussions = discussions
          .filter(
            (discussion) =>
              discussion.side === anchor.side && discussion.line === anchor.line,
          )
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const anchorComments = comments.filter(
          (comment) => comment.side === anchor.side && comment.line === anchor.line,
        );
        const isActive =
          active !== null && active.side === anchor.side && active.line === anchor.line;
        return (
          <div className="font-sans text-foreground">
            {anchorDiscussions.map((discussion) => (
              <DiscussionCard key={discussion.id} comment={discussion} />
            ))}
            {anchorComments.map((comment) => (
              <StagedCommentCard
                key={comment.id}
                comment={comment}
                onUpdate={(body) => onUpdate(comment.id, body)}
                onDelete={() => onDelete(comment.id)}
              />
            ))}
            {isActive ? (
              <CommentEditor
                initial=""
                submitLabel="Add comment"
                onSubmit={async (body) => {
                  await onAdd(anchor.line, anchor.side, body);
                  setActive(null);
                }}
                onCancel={() => setActive(null)}
              />
            ) : null}
          </div>
        );
      }}
    />
  );
}

/** Split a file path into a truncatable directory part and its basename. */
function splitPath(path: string): { dir: string; base: string } {
  const slash = path.lastIndexOf("/");
  return slash === -1
    ? { dir: "", base: path }
    : { dir: path.slice(0, slash + 1), base: path.slice(slash + 1) };
}

function FileDiffCard({
  file,
  defaultOpen,
  comments,
  discussions,
  onAdd,
  onUpdate,
  onDelete,
}: {
  file: PrFile;
  defaultOpen: boolean;
  comments: StagedComment[];
  discussions: DiscussionComment[];
  onAdd: (path: string, line: number, side: CommentSide, body: string) => Promise<void>;
  onUpdate: (id: string, body: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(
    defaultOpen || comments.length > 0 || discussions.length > 0,
  );
  const [showOutdated, setShowOutdated] = useState(false);
  const tooLarge = file.patch !== null && file.patch.length > MAX_RENDERED_PATCH_BYTES;
  const { dir, base } = splitPath(file.path);
  const lineDiscussions = discussions.filter((comment) => !comment.outdated);
  const outdated = discussions.filter((comment) => comment.outdated);
  return (
    <div className="rounded-lg border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className={cn(
          "sticky top-0 z-10 flex w-full items-center gap-2 rounded-t-lg bg-card px-3 py-2 text-left hover:bg-accent/50",
          open ? "border-b border-border" : "rounded-b-lg",
        )}
      >
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          className="size-4 shrink-0 text-muted-foreground"
        />
        <span
          className="flex min-w-0 flex-1 font-mono text-xs"
          title={file.previousPath !== null ? `${file.previousPath} → ${file.path}` : file.path}
        >
          {file.previousPath !== null ? (
            <span className="min-w-0 truncate">{file.previousPath} → </span>
          ) : null}
          <span className="min-w-0 truncate text-muted-foreground">{dir}</span>
          <span className="shrink-0">{base}</span>
        </span>
        {discussions.length > 0 ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Icon name="MessageSquare" className="size-3.5" />
            {discussions.length}
          </span>
        ) : null}
        {comments.length > 0 ? (
          <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-xs font-medium text-primary">
            {comments.length}
          </span>
        ) : null}
        {file.status !== "modified" ? (
          <span className="shrink-0 text-xs text-muted-foreground">{file.status}</span>
        ) : null}
        <DiffStat additions={file.additions} deletions={file.deletions} />
      </button>
      {open ? (
        file.patch === null ? (
          <p className="rounded-b-lg px-3 py-2 text-xs text-muted-foreground">
            No text diff for this file (binary or too large). Ask the review agent — it
            has the full checkout.
          </p>
        ) : tooLarge ? (
          <p className="rounded-b-lg px-3 py-2 text-xs text-muted-foreground">
            Diff omitted here ({Math.round(file.patch.length / 1024)} KB). Ask the review
            agent — it has the full checkout.
          </p>
        ) : (
          <div className="overflow-hidden rounded-b-lg">
            {outdated.length > 0 ? (
              <div className="border-b border-border">
                <button
                  type="button"
                  onClick={() => setShowOutdated((current) => !current)}
                  aria-expanded={showOutdated}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent/50"
                >
                  <Icon
                    name={showOutdated ? "ChevronDown" : "ChevronRight"}
                    className="size-3.5 shrink-0"
                  />
                  {outdated.length} outdated{" "}
                  {outdated.length === 1 ? "comment" : "comments"} (on earlier
                  versions of this file)
                </button>
                {showOutdated
                  ? outdated
                      .slice()
                      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
                      .map((comment) => (
                        <DiscussionCard key={comment.id} comment={comment} />
                      ))
                  : null}
              </div>
            ) : null}
            <CommentableDiff
              patch={file.patch}
              path={file.path}
              previousPath={file.previousPath}
              status={file.status}
              comments={comments}
              discussions={lineDiscussions}
              onAdd={(line, side, body) => onAdd(file.path, line, side, body)}
              onUpdate={onUpdate}
              onDelete={onDelete}
            />
          </div>
        )
      ) : null}
    </div>
  );
}

function ChecksLine({ pr }: { pr: PrDetail }) {
  if (pr.checks.total === 0) return null;
  const parts: string[] = [];
  if (pr.checks.success > 0) parts.push(`${pr.checks.success} passed`);
  if (pr.checks.failure > 0) parts.push(`${pr.checks.failure} failed`);
  if (pr.checks.pending > 0) parts.push(`${pr.checks.pending} pending`);
  return (
    <span
      className={cn(
        "text-xs",
        pr.checks.failure > 0
          ? "text-destructive"
          : pr.checks.pending > 0
            ? "text-amber-600 dark:text-amber-400"
            : "text-green-600 dark:text-green-400",
      )}
    >
      Checks: {parts.join(", ")}
    </span>
  );
}

function ReviewChatPane({
  rpc,
  projectId,
  prNumber,
}: {
  rpc: Rpc;
  projectId: string;
  prNumber: number;
}) {
  const navigate = useBbNavigate();
  const [review, setReview] = useState<Review | null | undefined>(undefined);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    rpc.call("review_get", { projectId, number: prNumber }).then(
      ({ review: existing }) => {
        if (!cancelled) setReview(existing);
      },
      (cause) => {
        if (!cancelled) {
          setReview(null);
          setError(errorMessage(cause));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, projectId, prNumber]);

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const { review: next } = await rpc.call("review_start", {
        projectId,
        number: prNumber,
      });
      setReview(next);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStarting(false);
    }
  };

  if (review === undefined) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Checking for a review workspace…
      </div>
    );
  }

  if (review === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <Icon name="Bot" className="size-8 text-muted-foreground" />
        <p className="text-sm text-muted-foreground">
          Start a review workspace: a dedicated git worktree with this PR checked out,
          plus an agent thread running in it. The agent reads the real code, traces call
          sites, and can build and test the branch while you review.
        </p>
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <Button onClick={() => void start()} disabled={starting}>
          {starting ? (
            <>
              <Icon name="Loading" className="size-4 animate-spin" />
              Creating worktree…
            </>
          ) : (
            <>
              <Icon name="Bot" className="size-4" />
              Start review workspace
            </>
          )}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <Icon name="GitBranch" className="size-3.5 shrink-0 text-muted-foreground" />
        <span
          className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
          title={review.worktreePath}
        >
          {review.worktreePath}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => navigate.toThread(review.threadId)}
        >
          Open thread
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <ThreadChat threadId={review.threadId} variant="compact" layout="contained" />
      </div>
    </div>
  );
}

const REVIEW_ACTIONS: readonly [ReviewAction, string][] = [
  ["comment", "Comment"],
  ["approve", "Approve"],
  ["request-changes", "Request changes"],
];

function SubmitReviewDialog({
  rpc,
  projectId,
  prNumber,
  stagedCount,
  onSubmitted,
}: {
  rpc: Rpc;
  projectId: string;
  prNumber: number;
  stagedCount: number;
  onSubmitted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<ReviewAction>("comment");
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needsBody = action !== "approve" && stagedCount === 0;
  const canSubmit = !pending && (!needsBody || body.trim() !== "");

  const submit = async () => {
    setPending(true);
    setError(null);
    try {
      await rpc.call("review_submit", { projectId, number: prNumber, action, body });
      toast.success(
        action === "approve"
          ? `Approved PR #${prNumber}`
          : action === "request-changes"
            ? `Requested changes on PR #${prNumber}`
            : `Commented on PR #${prNumber}`,
      );
      setOpen(false);
      setBody("");
      setAction("comment");
      onSubmitted();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="h-6 px-2 text-xs">
          <Icon name="Sent" className="size-3.5" />
          Submit review
          {stagedCount > 0 ? (
            <span className="rounded-full bg-primary/15 px-1.5 font-medium text-primary">
              {stagedCount}
            </span>
          ) : null}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Review PR #{prNumber}</DialogTitle>
          <DialogDescription>
            Posted to GitHub as your review, exactly as written here.
          </DialogDescription>
        </DialogHeader>
        <div
          className="flex w-fit overflow-hidden rounded-md border border-border"
          role="radiogroup"
          aria-label="Review verdict"
        >
          {REVIEW_ACTIONS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={action === value}
              onClick={() => setAction(value)}
              className={cn(
                "px-3 py-1.5 text-sm",
                action === value
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <textarea
          value={body}
          onChange={(event) => setBody(event.target.value)}
          placeholder={needsBody ? "What did you find?" : "Optional summary"}
          aria-label="Review body"
          rows={5}
          className="w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
        {stagedCount > 0 ? (
          <p className="text-xs text-muted-foreground">
            Includes {stagedCount} staged line {stagedCount === 1 ? "comment" : "comments"}.
          </p>
        ) : null}
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button onClick={() => void submit()} disabled={!canSubmit}>
            {pending ? (
              <>
                <Icon name="Loading" className="size-4 animate-spin" />
                Submitting…
              </>
            ) : (
              REVIEW_ACTIONS.find(([value]) => value === action)?.[1]
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PrDetailView({
  rpc,
  projectId,
  prNumber,
}: {
  rpc: Rpc;
  projectId: string;
  prNumber: number;
}) {
  const navigate = useBbNavigate();
  const [data, setData] = useState<{
    pr: PrDetail;
    files: PrFile[];
    discussions: DiscussionComment[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [descriptionOpen, setDescriptionOpen] = useState(false);

  // Drop responses that arrive after a newer load (PR switch or refetch).
  const epochRef = useRef(0);
  const load = useCallback(() => {
    const epoch = ++epochRef.current;
    setError(null);
    rpc.call("pr_get", { projectId, number: prNumber }).then(
      (next) => {
        if (epochRef.current === epoch) setData(next);
      },
      (cause) => {
        if (epochRef.current === epoch) setError(errorMessage(cause));
      },
    );
  }, [rpc, projectId, prNumber]);

  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  const [staged, setStaged] = useState<StagedComment[]>([]);
  const loadComments = useCallback(() => {
    rpc.call("comments_list", { projectId, number: prNumber }).then(
      ({ comments }) => setStaged(comments),
      (cause) => toast.error(errorMessage(cause)),
    );
  }, [rpc, projectId, prNumber]);

  useEffect(() => {
    setStaged([]);
    loadComments();
  }, [loadComments]);

  const headRefOid = data?.pr.headRefOid ?? null;
  const addComment = useCallback(
    async (path: string, line: number, side: CommentSide, body: string) => {
      try {
        await rpc.call("comment_add", {
          projectId,
          number: prNumber,
          path,
          line,
          side,
          body,
          commitId: headRefOid,
        });
        loadComments();
      } catch (cause) {
        toast.error(errorMessage(cause));
        throw cause;
      }
    },
    [rpc, projectId, prNumber, headRefOid, loadComments],
  );
  const updateComment = useCallback(
    async (id: string, body: string) => {
      try {
        await rpc.call("comment_update", { projectId, number: prNumber, id, body });
        loadComments();
      } catch (cause) {
        toast.error(errorMessage(cause));
        throw cause;
      }
    },
    [rpc, projectId, prNumber, loadComments],
  );
  const deleteComment = useCallback(
    async (id: string) => {
      try {
        await rpc.call("comment_delete", { projectId, number: prNumber, id });
        loadComments();
      } catch (cause) {
        toast.error(errorMessage(cause));
      }
    },
    [rpc, projectId, prNumber, loadComments],
  );

  // GitHub-side pending (draft) review: offer to move it into staged comments.
  const [pending, setPending] = useState<{ reviewId: number; comments: number } | null>(
    null,
  );
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    setPending(null);
    let cancelled = false;
    rpc.call("pending_review_get", { projectId, number: prNumber }).then(
      ({ pending: next }) => {
        if (!cancelled) setPending(next);
      },
      () => {}, // detection is best-effort; the submit error still explains a collision
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, projectId, prNumber]);

  const importPending = async () => {
    setImporting(true);
    try {
      const { imported, draftDeleted } = await rpc.call("review_import_pending", {
        projectId,
        number: prNumber,
      });
      toast.success(
        `Imported ${imported} line ${imported === 1 ? "comment" : "comments"}${
          draftDeleted ? "" : " — the GitHub draft could not be deleted"
        }`,
      );
      setPending(null);
      loadComments();
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setImporting(false);
    }
  };

  const discussionsByPath = useMemo(() => {
    const map = new Map<string, DiscussionComment[]>();
    for (const comment of data?.discussions ?? []) {
      map.set(comment.path, [...(map.get(comment.path) ?? []), comment]);
    }
    return map;
  }, [data?.discussions]);

  const back = () => navigate.toPluginPanel(PANEL_PATH, { subPath: "" });

  return (
    <div className="flex h-full min-h-0">
      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="box-border w-full px-4 pb-4 pt-3 md:px-5">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-muted-foreground hover:text-foreground"
              onClick={back}
            >
              <Icon name="ChevronLeft" className="size-4" />
              Pull requests
            </Button>
          </div>

          {error !== null ? (
            <p role="alert" className="mt-4 text-sm text-destructive">
              {error}
            </p>
          ) : data === null ? (
            <div className="mt-4">
              <EmptyState>Loading pull request…</EmptyState>
            </div>
          ) : (
            <>
              <div className="mt-3">
                <h1 className="text-lg font-semibold leading-snug">
                  {data.pr.title}{" "}
                  <span className="font-normal text-muted-foreground">#{data.pr.number}</span>
                </h1>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>
                    {data.pr.isDraft ? "Draft · " : ""}
                    {data.pr.state.toLowerCase()} · {data.pr.author} wants to merge{" "}
                    <span className="font-mono">{data.pr.headRefName}</span> into{" "}
                    <span className="font-mono">{data.pr.baseRefName}</span>
                  </span>
                  <ReviewDecisionBadge decision={data.pr.reviewDecision} />
                  <ChecksLine pr={data.pr} />
                  <DiffStat additions={data.pr.additions} deletions={data.pr.deletions} />
                  <UrlLink
                    href={data.pr.url}
                    className="text-muted-foreground underline hover:text-foreground"
                  >
                    Open on GitHub
                  </UrlLink>
                  <SubmitReviewDialog
                    rpc={rpc}
                    projectId={projectId}
                    prNumber={prNumber}
                    stagedCount={staged.length}
                    onSubmitted={() => {
                      load();
                      loadComments();
                    }}
                  />
                </div>
              </div>

              {data.pr.body.trim() !== "" ? (
                <div className="mt-4 overflow-hidden rounded-lg border border-border bg-card">
                  <button
                    type="button"
                    onClick={() => setDescriptionOpen((current) => !current)}
                    aria-expanded={descriptionOpen}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/50"
                  >
                    <Icon
                      name={descriptionOpen ? "ChevronDown" : "ChevronRight"}
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="text-xs font-medium text-muted-foreground">
                      Description
                    </span>
                  </button>
                  {descriptionOpen ? (
                    <div className="border-t border-border px-4 py-3">
                      <Markdown content={data.pr.body} />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {pending !== null ? (
                <div className="mt-4 flex items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm">
                  <Icon name="Info" className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span className="min-w-0 flex-1">
                    {pending.comments > 0
                      ? `GitHub holds a pending review of yours with ${pending.comments} line ${pending.comments === 1 ? "comment" : "comments"}. Import moves it into staged comments here and discards the GitHub draft.`
                      : "GitHub holds an empty pending review draft of yours — it will block submitting from here until discarded."}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => void importPending()}
                    disabled={importing}
                  >
                    {importing ? (
                      <>
                        <Icon name="Loading" className="size-4 animate-spin" />
                        Importing…
                      </>
                    ) : pending.comments > 0 ? (
                      "Import"
                    ) : (
                      "Discard draft"
                    )}
                  </Button>
                </div>
              ) : null}

              <div className="mt-4 space-y-3">
                <p className="text-xs font-medium text-muted-foreground">
                  {data.files.length} changed {data.files.length === 1 ? "file" : "files"}
                </p>
                {data.files.map((file, index) => (
                  <FileDiffCard
                    key={file.path}
                    file={file}
                    defaultOpen={index < 15}
                    comments={staged.filter((comment) => comment.path === file.path)}
                    discussions={discussionsByPath.get(file.path) ?? []}
                    onAdd={addComment}
                    onUpdate={updateComment}
                    onDelete={deleteComment}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="hidden w-[26rem] shrink-0 border-l border-border lg:block">
        <ReviewChatPane rpc={rpc} projectId={projectId} prNumber={prNumber} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function GithubPanel({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const route = useMemo(() => {
    const match = subPath.match(/^pr\/([^/]+)\/(\d+)$/);
    if (match === null) return null;
    return { projectId: match[1]!, prNumber: Number(match[2]) };
  }, [subPath]);

  if (route !== null) {
    return <PrDetailView rpc={rpc} projectId={route.projectId} prNumber={route.prNumber} />;
  }
  return <PrListView rpc={rpc} />;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "github",
    title: "GitHub PRs",
    icon: "GitPullRequest",
    path: PANEL_PATH,
    component: GithubPanel,
  });
});
