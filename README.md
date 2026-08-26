# bb-plugin-github-review

A GitHub pull-request browser and review workspace for bb, backed by the `gh`
CLI.

## What it does

- **PR list** — a "GitHub PRs" panel in the sidebar lists open pull requests
  for any bb project whose repository has a GitHub remote, with two filters:
  **Open** (all open PRs) and **Needs my review** (open PRs where your review
  is requested).
- **PR review view** — click a PR to see its description, checks, review
  decision, and per-file diffs rendered with bb's native diff viewer.
- **Review workspace** — "Start review workspace" creates a dedicated git
  worktree (sibling of the repo: `<repo>-pr-<n>`, branch `review/pr-<n>`) with
  the PR head checked out, and spawns a bb agent thread running in it. The
  chat sits beside the diff, so you can ask the agent to trace call sites, run
  builds, or test the branch while you review — it works on the real code,
  not just the patch. Fork PRs work too (the head is fetched via
  `refs/pull/<n>/head`).

- **Submitting reviews** — the vscode.dev-style flow. Hover any diff line and
  click the `+` gutter button to stage a comment; edit or delete staged
  comments inline. Diffs are syntax-highlighted and light/dark aware (the
  plugin renders Pierre's diff component — the same engine bb's own viewer
  uses — directly, so the gutter is always live with no mode switch). Staged
  comments persist server-side until submitted. "Submit review" then posts
  everything as one GitHub review — verdict (Comment / Approve / Request
  changes), summary body, and all staged line comments — pinned to the commit
  they were written against, so a PR update in between marks them outdated
  instead of misplacing them.

- **Existing discussion** — published inline review threads (yours and other
  reviewers') render read-only on their diff lines, with author and time;
  comments GitHub marks outdated are collected in a per-file strip. If GitHub
  holds a pending (draft) review of yours, a banner offers to import its line
  comments into the staged set and discard the GitHub draft — avoiding
  GitHub's one-pending-review-per-user conflict at submit time.

Re-opening a PR reconnects to its existing workspace and thread; if the
thread was deleted or the worktree removed, starting again recreates them.

## Requirements

- `gh` installed and authenticated (`gh auth login`) on the machine running
  the bb server.
- The bb project's source path must be a local clone with a `github.com`
  `origin` remote.

## Settings

- **Review worktree root** — where review worktrees are created. Empty
  (default) puts each next to its repo; set a directory to collect them in
  one place.

## Cleaning up a review

The plugin never deletes worktrees itself. When you're done:

```sh
git -C <repo> worktree remove <repo>-pr-<n>
git -C <repo> branch -D review/pr-<n>
```

## Development

```sh
npm install
npx vitest run        # unit tests for lib/github.ts
npx tsc --noEmit      # typecheck
bb plugin dev         # rebuild + reload on save
```
