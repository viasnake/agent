import { mkdir, copyFile, rm } from "node:fs/promises";
async function copyWorkerAssets(outDir) {
  const dir = `${outDir}/src/execution`;
  await mkdir(dir, { recursive: true });
  await copyFile("src/execution/terminal-pty.py", `${dir}/terminal-pty.py`);
}
if (process.argv.includes("--clean")) {
  await rm("dist", { recursive: true, force: true });
} else if (process.argv.includes("--prepare-tests")) {
  await rm(".test-dist", { recursive: true, force: true });
  await copyWorkerAssets(".test-dist");
} else {
  await copyWorkerAssets("dist");
}
