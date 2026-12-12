import { randomInt } from "node:crypto";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { createServer } from "../../src/http/server.js";
import type { AgentService } from "../../src/app.js";

async function listen(service: AgentService) {
  // The server captures its allowed origins at construction.
  const host = "127.0.0.1";
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(49152, 65536);
    const origin = `http://${host}:${port}`;
    service.config.server = { host, port, origins: [origin] };
    const app = await createServer(service, resolve("dist/web") + "/");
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
) {
  await using cleanup = new AsyncDisposableStack();
  const site = await listen(service);
  cleanup.defer(() => site.app.close());
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  cleanup.defer(() => browser.close());
  await run({ ...site, browser, cleanup });
}
