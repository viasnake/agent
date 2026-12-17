import { readFile } from "node:fs/promises";
import { randomInt } from "node:crypto";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { createServer } from "../../src/http/server.js";
import type { AgentService } from "../../src/app.js";

export async function testClient(service: AgentService) {
  const root = resolve(".test-dist/client") + "/";
  const app = await createServer(service);
  for (const name of [
    "app.js",
    "style.css",
    "terminal.js",
    "terminal.css",
    "bootstrap.css",
  ]) {
    app.get("/" + name, async (_, reply) =>
      reply
        .type(name.endsWith(".js") ? "text/javascript" : "text/css")
        .send(await readFile(root + name)),
    );
  }
  app.get("/terminal", async (_, reply) =>
    reply
      .header(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      )
      .type("text/html; charset=utf-8")
      .send(await readFile(root + "terminal.html")),
  );
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.split("?", 1)[0] === "/") {
      reply
        .type("text/html; charset=utf-8")
        .header(
          "Content-Security-Policy",
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
        );
      return readFile(root + "index.html");
    }
    return payload;
  });
  return app;
}

async function listen(service: AgentService, diagnostics: boolean) {
  // The server captures its allowed origins at construction.
  const host = "127.0.0.1";
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(49152, 65536);
    const origin = `http://${host}:${port}`;
    service.config.server = { host, port, origins: [origin] };
    const app = diagnostics
      ? await createServer(service)
      : await testClient(service);
    try {
      await app.listen({ host, port });
      return { app, origin };
    } catch (error) {
      await app.close();
      if (
        (error as NodeJS.ErrnoException).code !== "EADDRINUSE" ||
        attempt >= 5
      )
        throw error;
    }
  }
}

export async function withBrowser(
  service: AgentService,
  run: (
    site: Awaited<ReturnType<typeof listen>> & {
      browser: Browser;
      cleanup: AsyncDisposableStack;
    },
  ) => Promise<void>,
  diagnostics = false,
) {
  await using cleanup = new AsyncDisposableStack();
  const site = await listen(service, diagnostics);
  cleanup.defer(() => site.app.close());
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  cleanup.defer(() => browser.close());
  await run({ ...site, browser, cleanup });
}
