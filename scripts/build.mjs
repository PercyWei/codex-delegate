import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const dist = join(root, "plugin", "dist");
const common = { absWorkingDir: root, bundle: true, write: false, legalComments: "none", metafile: true };

async function buildNode(entryPoint) {
  const result = await build({
    ...common,
    entryPoints: [entryPoint],
    platform: "node",
    target: "node24",
    format: "esm",
    banner: {
      js: 'import {createRequire} from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  for (const output of Object.values(result.metafile.outputs)) {
    for (const dependency of output.imports) {
      assert(isBuiltin(dependency.path), `Unbundled dependency in ${entryPoint}: ${dependency.path}`);
    }
  }
  assert.equal(result.outputFiles.length, 1);
  return result.outputFiles[0].contents;
}

const [server, runner, browser, css, template] = await Promise.all([
  buildNode("src/server/mcp-server.ts"),
  buildNode("src/runner/codex-run.ts"),
  build({
    ...common,
    entryPoints: ["src/ui/app.ts"],
    platform: "browser",
    target: "es2023",
    format: "iife",
    minify: true,
  }),
  readFile(join(root, "src/ui/styles.css"), "utf8"),
  readFile(join(root, "src/ui/index.html"), "utf8"),
]);

const styles = css.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
assert.equal(browser.outputFiles.length, 1);
assert(Object.values(browser.metafile.outputs).every(output => output.imports.length === 0),
  "The monitor script must have no external imports");
const script = browser.outputFiles[0].text;
assert(!/<\/script\b/i.test(script), "The bundle must fit inside a script element");
assert(!/<\/style\b/i.test(styles), "The stylesheet must fit inside a style element");

const cspHash = (content) => `'sha256-${createHash("sha256").update(content).digest("base64")}'`;
const policy = `default-src 'none'; script-src ${cspHash(script)}; style-src ${cspHash(styles)}`;
let html = template;
for (const [slot, content] of [
  ["<!-- INLINE_CSP -->", `<meta http-equiv="Content-Security-Policy" content="${policy}">`],
  ["/* INLINE_STYLES */", styles],
  ["/* INLINE_SCRIPT */", script],
]) {
  assert.equal(html.split(slot).length, 2, `Expected exactly one HTML slot: ${slot}`);
  html = html.replace(slot, () => content);
}
assert(Buffer.byteLength(html) < 2 * 1024 * 1024, "monitor.html must be under 2 MiB");

await mkdir(dist, { recursive: true });
await Promise.all([
  writeFile(join(dist, "mcp-server.mjs"), server),
  writeFile(join(dist, "codex-run.mjs"), runner),
  writeFile(join(dist, "monitor.html"), html),
]);
