import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { AgentService } from "../../app.js";
import { AppError, byteHash } from "../../security.js";
import {
  gitChangesQuery,
  gitPatchQuery,
  gitRepositoryQuery,
} from "../../storage/git-review.js";
import { identifier, requestId } from "../schema.js";

const fileQuery = z.object({ path: z.string().max(240) }).strict();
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

export async function registerFiles(
  app: FastifyInstance,
  service: AgentService,
) {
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
    return sendImage(
      reply,
      await service.files.image(id, entry, message, block),
    );
  });
  app.get("/api/conversations/:id/file-image", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { path } = fileQuery.parse(request.query);
    return sendImage(reply, await service.files.fileImage(id, path));
  });
  app.post("/api/conversations/:id/workspace", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.exclusive(async () => {
      service.assertHealthy();
      const conversation = await service.sessions.conversation(id);
      if (conversation.archived)
        throw new AppError(409, "セッションを一覧に戻してから開いてください");
      await service.files.workspace(id);
      return { id };
    });
  });
  app.get("/api/conversations/:id/files", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.files.list(id);
  });
  app.get("/api/conversations/:id/git/repositories", async (request) => {
    const { id } = identifier.parse(request.params);
    return service.files.gitReview(id, { kind: "repositories" });
  });
  app.get("/api/conversations/:id/git/history", async (request) => {
    const { id } = identifier.parse(request.params);
    const result = await service.files.gitReview(id, {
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
    return service.files.gitReview(id, {
      kind: "changes",
      ...gitChangesQuery.parse(request.query),
    });
  });
  app.get("/api/conversations/:id/git/patch", async (request) => {
    const { id } = identifier.parse(request.params);
    const result = await service.files.gitReview(id, {
      kind: "patch",
      ...gitPatchQuery.parse(request.query),
    });
    return result.kind === "patch"
      ? { ...result, text: service.redact(result.text) }
      : result;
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
    const bytes = await service.files.download(id, path);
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
          .send(await service.files.upload(id, requestId, name, request.body));
      },
    );
  });
}
