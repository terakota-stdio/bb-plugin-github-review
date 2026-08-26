import { describe, expect, it } from "vitest";
import { fromPierreSide, normalizePatch, toPierreSide } from "./patch";

describe("side mapping", () => {
  it("round-trips both sides between GitHub and Pierre vocabulary", () => {
    expect(toPierreSide("LEFT")).toBe("deletions");
    expect(toPierreSide("RIGHT")).toBe("additions");
    expect(fromPierreSide("deletions")).toBe("LEFT");
    expect(fromPierreSide("additions")).toBe("RIGHT");
  });
});

describe("normalizePatch", () => {
  const hunks = "@@ -1 +1 @@\n-old\n+new";

  it("synthesizes a full header for a bare GitHub REST patch", () => {
    expect(normalizePatch("src/a.ts", null, "modified", hunks)).toBe(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        hunks,
      ].join("\n"),
    );
  });

  it("uses /dev/null for added and removed files", () => {
    expect(normalizePatch("a.ts", null, "added", hunks)).toContain("--- /dev/null");
    expect(normalizePatch("a.ts", null, "removed", hunks)).toContain("+++ /dev/null");
  });

  it("names both sides of a rename", () => {
    const patch = normalizePatch("new.ts", "old.ts", "renamed", hunks);
    expect(patch).toContain("diff --git a/old.ts b/new.ts");
    expect(patch).toContain("--- a/old.ts");
    expect(patch).toContain("+++ b/new.ts");
  });

  it("leaves an already-complete patch untouched", () => {
    const complete = `diff --git a/x b/x\n--- a/x\n+++ b/x\n${hunks}`;
    expect(normalizePatch("x", null, "modified", complete)).toBe(complete);
  });
});
