import type { FastifyInstance, FastifyReply } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AgentService } from "../../app.js";
import {
  destinationSettings,
  destinationUpdate,
} from "../../config/destinations.js";
import {
  skillName,
  skillImport,
  skillRevision,
  SKILL_LIMITS,
} from "../../skills/loader.js";
import { identifier } from "../schema.js";

export function registerSettings(app: FastifyInstance, service: AgentService) {
  app.get("/api/model-options", async () => service.catalog.options());
  app.get("/api/skills", async (request) => {
    z.object({}).strict().parse(request.query);
    return service.skillManager.list();
  });
  app.post("/api/skills", { bodyLimit: 6 * 1024 * 1024 }, async (request) =>
    service.skillManager.change({
      kind: "create",
      input: skillImport.parse(request.body),
    }),
  );
  app.get("/api/skills/:name", async (request) => {
    const { name } = z.object({ name: skillName }).parse(request.params);
    return service.skillManager.detail(name);
  });
  app.put("/api/skills/:name", { bodyLimit: 512 * 1024 }, async (request) => {
    const { name } = z.object({ name: skillName }).parse(request.params);
    const input = z
      .object({
        content: z.string().max(SKILL_LIMITS.fileBytes),
        revision: skillRevision,
      })
      .strict()
      .parse(request.body);
    return service.skillManager.change({ kind: "update", name, ...input });
  });
  app.delete("/api/skills/:name", async (request) => {
    const { name } = z.object({ name: skillName }).parse(request.params);
    const { revision } = z
      .object({ revision: skillRevision })
      .strict()
      .parse(request.body);
    return service.skillManager.change({ kind: "delete", name, revision });
  });
  app.get("/api/settings", async () => service.management());
  app.put("/api/settings", async (request) =>
    service.saveSettings(request.body),
  );
  app.get("/api/settings/network", async () => destinationSettings());
  app.put("/api/settings/network", { bodyLimit: 65536 }, async (request) =>
    destinationSettings(destinationUpdate.parse(request.body)),
  );
  app.get("/api/settings/git", async () => service.files.gitIdentity());
  app.put("/api/settings/git", { bodyLimit: 4096 }, async (request) =>
    service.files.gitIdentity(request.body ?? null),
  );
  app.post("/api/settings/models/:id/test", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({ confirmPaid: z.literal(true) })
      .strict()
      .parse(request.body);
    return service.catalog.testModel(id);
  });
  app.post("/api/settings/models/:id/oauth", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.modelAuth.begin(id, request.cookies.agent_session!);
  });
  app.get("/api/settings/model-login", async (request) =>
    service.modelAuth.current(request.cookies.agent_session!),
  );
  app.get("/api/settings/model-login/:id", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.modelAuth.status(id, request.cookies.agent_session!);
  });
  app.post("/api/settings/model-login/:id", async (request) => {
    const { id } = identifier.parse(request.params);
    const { url } = z
      .object({ url: z.string().min(1).max(8192) })
      .strict()
      .parse(request.body);
    return service.modelAuth.submit(id, request.cookies.agent_session!, url);
  });
  app.post("/api/settings/model-login/:id/cancel", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.modelAuth.cancel(id, request.cookies.agent_session!);
  });
  app.post("/api/settings/models/:id/disconnect", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    await service.modelAuth.disconnect(id);
    return service.management();
  });
  app.post("/api/settings/mcp/:id/test", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.mcp.test(id);
  });
  app.post("/api/settings/mcp/:id/disconnect", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.mcp.disconnect(id);
  });
  function bind(reply: FastifyReply, binding: string) {
    // Only this short-lived callback cookie is Lax. The API session stays Strict.
    reply.setCookie("agent_oauth", binding, {
      path: "/oauth/callback",
      httpOnly: true,
      sameSite: "lax",
      secure: reply.request.protocol === "https",
      maxAge: 600,
    });
  }
  app.post("/api/settings/mcp/:id/oauth", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { desktop } = z
      .object({ desktop: z.literal(true).optional() })
      .strict()
      .parse(request.body);
    const binding = randomBytes(32).toString("hex");
    const url = await service.remote.begin(
      service.mcp.server(id),
      request.headers.origin!,
      binding,
      desktop,
    );
    if (desktop) return { ticket: url };
    bind(reply, binding);
    return { url };
  });
  app.get("/oauth/desktop/:ticket", async (request, reply) => {
    const { ticket } = z
      .object({ ticket: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(request.params);
    const { binding, url } = service.remote.handoff(
      ticket,
      request.headers.host ?? "",
    );
    bind(reply, binding);
    return reply.redirect(url);
  });
  app.get("/oauth/callback", async (request, reply) => {
    const query = z
      .object({
        state: z.string().regex(/^[a-f0-9]{64}$/),
        code: z.string().min(1).max(4096),
      })
      .parse(request.query);
    const desktop = await service.remote.finish(
      query.state,
      query.code,
      request.cookies.agent_oauth ?? "",
      request.headers.host ?? "",
    );
    reply.clearCookie("agent_oauth", { path: "/oauth/callback" });
    if (desktop)
      return reply
        .type("text/plain; charset=utf-8")
        .send(
          "認証が完了しました。管理アプリに戻り、設定を再読み込みしてください。",
        );
    return reply.redirect("/?settings=mcp&authorized=1");
  });
}
