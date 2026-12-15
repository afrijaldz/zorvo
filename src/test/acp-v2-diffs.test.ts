import { describe, expect, it } from "vitest";
import { toDetails } from "../lib/acp-events";
import { applyAcpV2Update } from "../lib/acp-v2-events";
import type { AcpReducerContext } from "../lib/acp-events";

const ctx = (): AcpReducerContext => ({ sessionId: "s-1", now: 1, createId: (p) => `${p}-1` });

const patch = (text: string, format = "git_patch") => ({ format, text });

describe("ACP v2 structured diffs", () => {
  it("renders git_patch text into file rows with counts", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [{ operation: "modify", path: "/repo/src/app.ts", fileType: "text" }],
        patch: patch(
          [
            "diff --git /repo/src/app.ts /repo/src/app.ts",
            "--- /repo/src/app.ts",
            "+++ /repo/src/app.ts",
            "@@ -1,3 +1,3 @@",
            " keep",
            "-const a = 1;",
            "+const a = 2;",
            " tail",
            "",
          ].join("\n"),
        ),
      },
    ]);
    expect(details).toEqual([
      {
        kind: "diff",
        path: "/repo/src/app.ts",
        isNewFile: false,
        fileType: "text",
        rows: [
          { kind: "context", text: "keep" },
          { kind: "removed", text: "const a = 1;" },
          { kind: "added", text: "const a = 2;" },
          { kind: "context", text: "tail" },
        ],
        operation: "modify",
      },
    ]);
  });

  it("builds one file row per change across a multi-file patch with add, delete and move", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [
          { operation: "add", path: "/repo/new.ts", fileType: "text" },
          { operation: "delete", path: "/repo/old.ts", fileType: "text" },
          { operation: "move", oldPath: "/repo/a.ts", path: "/repo/b.ts" },
          { operation: "modify", path: "/repo/icon.png", fileType: "binary", mimeType: "image/png" },
        ],
        patch: patch(
          [
            "diff --git /repo/new.ts /repo/new.ts",
            "new file mode 100644",
            "--- /dev/null",
            "+++ /repo/new.ts",
            "@@ -0,0 +1,2 @@",
            "+export const a = 1;",
            "+export const b = 2;",
            "diff --git /repo/old.ts /repo/old.ts",
            "deleted file mode 100644",
            "--- /repo/old.ts",
            "+++ /dev/null",
            "@@ -1,1 +0,0 @@",
            "-gone",
            "diff --git /repo/a.ts /repo/b.ts",
            "similarity index 100%",
            "rename from /repo/a.ts",
            "rename to /repo/b.ts",
          ].join("\n"),
        ),
      },
    ]);
    expect(details).toEqual([
      {
        kind: "diff",
        path: "/repo/new.ts",
        isNewFile: true,
        rows: [
          { kind: "added", text: "export const a = 1;" },
          { kind: "added", text: "export const b = 2;" },
        ],
        operation: "add",
        fileType: "text",
      },
      {
        kind: "diff",
        path: "/repo/old.ts",
        isNewFile: false,
        rows: [{ kind: "removed", text: "gone" }],
        operation: "delete",
        fileType: "text",
      },
      {
        kind: "changed",
        path: "/repo/b.ts",
        oldPath: "/repo/a.ts",
        operation: "move",
      },
      { kind: "changed", path: "/repo/icon.png", operation: "modify", fileType: "binary" },
    ]);
  });

  it("builds file rows from changes when the patch is omitted, null or unknown", () => {
    for (const patchValue of [undefined, null, patch("ignored", "_custom")]) {
      const details = toDetails([
        {
          type: "diff",
          changes: [
            { operation: "modify", path: "/repo/a.ts", fileType: "text" },
            { operation: "add", path: "/repo/new.ts" },
            { operation: "copy", oldPath: "/repo/a.ts", path: "/repo/copy.ts" },
            { operation: "delete", path: "/repo/gone.bin", fileType: "binary" },
          ],
          ...(patchValue === undefined ? {} : { patch: patchValue }),
        },
      ]);
      expect(details).toEqual([
        { kind: "changed", path: "/repo/a.ts", operation: "modify", fileType: "text" },
        { kind: "changed", path: "/repo/new.ts", isNewFile: true, operation: "add" },
        { kind: "changed", path: "/repo/copy.ts", oldPath: "/repo/a.ts", operation: "copy" },
        { kind: "changed", path: "/repo/gone.bin", operation: "delete", fileType: "binary" },
      ]);
    }
  });

  it("keeps changes that the patch does not cover and ignores paths the changes do not name", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [
          { operation: "modify", path: "/repo/covered.ts" },
          { operation: "modify", path: "/repo/uncovered.ts" },
        ],
        patch: patch(
          [
            "diff --git /repo/covered.ts /repo/covered.ts",
            "--- /repo/covered.ts",
            "+++ /repo/covered.ts",
            "@@ -1 +1 @@",
            "-a",
            "+b",
            "diff --git /repo/extra.ts /repo/extra.ts",
            "--- /repo/extra.ts",
            "+++ /repo/extra.ts",
            "@@ -1 +1 @@",
            "-x",
            "+y",
          ].join("\n"),
        ),
      },
    ]);
    expect(details?.map((d) => [d.kind, d.kind === "text" ? undefined : d.path])).toEqual([
      ["diff", "/repo/covered.ts"],
      ["changed", "/repo/uncovered.ts"],
    ]);
  });

  it("reads paths with spaces (tab-suffixed) and git-quoted paths", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [
          { operation: "modify", path: "/repo/my file.ts" },
          { operation: "modify", path: "/repo/café.ts" },
        ],
        patch: patch(
          [
            "diff --git /repo/my file.ts /repo/my file.ts",
            "--- /repo/my file.ts\t",
            "+++ /repo/my file.ts\t",
            "@@ -1 +1 @@",
            "-a",
            "+b",
            'diff --git "/repo/caf\\303\\251.ts" "/repo/caf\\303\\251.ts"',
            '--- "/repo/caf\\303\\251.ts"',
            '+++ "/repo/caf\\303\\251.ts"',
            "@@ -1 +1 @@",
            "-c",
            "+d",
          ].join("\n"),
        ),
      },
    ]);
    expect(details?.map((d) => [d.kind, d.kind === "text" ? undefined : d.path])).toEqual([
      ["diff", "/repo/my file.ts"],
      ["diff", "/repo/café.ts"],
    ]);
  });

  it("folds a range of unchanged lines between hunks and ignores a no-newline marker", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [{ operation: "modify", path: "/repo/a.ts" }],
        patch: patch(
          [
            "diff --git /repo/a.ts /repo/a.ts",
            "--- /repo/a.ts",
            "+++ /repo/a.ts",
            "@@ -1,2 +1,2 @@",
            " one",
            "-two",
            "+TWO",
            "@@ -10,2 +10,2 @@",
            " ten",
            "-eleven",
            "+ELEVEN",
            "\\ No newline at end of file",
            "",
          ].join("\n"),
        ),
      },
    ]);
    const detail = details?.[0];
    expect(detail?.kind).toBe("diff");
    if (detail?.kind !== "diff") return;
    expect(detail.rows).toEqual([
      { kind: "context", text: "one" },
      { kind: "removed", text: "two" },
      { kind: "added", text: "TWO" },
      { kind: "skipped", text: "7 unchanged lines" },
      { kind: "context", text: "ten" },
      { kind: "removed", text: "eleven" },
      { kind: "added", text: "ELEVEN" },
    ]);
  });

  it("falls back to file rows for an oversized patch and ignores malformed changes", () => {
    const huge = patch("x".repeat(200_001));
    const details = toDetails([
      {
        type: "diff",
        changes: [
          { operation: "modify", path: "/repo/big.ts" },
          { operation: "modify" },
          { path: "/repo/no-op" },
          null,
        ],
        patch: huge,
      },
      { type: "diff", changes: "nope" },
    ]);
    expect(details).toEqual([
      { kind: "changed", path: "/repo/big.ts", operation: "modify" },
      { kind: "changed", path: "/repo/no-op" },
    ]);
  });

  it("counts v2 diffs for permission cards through the same reader", () => {
    const c = ctx();
    const messages = applyAcpV2Update(
      [],
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "t-1",
        title: "Edit app.ts",
        kind: "edit",
        content: [
          {
            type: "diff",
            changes: [{ operation: "modify", path: "/repo/app.ts" }],
            patch: patch(
              [
                "diff --git /repo/app.ts /repo/app.ts",
                "--- /repo/app.ts",
                "+++ /repo/app.ts",
                "@@ -1 +1,2 @@",
                "-old",
                "+new",
                "+more",
              ].join("\n"),
            ),
          },
        ],
      },
      c,
    );
    expect(messages[0].tools?.[0].details).toMatchObject([
      { kind: "diff", path: "/repo/app.ts", rows: expect.any(Array) },
    ]);
  });
});

