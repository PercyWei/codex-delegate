export type DiffLine = {
  kind: "meta" | "hunk" | "context" | "add" | "remove";
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type DiffFile = {
  oldPath: string | null;
  newPath: string | null;
  lines: DiffLine[];
  additions: number;
  deletions: number;
};

function decodePath(value: string, stripPrefix: boolean): string | null {
  const path = value.split("\t", 1)[0].replace(/^"(.*)"$/, (_, quoted: string) =>
    quoted.replace(/(?:\\[0-7]{3})+|\\./g, (escaped) => {
      if (/^\\[0-7]/.test(escaped)) {
        const bytes = escaped.slice(1).split("\\").map((octal) => parseInt(octal, 8));
        return new TextDecoder().decode(Uint8Array.from(bytes));
      }
      return ({ "\\a": "\x07", "\\t": "\t", "\\n": "\n", "\\r": "\r", "\\b": "\b", "\\f": "\f", "\\v": "\v" })[escaped] ?? escaped.slice(1);
    }),
  );
  return path === "/dev/null" ? null : stripPrefix ? path.replace(/^[ab]\//, "") : path;
}

export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();

  for (const line of lines) {
    if (line.startsWith("diff --git ") || !file) {
      file = { oldPath: null, newPath: null, lines: [], additions: 0, deletions: 0 };
      files.push(file);
      oldRemaining = newRemaining = 0;
      const paths = /^diff --git ("(?:\\.|[^"])*"|a\/.*?) ("(?:\\.|[^"])*"|b\/.*)$/.exec(line);
      if (paths) {
        file.oldPath = decodePath(paths[1], true);
        file.newPath = decodePath(paths[2], true);
      }
    }

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
      file.lines.push({ kind: "hunk", text: line });
    } else if (oldRemaining || newRemaining) {
      switch (line[0]) {
        case "+":
          file.lines.push({ kind: "add", text: line, newLine: newLine++ });
          file.additions += 1;
          newRemaining -= 1;
          continue;
        case "-":
          file.lines.push({ kind: "remove", text: line, oldLine: oldLine++ });
          file.deletions += 1;
          oldRemaining -= 1;
          continue;
        case " ":
          file.lines.push({ kind: "context", text: line, oldLine: oldLine++, newLine: newLine++ });
          oldRemaining -= 1;
          newRemaining -= 1;
          continue;
      }
      file.lines.push({ kind: "meta", text: line });
    } else {
      if (line.startsWith("--- ")) file.oldPath = decodePath(line.slice(4), true);
      if (line.startsWith("+++ ")) file.newPath = decodePath(line.slice(4), true);
      if (line.startsWith("rename from ")) file.oldPath = decodePath(line.slice(12), false);
      if (line.startsWith("rename to ")) file.newPath = decodePath(line.slice(10), false);
      file.lines.push({ kind: "meta", text: line });
    }
  }

  return files;
}
