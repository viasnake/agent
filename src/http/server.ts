import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { AgentService } from "../app.js";
import { AppError } from "../security.js";
import { DeploymentGate } from "../deploy.js";
import { isLocalOrigin } from "../config/config.js";
import { terminalFrameBytes } from "../execution/terminal.js";
import { serveTerminal, terminalProtocol } from "./terminal-socket.js";

import { registerSettings } from "./routes/settings.js";
import { registerMemory } from "./routes/memory.js";
import { registerProjects } from "./routes/projects.js";
import { registerConversations } from "./routes/conversations.js";
import { registerWork } from "./routes/work.js";
import { registerFiles } from "./routes/files.js";
import { registerEvents } from "./routes/events.js";

type Session = { csrf: string; expires: number };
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
  webRoot = fileURLToPath(new URL("../../web/", import.meta.url)),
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
      !(route.url.startsWith("/api/") || route.url.startsWith("/oauth/")) ||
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
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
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
  registerSettings(app, service);
  registerMemory(app, service);
  registerProjects(app, service);
  registerConversations(app, service);
  registerWork(app, service);
  await registerFiles(app, service);
  registerEvents(
    app,
    service,
    (token) => (sessions.get(token)?.expires ?? 0) > Date.now(),
    () => closing,
  );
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
