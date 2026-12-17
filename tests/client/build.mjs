// The integration tests drive authenticated desktop APIs through a local
// browser client. Neither this harness nor its assets ship in the VM.
import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
const outdir = ".test-dist/client";
await mkdir(outdir, { recursive: true });
await build({
  entryPoints: [
    "tests/client/app.tsx",
    "tests/client/terminal/terminal.ts",
    "tests/client/terminal/terminal.css",
  ],
  outdir,
  entryNames: "[name]",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2023",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
});
for (const [file, source] of [
  ["bootstrap.css", "node_modules/bootstrap/dist/css/bootstrap.min.css"],
  ["style.css", "tests/client/styles/style.css"],
  ["index.html", "tests/client/index.html"],
  ["terminal.html", "tests/client/terminal/terminal.html"],
])
  await copyFile(source, outdir + "/" + file);
