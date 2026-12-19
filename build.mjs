import { mkdir, copyFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

async function copyAssets(outDir) {
  for (const path of [
    "src/execution/terminal-pty.py",
    "src/http/diagnostics.css",
  ]) {
    await mkdir(`${outDir}/${dirname(path)}`, { recursive: true });
    await copyFile(path, `${outDir}/${path}`);
  }
}
if (process.argv.includes("--clean")) {
  await rm("dist", { recursive: true, force: true });
} else if (process.argv.includes("--prepare-tests")) {
  await rm(".test-dist", { recursive: true, force: true });
  await copyAssets(".test-dist");
} else {
  await copyAssets("dist");
}
