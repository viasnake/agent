import { timelinePageSize, filteredPosts } from "./project-timeline.js";
import { candidateKey, workControlInput } from "./parallel-work.js";
import { autoModelId } from "./model-routing.js";
import { projectInput } from "./projects.js";
import { choiceInput } from "./choices.js";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import {
  BACKGROUND_CONTEXT as ctx,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { conversationView } from "./state.js";
import type { AgentService } from "./service.js";
import { AppError, byteHash } from "./security.js";
import { DeploymentGate } from "./deploy.js";
import { destinationSettings, destinationUpdate } from "./destinations.js";
import {
  gitChangesQuery,
  gitPatchQuery,
  gitRepositoryQuery,
} from "./git-review.js";
import { isLocalOrigin } from "./config.js";
import { memoryId, memoryInput, memoryEdit, historyInput } from "./memory.js";
import { terminalFrameBytes } from "./execution/terminal.js";
import { serveTerminal, terminalProtocol } from "./terminal-socket.js";

import {
  skillName,
  skillImport,
  skillRevision,
  SKILL_LIMITS,
} from "./skills.js";

const requestId = z.string().uuid();
const transcriptCursor = z.base64url().min(1).max(3000).optional();
const identifier = z.object({ id: z.string().uuid() });
const fileQuery = z.object({ path: z.string().max(240) }).strict();
const modelConnectionId = z.union([z.string().uuid(), z.literal(autoModelId)]);
const modelSelection = z
  .object({
    modelId: modelConnectionId,
    model: z.string().min(1).max(200),
    effort: z.enum(MODEL_THINKING_LEVELS).optional(),
  })
  .strict();
const usagePeriod = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timezone: z.string().min(1).max(100),
  })
  .strict();
