import { constants, copyFileSync, cpSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { target: { type: "string" } } });
if (values.target === "") throw new Error("--target requires a directory");

const source = realpathSync(join(import.meta.dirname, "../plugin"));
const target = resolve(values.target ?? join(homedir(), ".gemini", "config", "plugins", "codex-delegate"));
function checkTarget(dir) {
  if (dir === source || dir.startsWith(source + sep)) {
    throw new Error("Install target must be outside the source plugin directory");
  }
}
checkTarget(target);
for (const file of ["codex-run.mjs", "mcp-server.mjs", "monitor.html"]) {
  if (!statSync(join(source, "dist", file), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing dist/${file}. Run npm run build before installing.`);
  }
}

mkdirSync(target, { recursive: true });
checkTarget(realpathSync(target));
for (const entry of ["plugin.json", "mcp_config.json", "assets", "rules", "skills"]) {
  cpSync(join(source, entry), join(target, entry), { recursive: true });
}
const installedSkill = join(target, "skills", "codex-delegate", "SKILL.md");
const resolvedTarget = target.replaceAll("\\", "/");
writeFileSync(
  installedSkill,
  readFileSync(installedSkill, "utf8").replaceAll("~/.gemini/config/plugins/codex-delegate", resolvedTarget),
);
cpSync(join(import.meta.dirname, "../README.md"), join(target, "README.md"));
rmSync(join(target, "dist"), { recursive: true, force: true });
cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });

try {
  copyFileSync(join(source, "settings.default.json"), join(target, "settings.json"), constants.COPYFILE_EXCL);
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
console.log(`Installed codex-delegate in ${target}`);
