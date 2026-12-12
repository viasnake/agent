import {
  mkdir,
  copyFile,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { build } from "esbuild";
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
  await mkdir("dist/web", { recursive: true });
  await build({
    entryPoints: [
      "web/app.tsx",
      "web/terminal/terminal.ts",
      "web/terminal/terminal.css",
    ],
    entryNames: "[name]",
    outdir: "dist/web",
    bundle: true,
    splitting: true,
    chunkNames: "chunks/[hash]",
    format: "esm",
    platform: "browser",
    target: "es2023",
    minify: true,
    legalComments: "eof",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  await copyFile(
    "node_modules/bootstrap/dist/css/bootstrap.min.css",
    "dist/web/bootstrap.css",
  );
  await copyFile(
    "node_modules/bootstrap/LICENSE",
    "dist/web/bootstrap.LICENSE",
  );
  for (const name of [
    "index.html",
    "styles/style.css",
    "terminal/terminal.html",
  ])
    await copyFile(`web/${name}`, `dist/web/${basename(name)}`);

  // Compress public assets once per build, never on an API or event stream.
  const br = promisify(brotliCompress);
  const gz = promisify(gzip);
  const assets = (await readdir("dist/web", { recursive: true })).filter(
    (name) => /\.(js|css)$/.test(name),
  );
  await Promise.all(
    assets.map(async (name) => {
      const path = `dist/web/${name}`;
      const data = await readFile(path);
      const [brotli, zipped] = await Promise.all([
        br(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
        gz(data),
      ]);
      await Promise.all([
        writeFile(path + ".br", brotli),
        writeFile(path + ".gz", zipped),
      ]);
    }),
  );
}