type Session = { csrf: string; expires: number };
function sendImage(
  reply: FastifyReply,
  image: { bytes: Buffer; mimeType: string },
) {
  return reply
    .header("Content-Type", image.mimeType)
    .header("Cache-Control", "private, no-store")
    .header("Content-Security-Policy", "sandbox; default-src 'none'")
    .send(image.bytes);
}
function inputError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "入力が不正です";
  // Only trusted schema labels reach the UI; paths and values may contain secrets.
  const labels: Record<string, string> = {
    models: "モデル接続",
    autoModel: "Auto の設定",
    accountId: "Cloudflare アカウント ID",
    token: "Workers AI トークン",
    fallback: "既定モデル",
    rules: "振り分けルール",
    condition: "使う条件",
    mcp: "MCP",
    name: "名前",
    ip: "IPv4 アドレス",
    port: "TCP ポート",
    entries: "接続先",
    email: "メールアドレス",
    model: "モデル",
    effort: "推論強度",
    provider: "プロバイダー",
    key: "API キー",
    auth: "認証方式",
    project: "プロジェクト ID",
    location: "ロケーション",
    region: "リージョン",
    profile: "AWS プロファイル",
    transport: "接続方式",
    command: "コマンド",
    args: "引数",
    env: "環境変数",
    envKeep: "環境変数",
    url: "URL",
    bearer: "Bearer Token",
    clientId: "クライアント ID",
    clientSecret: "クライアントシークレット",
    instructions: "共通指示",
    modelRequests: "モデル呼び出し上限",
    runSeconds: "実行時間",
    commandSeconds: "コマンド実行時間",
    title: "会話名",
    text: "メッセージ",
    confirmPaid: "テストの確認",
  };
  const field = issue.path.findLast(
    (part) => typeof part === "string" && Object.hasOwn(labels, part),
  );
  const label =
    issue.path[0] === "models" && field === "name"
      ? "接続名"
      : typeof field === "string"
        ? labels[field]!
        : "入力";
  if (issue.code === "too_big") {
    const unit =
      issue.origin === "string" ? "文字" : issue.origin === "array" ? "件" : "";
    return `${label}は${issue.maximum}${unit}以内です`;
  }
  if (issue.code === "too_small") {
    if (issue.origin === "string") return `${label}を入力してください`;
    return `${label}は${issue.minimum}以上です`;
  }
  if (issue.code === "custom" && field === "command")
    return "コマンドは絶対パスで指定してください";
  if (issue.code === "custom" && field === "url")
    return "URL が不正です（認証には HTTPS が必要です）";
  return `${label}が不正です`;
}
export async function createServer(
  service: AgentService,
  webRoot = fileURLToPath(new URL("../web/", import.meta.url)),
  deployment = new DeploymentGate(),
): Promise<FastifyInstance> {
  if (!service.config.server.origins.every(isLocalOrigin))
    throw new Error("Only loopback browser origins are supported");
  const app = Fastify({
    logger: false,
    bodyLimit: 128 * 1024,
    requestTimeout: 30000,
    routerOptions: { maxParamLength: 100 },
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 180, timeWindow: "1 minute" });
  await app.register(websocket, {
    options: {
      maxPayload: terminalFrameBytes,
      handleProtocols: (protocols) =>
        protocols.has(terminalProtocol) ? terminalProtocol : false,
    },
    async preClose() {
      for (const client of app.websocketServer.clients) client.terminate();
      await new Promise<void>((resolve, reject) =>
        app.websocketServer.close((error) =>
          error ? reject(error) : resolve(),
        ),
      );
    },
  });
  app.addHook("onRoute", (route) => {
    // Count handler completion, not socket lifetime: a client disconnect does
    // not necessarily cancel a settings write or a worker operation.
    if (
      !(route.url.startsWith("/api/") || route.url === "/oauth/callback") ||
      [
        "/api/session",
        "/api/terminal",
        "/api/conversations/:id/events",
      ].includes(route.url)
    )
      return;
    const handler = route.handler;
    route.handler = async function (request, reply) {
      const release = deployment.enter();
      try {
        return await handler.call(this, request, reply);
      } finally {
        release();
      }
    };
  });
  const sessions = new Map<string, Session>();
  const allowedOrigins = new Set(service.config.server.origins),
    hosts = new Set([...allowedOrigins].map((origin) => new URL(origin).host));
  let streams = 0;
  let closing = false;
  const streamClosers = new Set<() => void>();
  app.addHook("preClose", async () => {
    closing = true;
    for (const close of streamClosers) close();
  });
  app.addHook("onRequest", async (request, reply) => {
    const terminalPage = request.url.split("?", 1)[0] === "/terminal";
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        // The terminal renderer generates style elements for its character grid.
        `default-src 'none'; script-src 'self'; style-src 'self'${terminalPage ? " 'unsafe-inline'" : ""}; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
      );
    if (request.url === "/healthz") return;
    if (
      !hosts.has(request.headers.host ?? "") ||
      (request.headers.origin && !allowedOrigins.has(request.headers.origin))
    )
      throw new AppError(403, "接続先または Origin が許可されていません");
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !allowedOrigins.has(request.headers.origin ?? "")
    )
      throw new AppError(403, "Origin の確認が必要です");
    const site = request.headers["sec-fetch-site"];
    if (
      (request.url.startsWith("/api/") || terminalPage) &&
      site &&
      site !== "same-origin" &&
      site !== "none"
    )
      throw new AppError(403, "同じ画面から操作してください");
    if (!request.url.startsWith("/api/") || request.url === "/api/session")
      return;
    const session = sessions.get(request.cookies.agent_session ?? "");
    if (!session || session.expires < Date.now())
      return reply.code(401).send({
        code: "session_expired",
        error: "接続が切れました。再接続してください",
      });
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.headers["x-csrf-token"] !== session.csrf
    )
      throw new AppError(403, "画面を更新して操作をやり直してください");
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      void reply.code(400).send({ error: inputError(error) });
      return;
    }
    const code =
      error instanceof AppError
        ? error.statusCode
        : (error as { statusCode?: number }).statusCode;
    const status = code && code >= 400 && code <= 599 ? code : 503;
    void reply.code(status).send({
      error:
        error instanceof AppError
          ? service.redact(error.message)
          : status === 413
            ? "入力サイズが上限を超えています"
            : status === 429
              ? "操作が多すぎます。しばらく待ってください"
              : "処理を完了できません。入力・容量・サービスの状態を確認してください",
    });
  });
  app.get("/healthz", async (_request, reply) =>
    reply.code(service.healthy() ? 200 : 503).send({ ok: service.healthy() }),
  );
  // The local page establishes a CSRF session without user credentials.
  app.get("/api/session", async (request, reply) => {
    for (const [token, session] of sessions)
      if (session.expires < Date.now()) sessions.delete(token);
    let token = request.cookies.agent_session;
    if (!token || !sessions.has(token)) {
      if (sessions.size >= 24) sessions.delete(sessions.keys().next().value!);
      token = randomBytes(32).toString("hex");
      sessions.set(token, {
        csrf: randomBytes(32).toString("hex"),
        expires: Date.now() + 12 * 3600 * 1000,
      });
      reply.setCookie("agent_session", token, {
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        secure: request.protocol === "https",
        maxAge: 12 * 3600,
      });
    }
    return { csrf: sessions.get(token)!.csrf };
  });
  app.get(
    "/api/terminal",
    {
      websocket: true,
      preValidation: async (request) => {
        const origin = request.headers.origin;
        const session = sessions.get(request.cookies.agent_session ?? "");
        const protocols = request.headers["sec-websocket-protocol"]
          ?.split(",")
          .map((part) => part.trim());
        if (
          closing ||
          !request.ws ||
          !origin ||
          !allowedOrigins.has(origin) ||
          new URL(origin).host !== request.headers.host ||
          !session ||
          session.expires <= Date.now() ||
          protocols?.length !== 2 ||
          !protocols.includes(terminalProtocol) ||
          !protocols.includes(`csrf.${session.csrf}`)
        )
          throw new AppError(403, "ターミナルの接続が許可されていません");
      },
    },
    (socket, request) => {
      let release: () => void;
      try {
        release = deployment.enter();
      } catch {
        socket.close(1013);
        return;
      }
      const token = request.cookies.agent_session!;
      const session = sessions.get(token)!;
      void serveTerminal(
        socket,
        service,
        () => sessions.get(token) === session && session.expires > Date.now(),
      ).finally(release);
    },
  );
  app.get("/api/model-options", async () => service.conversationModelOptions());
  app.get("/api/skills", async (request) => {
    z.object({}).strict().parse(request.query);
    return service.skillsManagement();
  });
  app.post("/api/skills", { bodyLimit: 6 * 1024 * 1024 }, async (request) =>
    service.changeSkill({
      kind: "create",
      input: skillImport.parse(request.body),
    }),
  );
  app.get("/api/skills/:name", async (request) => {
    const { name } = z.object({ name: skillName }).parse(request.params);
    return service.skillDetail(name);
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
    return service.changeSkill({ kind: "update", name, ...input });
  });
  app.delete("/api/skills/:name", async (request) => {
    const { name } = z.object({ name: skillName }).parse(request.params);
    const { revision } = z
      .object({ revision: skillRevision })
      .strict()
      .parse(request.body);
    return service.changeSkill({ kind: "delete", name, revision });
  });
  app.get("/api/settings", async () => service.management());
  app.put("/api/settings", async (request) =>
    service.saveSettings(request.body),
  );
  app.get("/api/settings/network", async () => destinationSettings());
  app.put("/api/settings/network", { bodyLimit: 65536 }, async (request) =>
    destinationSettings(destinationUpdate.parse(request.body)),
  );
  app.get("/api/settings/git", async () => service.workGitIdentity());
  app.put("/api/settings/git", { bodyLimit: 4096 }, async (request) =>
    service.workGitIdentity(request.body ?? null),
  );
  app.post("/api/settings/models/:id/test", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({ confirmPaid: z.literal(true) })
      .strict()
      .parse(request.body);
    return service.testModel(id);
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
    return service.testMcp(id);
  });
  app.post("/api/settings/mcp/:id/disconnect", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.disconnectMcp(id);
  });
  app.post("/api/settings/mcp/:id/oauth", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    const binding = randomBytes(32).toString("hex");
    const url = await service.remote.begin(
      service.mcpServer(id),
      request.headers.origin!,
      binding,
    );
    // Only this short-lived callback cookie is Lax. The API session stays Strict.
    reply.setCookie("agent_oauth", binding, {
      path: "/oauth/callback",
      httpOnly: true,
      sameSite: "lax",
      secure: request.protocol === "https",
      maxAge: 600,
    });
    return { url };
  });
  app.get("/oauth/callback", async (request, reply) => {
    const query = z
      .object({
        state: z.string().regex(/^[a-f0-9]{64}$/),
        code: z.string().min(1).max(4096),
      })
      .parse(request.query);
    await service.remote.finish(
      query.state,
      query.code,
      request.cookies.agent_oauth ?? "",
      request.headers.host ?? "",
    );
    reply.clearCookie("agent_oauth", { path: "/oauth/callback" });
    return reply.redirect("/?settings=mcp&authorized=1");
  });
  const safe = service.sanitize.bind(service);
  app.get("/api/memories", async () =>
    safe({ memories: await service.memory.list() }),
  );
  app.post("/api/memories", async (request) =>
    safe(await service.memory.save(memoryInput.parse(request.body))),
  );
  app.patch("/api/memories/:id", async (request) => {
    const { id } = z.object({ id: memoryId }).parse(request.params);
    return safe(
      await service.memory.update(id, memoryEdit.parse(request.body)),
    );
  });
  app.delete("/api/memories/:id", async (request) => {
    const { id } = z.object({ id: memoryId }).parse(request.params);
    const { revision } = z
      .object({ revision: z.number().int().positive() })
      .strict()
      .parse(request.body);
    return safe(await service.memory.forget(id, revision));
  });
  const historyQuery = historyInput.safeExtend({
    scope: z.enum(["chat", "project"]).optional(),
  });
  app.get("/api/history", async (request) => {
    const { scope, ...input } = historyQuery.parse(request.query);
    return safe(await service.memory.search(input, true, scope));
  });
  app.get("/api/statistics/usage", async (request) =>
    safe(
      await service.usageStatistics(
        usagePeriod.parse(request.query),
        withAbortSignal(request.signal, ctx),
      ),
    ),
  );
  app.get("/api/project-dashboard/activity", async () =>
    safe({ posts: await service.recentProjectPosts() }),
  );
  app.get("/api/conversations/:id/deliveries", async (request) => {
    const { before } = z
      .object({ before: z.coerce.number().int().positive().optional() })
      .parse(request.query);
    return safe(
      await service.deliveries(identifier.parse(request.params).id, before),
    );
  });
  app.get("/api/conversations/:id/project-source", async (request) => {
    const { entryId, offset } = z
      .object({
        entryId: z.coerce.number().int().positive(),
        offset: z.coerce.number().int().nonnegative().default(0),
      })
      .parse(request.query);
    return safe(
      await service.projectReference(
        identifier.parse(request.params).id,
        entryId,
        offset,
      ),
    );
  });
  app.get("/api/conversations/:id/timeline", async (request) => {
    const { before, limit, category, requestPost } = z
      .object({
        before: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(timelinePageSize).optional(),
        category: z
          .enum(["requests", "decisions", "results", "trail"])
          .optional(),
        requestPost: z.coerce.number().int().positive().optional(),
      })
      .parse(request.query);
    if (category) {
      const owner = await service.conversation(
        identifier.parse(request.params).id,
      );
      const project = await service.team.read(owner);
      return safe(
        await filteredPosts(
          service.harness,
          owner.piId,
          project.lastPost?.id ?? 0,
          category,
          before,
          requestPost,
        ),
      );
    }
    return safe(
      await service.timeline(
        identifier.parse(request.params).id,
        before,
        limit,
      ),
    );
  });
  app.get("/api/project-dashboard", async (request) => {
    const { since } = z
      .object({ since: z.string().max(80).optional() })
      .parse(request.query);
    return safe(await service.dashboard(since));
  });
  app.get("/api/conversations", async () =>
    safe({ conversations: (await service.summaries()).reverse() }),
  );
  app.post("/api/conversations", async (request, reply) => {
    const body = modelSelection
      .partial()
      .extend({
        requestId,
        title: z.string().min(1).max(200),
        managedProject: z.boolean().optional(),
      })
      .parse(request.body);
    return reply
      .code(201)
      .send(
        await service.create(
          body.requestId,
          body.title,
          body.modelId,
          body.model,
          body.managedProject,
          body.effort,
        ),
      );
  });
  app.get("/api/conversations/:id", async (request) => {
    const { id } = identifier.parse(request.params),
      { cursor } = z.object({ cursor: transcriptCursor }).parse(request.query);
    return safe(
      cursor === undefined
        ? await service.view(id)
        : await service.history(id, cursor),
    );
  });
  app.get("/api/conversations/:id/usage", async (request) =>
    safe(
      await service.usageStatistics(
        identifier.parse(request.params),
        withAbortSignal(request.signal, ctx),
      ),
    ),
  );
  app.delete("/api/conversations/:id", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.deleteConversation(id);
  });
  app.patch("/api/conversations/:id", async (request) => {
    const { id } = identifier.parse(request.params);
    const change = z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional(),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0)
      .parse(request.body);
    return safe(conversationView(await service.updateConversation(id, change)));
  });
  app.post("/api/conversations/:id/branch", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const body = z
      .object({
        requestId,
        entryId: z.number().int().positive(),
        mode: z.enum(["fork", "edit", "regenerate"]),
      })
      .strict()
      .parse(request.body);
    return reply
      .code(201)
      .send(await service.branch(id, body.requestId, body.entryId, body.mode));
  });
  app.post("/api/conversations/:id/continue", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const body = z.object({ requestId }).strict().parse(request.body);
    return reply.code(202).send(
      await service.send(id, body.requestId, "", false, [], {
        continuing: true,
      }),
    );
  });
  app.put("/api/recent-models", async (request) => {
    return safe(
      await service.rememberModel(modelSelection.parse(request.body)),
    );
  });
  app.put("/api/conversations/:id/model", async (request) => {
    const { id } = identifier.parse(request.params);
    const { modelId, model, effort } = modelSelection
      .partial({ model: true })
      .parse(request.body);
    return safe(await service.selectModel(id, modelId, model, effort));
  });
  app.post("/api/conversations/:id/messages", async (request, reply) => {
    const { id } = identifier.parse(request.params),
      body = z
        .object({
          requestId,
          text: z.string().min(1).max(64000),
          project: projectInput.optional(),
          attachments: z.array(z.string().max(240)).max(20).default([]),
          source: z
            .object({
              sessionId: z.string().uuid(),
              entryId: z.number().int().positive(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .parse(request.body);
    return reply
      .code(202)
      .send(
        await service.send(
          id,
          body.requestId,
          body.text,
          false,
          body.attachments,
          { source: body.source, project: body.project },
        ),
      );
  });
  app.post("/api/conversations/:id/choices", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { requestId: key, choice } = z
      .object({ requestId, choice: choiceInput })
      .strict()
      .parse(request.body);
    return reply
      .code(202)
      .send(await service.send(id, key, "", false, [], { choice }));
  });
  app.get("/api/conversations/:id/images", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { entry, message, block } = z
      .object({
        entry: z.coerce.number().int().nonnegative(),
        message: z.coerce.number().int().min(0).max(1000),
        block: z.coerce.number().int().min(0).max(1000),
      })
      .strict()
      .parse(request.query);
    return sendImage(reply, await service.image(id, entry, message, block));
  });
  app.get("/api/conversations/:id/file-image", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { path } = fileQuery.parse(request.query);
    return sendImage(reply, await service.fileImage(id, path));
  });
  app.post("/api/conversations/:id/resume", async (request, reply) => {
    const { id } = identifier.parse(request.params),
      body = z.object({ requestId }).strict().parse(request.body);
    return reply
      .code(202)
      .send(await service.send(id, body.requestId, "", true));
  });
  app.post("/api/conversations/:id/stop", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.stop(id);
  });
  const workRoute = z.object({ id: z.uuid(), workId: z.uuid() });
  app.post("/api/conversations/:id/work/:workId/control", async (request) => {
    const { id, workId } = workRoute.parse(request.params);
    const control = workControlInput.parse(request.body);
    return service.controlWork(
      id,
      workId,
      control.action === "repair" ? control : control.action,
    );
  });
  const candidateRoute = workRoute.extend({ candidate: candidateKey });
  app.get(
    "/api/conversations/:id/work/:workId/candidates/:candidate",
    async (request) => {
      const { id, workId, candidate } = candidateRoute.parse(request.params);
      return service.work.review(
        await service.conversation(id),
        workId,
        candidate,
      );
    },
  );
  app.post(
    "/api/conversations/:id/work/:workId/candidates/:candidate/export",
    async (request) => {
      const { id, workId, candidate } = candidateRoute.parse(request.params);
      z.object({}).strict().parse(request.body);
      return service.exportWorkPatch(id, workId, candidate);
    },
  );
  app.get(
    "/api/conversations/:id/work/:workId/patch/:candidate",
    async (request, reply) => {
      const { id, workId, candidate } = candidateRoute.parse(request.params);
      const bytes = await service.work.download(
        await service.conversation(id),
        workId,
        candidate,
      );
      return reply
        .header("Content-Type", "application/octet-stream")
        .header(
          "Content-Disposition",
          `attachment; filename="change-${candidate.slice(0, 12)}.patch"`,
        )
        .header("Content-Security-Policy", "sandbox; default-src 'none'")
        .send(bytes);
    },
  );
  app.get("/api/conversations/:id/files", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.files(id);
  });
  app.get("/api/conversations/:id/git/repositories", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.gitReview(id, { kind: "repositories" });
  });
  app.get("/api/conversations/:id/git/history", async (request) => {
    const { id } = identifier.parse(request.params);
    const result = await service.gitReview(id, {
      kind: "history",
      ...gitRepositoryQuery.parse(request.query),
    });
    return result.kind === "history"
      ? {
          ...result,
          commits: result.commits.map((commit) => ({
            ...commit,
            subject: service.redact(commit.subject),
          })),
        }
      : result;
  });
  app.get("/api/conversations/:id/git/changes", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.gitReview(id, {
      kind: "changes",
      ...gitChangesQuery.parse(request.query),
    });
  });
  app.get("/api/conversations/:id/git/patch", async (request) => {
    const { id } = identifier.parse(request.params);
    const result = await service.gitReview(id, {
      kind: "patch",
      ...gitPatchQuery.parse(request.query),
    });
    return result.kind === "patch"
      ? { ...result, text: service.redact(result.text) }
      : result;
  });
  app.get("/api/conversations/:id/export", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    return reply
      .header("Content-Type", "text/markdown; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="session-${id}.md"`)
      .header("Content-Security-Policy", "sandbox; default-src 'none'")
      .send(await service.exportConversation(id));
  });
  app.get("/api/conversations/:id/search", async (request) => {
    const { id } = identifier.parse(request.params);
    const { q, cursor } = z
      .object({
        q: z.string().trim().min(1).max(200),
        cursor: transcriptCursor,
      })
      .strict()
      .parse(request.query);
    return safe(await service.search(id, q, cursor));
  });
  app.get("/api/conversations/:id/download", async (request, reply) => {
    const { id } = identifier.parse(request.params),
      { path, sha256 } = fileQuery
        .extend({
          sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .parse(request.query);
    const bytes = await service.download(id, path);
    if (sha256 && byteHash(bytes) !== sha256)
      throw new AppError(409, "作成後にファイルが更新されています。");
    const name = path.startsWith("attachments/")
      ? path
          .split("/")
          .at(-1)!
          .replace(/^[0-9a-f-]{36}-/i, "")
      : path.split("/").at(-1)!;
    return reply
      .header("Content-Type", "application/octet-stream")
      .header(
        "Content-Disposition",
        `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name)}`,
      )
      .header("Content-Security-Policy", "sandbox; default-src 'none'")
      .send(bytes);
  });
  await app.register(async (uploads) => {
    uploads.removeAllContentTypeParsers();
    uploads.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer" },
      (_, body, done) => done(null, body),
    );
    const metadata = z
      .object({
        requestId,
        name: z
          .string()
          .min(1)
          .max(150)
          .refine((s) => !/[\\/\x00-\x1f]/.test(s)),
      })
      .strict();
    uploads.post<{ Body: Buffer }>(
      "/api/conversations/:id/uploads",
      { bodyLimit: service.config.limits.fileBytes },
      async (request, reply) => {
        const { id } = identifier.parse(request.params);
        const { requestId, name } = metadata.parse(request.query);
        return reply
          .code(201)
          .send(await service.upload(id, requestId, name, request.body));
      },
    );
  });
  app.get("/api/conversations/:id/events", async (request, reply) => {
    const { id } = identifier.parse(request.params),
      pi = await service.piConversation(id);
    if (streams >= 8) throw new AppError(429, "進捗接続の上限に達しました");
    const harness = service.harness,
      watch = await pi.watch(ctx, { min: 20, max: 40 }),
      token = request.cookies.agent_session!;
    if (closing) {
      await watch.stop();
      throw new AppError(503, "サービスを停止しています");
    }
    streams++;
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    let closed = false,
      pending = false,
      sending = false;
    const close = () => {
      if (closed) return;
      closed = true;
      streamClosers.delete(close);
      streams--;
      clearInterval(heartbeat);
      service.notifications.delete(changed);
      void watch.stop();
      reply.raw.end();
    };
    const valid = () =>
      service.healthy() &&
      service.harness === harness &&
      (sessions.get(token)?.expires ?? 0) > Date.now();
    const send = async () => {
      if (closed) return;
      if (sending) {
        pending = true;
        return;
      }
      sending = true;
      try {
        do {
          pending = false;
          if (!valid()) return close();
          const wire = `event: snapshot\ndata: ${JSON.stringify(safe(await service.view(id)))}\n\n`;
          if (closed) return;
          if (!valid() || reply.raw.writableLength > 512 * 1024) {
            close();
            return;
          }
          if (!reply.raw.write(wire))
            await new Promise<void>((resolve) => {
              const done = () => {
                reply.raw.off("drain", done);
                reply.raw.off("close", done);
                resolve();
              };
              reply.raw.once("drain", done);
              reply.raw.once("close", done);
            });
        } while (pending && !closed);
      } catch {
        close();
      } finally {
        sending = false;
      }
    };
    const changed = (changedId?: string) => {
      if (!valid()) return close();
      if (!changedId || changedId === id) void send();
    };
    const heartbeat = setInterval(() => {
      if (!valid()) return close();
      if (!sending && !reply.raw.writableNeedDrain)
        reply.raw.write(": keep-alive\n\n");
    }, 10000);
    streamClosers.add(close);
    service.notifications.add(changed);
    request.raw.on("close", close);
    reply.raw.on("close", close);
    watch.start(async () => {
      await send();
    });
    await send();
  });
  // Use explicit routes so the build directory is never exposed.
  await app.register(fastifyStatic, {
    serve: false,
    preCompressed: true,
    cacheControl: false,
  });
  for (const name of [
    "app.js",
    "style.css",
    "bootstrap.css",
    "terminal.js",
    "terminal.css",
  ]) {
    app.get("/" + name, async (_request, reply) =>
      reply
        .header("Cache-Control", "private, no-cache")
        .sendFile(name, webRoot),
    );
  }
  app.get<{ Params: { name: string } }>(
    "/chunks/:name",
    async (request, reply) => {
      const { name } = request.params;
      if (!/^[A-Z0-9]+\.js$/.test(name)) return reply.callNotFound();
      return reply
        .header("Cache-Control", "private, max-age=31536000, immutable")
        .sendFile("chunks/" + name, webRoot);
    },
  );
  for (const [path, name] of [
    ["/", "index.html"],
    ["/terminal", "terminal.html"],
  ] as const) {
    app.get(path, async (_request, reply) =>
      reply
        .type("text/html; charset=utf-8")
        .send(await readFile(webRoot + name)),
    );
  }
  return app;
}
