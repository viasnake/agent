import {
  mkdir,
  copyFile,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { build } from "esbuild";
if (process.argv.includes("--clean")) {
  await rm("dist", { recursive: true, force: true });
} else if (process.argv.includes("--clean-tests")) {
  await rm(".test-dist", { recursive: true, force: true });
} else {
  await mkdir("dist/web", { recursive: true });
  await build({
    entryPoints: ["web/app.tsx", "web/terminal.ts", "web/terminal.css"],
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
  for (const name of ["index.html", "style.css", "terminal.html"])
    await copyFile(`web/${name}`, `dist/web/${name}`);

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
