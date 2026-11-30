import { mkdir, copyFile, rename, rm } from "node:fs/promises";
import { build } from "esbuild";
if (process.argv.includes("--clean")) {
  await rm("dist", { recursive: true, force: true });
} else if (process.argv.includes("--clean-tests")) {
  await rm(".test-dist", { recursive: true, force: true });
} else {
  await mkdir("dist/web", { recursive: true });
  await build({
    entryPoints: ["web/app.tsx", "web/terminal.ts"],
    outdir: "dist/web",
    bundle: true,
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
  await rename("dist/web/app.css", "dist/web/style.css");
  for (const name of ["index.html", "terminal.html"])
    await copyFile(`web/${name}`, `dist/web/${name}`);
}