describe("ACP v2 diff path matching fallbacks", () => {
  it("matches conventional a/ and b/ prefixed git patches to absolute changes", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [{ operation: "modify", path: "/repo/src/app.ts" }],
        patch: patch(
          [
            "diff --git a/src/app.ts b/src/app.ts",
            "--- a/src/app.ts",
            "+++ b/src/app.ts",
            "@@ -1 +1 @@",
            "-old",
            "+new",
          ].join("\n"),
        ),
      },
    ]);
    expect(details).toMatchObject([
      {
        kind: "diff",
        path: "/repo/src/app.ts",
        rows: [
          { kind: "removed", text: "old" },
          { kind: "added", text: "new" },
        ],
      },
    ]);
  });

  it("keeps a trailing space in an unquoted path before a tab suffix", () => {
    const details = toDetails([
      {
        type: "diff",
        changes: [{ operation: "modify", path: "/repo/trail " }],
        patch: patch(
          [
            "diff --git /repo/trail  /repo/trail ",
            "--- /repo/trail \t",
            "+++ /repo/trail \t",
            "@@ -1 +1 @@",
            "-a",
            "+b",
          ].join("\n"),
        ),
      },
    ]);
    expect(details?.[0]).toMatchObject({ kind: "diff", path: "/repo/trail " });
  });
});
