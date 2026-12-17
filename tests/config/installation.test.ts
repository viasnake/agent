import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("image previews fail closed without a decoder and recover with the portable decoder", async (t) => {
  let portable = false;
  const { default: sharp } = await import("sharp");
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        context.parentURL?.endsWith("/src/storage/images.js") &&
        (specifier === "sharp" ||
          (!portable && specifier === "./portable-image.js"))
      ) {
        throw new Error("Image decoder unavailable");
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { fixture } = await import("../fixtures/support.js");
  const { createServer } = await import("../../src/http/server.js");
  const f = await fixture([], { noModel: true });
  const app = await createServer(f.service);
  t.after(async () => {
    await app.close();
    await f.service.close();
    await rm(f.root, { recursive: true });
  });
  const { id } = await f.service.sessions.create(
    randomUUID(),
    "Image previews",
  );
  await f.service.files.upload(
    id,
    randomUUID(),
    "setup.txt",
    Buffer.from("fixture"),
  );
  const headers: Record<string, string> = {
    host: "127.0.0.1:8080",
    origin: "http://127.0.0.1:8080",
  };
  const session = await app.inject({ url: "/api/session", headers });
  headers.cookie = session.headers["set-cookie"]!.toString().split(";")[0]!;
  const image = (width: number) =>
    sharp({ create: { width, height: 8, channels: 3, background: "red" } });
  const preview = async (format: string, bytes: Buffer) => {
    const path = `outputs/diagram.${format}`;
    await writeFile(join(f.root, "work/conversations", id, path), bytes);
    return app.inject({
      url: `/api/conversations/${id}/file-image?path=${encodeURIComponent(path)}`,
      headers,
    });
  };
  const sample = await image(8).png().toBuffer();
  assert.equal((await preview("png", sample)).statusCode, 503);
  portable = true;
  for (const format of ["png", "jpeg", "webp"] as const) {
    const bytes = await image(2048)[format]().toBuffer();
    const response = await preview(format, bytes);
    assert.equal(response.statusCode, 200, format);
    assert.equal(response.headers["content-type"], `image/${format}`);
    assert.deepEqual(response.rawPayload, bytes);
  }
  assert.equal(
    (await preview("png", await image(2049).png().toBuffer())).statusCode,
    400,
  );
  const damaged = await image(8).png().toBuffer();
  damaged[damaged.indexOf("IDAT") + 4] = 0;
  assert.equal((await preview("png", damaged)).statusCode, 400);
});

test("the Agent entry point refuses a second writer before opening storage", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "agent-lock-"));
  const control = join(root.path, "control");
  await mkdir(control);
  const config = join(root.path, "config.yaml");
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 2,
      dataRoot: root.path,
      server: { origins: ["http://127.0.0.1:8080"] },
    }),
  );
  const result = spawnSync(
    "flock",
    [
      join(control, "writer.lock"),
      process.execPath,
      "--experimental-test-module-mocks",
      fileURLToPath(new URL("../fixtures/writer-child.js", import.meta.url)),
      config,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 73, result.stderr);
  assert.deepEqual(await readdir(control), ["writer.lock"]);
});
