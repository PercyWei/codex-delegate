import assert from "node:assert/strict";
import test from "node:test";
import { parseDiff } from "../src/ui/diff.ts";

test("unified diff tracks independent old and new line numbers through multiple hunks", () => {
  const [file] = parseDiff([
    "diff --git a/my file.ts b/my file.ts",
    "--- a/my file.ts\t",
    "+++ b/my file.ts\t",
    "@@ -3,2 +5,3 @@",
    " unchanged",
    "--- looks like a file header",
    "+++ looks like a file header",
    "+extra",
    "@@ -15 +17 @@",
    "-previous",
    "+replacement",
    "\\ No newline at end of file",
  ].join("\n"));
  assert.equal(file.oldPath, "my file.ts");
  assert.equal(file.newPath, "my file.ts");
  assert.equal(file.additions, 3);
  assert.equal(file.deletions, 2);
  assert.deepEqual(file.lines.slice(3).map(({ kind, oldLine, newLine }) => [kind, oldLine, newLine]), [
    ["hunk", undefined, undefined],
    ["context", 3, 5],
    ["remove", 4, undefined],
    ["add", undefined, 6],
    ["add", undefined, 7],
    ["hunk", undefined, undefined],
    ["remove", 15, undefined],
    ["add", undefined, 17],
    ["meta", undefined, undefined],
  ]);
});

test("unified diff handles Git's UTF-8 paths, added and deleted files, and rename metadata", () => {
  const diff = String.raw`diff --git "a/\345\221\250.tsv" "b/\345\221\250.tsv"
new file mode 100644
--- /dev/null
+++ "b/\345\221\250.tsv"
@@ -0,0 +1 @@
+sample
diff --git a/old b/old
deleted file mode 100644
--- a/old
+++ /dev/null
@@ -1 +0,0 @@
-sample
diff --git a/old name b/new name
similarity index 100%
rename from old name
rename to new name
`;
  assert.deepEqual(parseDiff(diff).map(({ oldPath, newPath, additions, deletions }) => [oldPath, newPath, additions, deletions]), [
    [null, "周.tsv", 1, 0],
    ["old", null, 0, 1],
    ["old name", "new name", 0, 0],
  ]);
  assert.deepEqual(parseDiff(""), []);
});
