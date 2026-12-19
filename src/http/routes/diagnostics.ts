import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  BACKGROUND_CONTEXT as ctx,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { AgentService } from "../../app.js";
import { AppError } from "../../security.js";
import { diagnosticsPage, type Diagnostics } from "../diagnostics.js";

const periods = ["1", "7", "30", "90"] as const;
const query = z.object({ days: z.enum(periods).default("7") }).strict();
const timezone = "Asia/Tokyo";
const date = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone });

async function snapshot(
  service: AgentService,
  days: string,
  signal: AbortSignal,
): Promise<Diagnostics> {
  const now = Date.now();
  const period = {
    from: date.format(now - (Number(days) - 1) * 86_400_000),
    to: date.format(now),
    timezone,
  };
  const mcp = [...service.mcp.statuses.values()];
  const result: Diagnostics = {
    now,
    periods,
    days,
    period,
    healthy: service.healthy(),
    terminal: !!service.terminalRun,
    interruptions: {},
    mcpReady: mcp.filter((s) => s.state === "ready").length,
    mcpErrors: mcp.filter((s) => s.state === "error").length,
  };
  if (!result.healthy) return result;

  // Only pass counts and redacted activity to the page, never session metadata.
  try {
    const sessions = await service.sessions.visibleRecords();
    const counts = { idle: 0, running: 0, stopping: 0, interrupted: 0 };
    for (const session of sessions) {
      counts[session.status]++;
      if (session.status === "interrupted") {
        const reason = session.interruption ?? "unknown";
        result.interruptions[reason] = (result.interruptions[reason] ?? 0) + 1;
      }
    }
    result.sessions = counts;
    const usage = await service.history.usageStatistics(
      period,
      withAbortSignal(signal, ctx),
    );
    result.usage = service.sanitize(usage);
  } catch (error) {
    result.healthy = service.healthy();
    result.timedOut =
      signal.reason?.name === "TimeoutError" ||
      (error instanceof DOMException && error.name === "TimeoutError");
  }
  return result;
}

export function registerDiagnostics(
  app: FastifyInstance,
  service: AgentService,
) {
  let reading = false;
  app.get(
    "/",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const site = request.headers["sec-fetch-site"];
      const dest = request.headers["sec-fetch-dest"];
      if (
        (site !== undefined && site !== "none" && site !== "same-origin") ||
        (dest !== undefined && dest !== "document") ||
        request.headers["sec-purpose"]?.includes("prefetch") ||
        request.headers.purpose === "prefetch"
      )
        throw new AppError(403, "診断ページを直接開いてください");
      const { days } = query.parse(request.query);
      if (request.method === "HEAD") return reply.type("text/html").send();
      if (reading)
        throw new AppError(429, "集計中です。しばらくしてから更新してください");
      reading = true;
      try {
        const data = await snapshot(
          service,
          days,
          AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
        );
        const css = await readFile(
          new URL("../diagnostics.css", import.meta.url),
          "utf8",
        );
        const nonce = randomBytes(16).toString("base64");
        return reply
          .code(data.healthy ? 200 : 503)
          .header(
            "Content-Security-Policy",
            `${reply.getHeader("Content-Security-Policy")}; style-src 'nonce-${nonce}'`,
          )
          .header("Cross-Origin-Resource-Policy", "same-origin")
          .type("text/html; charset=utf-8")
          .send(diagnosticsPage(data, css, nonce));
      } finally {
        reading = false;
      }
    },
  );
}
