// Patch helpers for the commentable diff view. Browser-safe: no node
// imports — app.tsx bundles this module.

export type CommentSide = "LEFT" | "RIGHT";

/** Pierre's diff sides ↔ GitHub review-comment sides. */
export type PierreSide = "deletions" | "additions";

export function toPierreSide(side: CommentSide): PierreSide {
  return side === "LEFT" ? "deletions" : "additions";
}

export function fromPierreSide(side: PierreSide): CommentSide {
  return side === "deletions" ? "LEFT" : "RIGHT";
}

/**
 * GitHub's REST `patch` is bare hunks with no file header; Pierre's patch
 * parser wants a complete unified diff. Synthesize the header, honoring
 * adds/removes (/dev/null) and renames (previousPath).
 */
export function normalizePatch(
  path: string,
  previousPath: string | null,
  status: string,
  patch: string,
): string {
  if (patch.startsWith("diff --git") || patch.startsWith("--- ")) return patch;
  const oldPath = previousPath ?? path;
  const oldSide = status === "added" ? "/dev/null" : `a/${oldPath}`;
  const newSide = status === "removed" ? "/dev/null" : `b/${path}`;
  return [
    `diff --git a/${oldPath} b/${path}`,
    `--- ${oldSide}`,
    `+++ ${newSide}`,
    patch,
  ].join("\n");
}
