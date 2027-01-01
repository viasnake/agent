import { autoModelId } from "../../models/routing.js";
import { choiceInput } from "../../sessions/choices.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import {
  BACKGROUND_CONTEXT as ctx,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { conversationView } from "../../sessions/state.js";
import type { AgentService } from "../../app.js";
import { activityDetail, activityQuery } from "../../sessions/activity.js";
import { desktopPage, desktopView } from "../desktop.js";
import { identifier, requestId } from "../schema.js";

// Match egui's Unicode scalar count, including for supplementary characters.
const maxMessageChars = 64_000;
const messageText = z
  .string()
  .min(1)
  .superRefine((text, ctx) => {
    if (!text.isWellFormed()) ctx.addIssue({ code: "custom" });
    else if (
      text.length > maxMessageChars &&
      [...text].length > maxMessageChars
    )
      ctx.addIssue({
        code: "too_big",
        origin: "string",
        maximum: maxMessageChars,
        inclusive: true,
      });
  });
const transcriptCursor = z.base64url().min(1).max(3000).optional();
const modelConnectionId = z.union([z.string().uuid(), z.literal(autoModelId)]);
const modelSelection = z
  .object({
    modelId: modelConnectionId,
    model: z.string().min(1).max(200),
    effort: z.enum(MODEL_THINKING_LEVELS).optional(),
  })
  .strict();

export function registerConversations(
  app: FastifyInstance,
  service: AgentService,
) {
  app.get("/api/conversations", async () =>
    service.sanitize({
      // Stable sort: most recent creation wins ties within one millisecond.
      conversations: (await service.sessions.summaries())
        .reverse()
        .sort((a, b) => b.activityAt - a.activityAt),
    }),
  );
  app.post("/api/conversations", async (request, reply) => {
    const body = modelSelection
      .partial()
      .extend({
        requestId,
        title: z.string().min(1).max(200).optional(),
      })
      .strict()
      .parse(request.body);
    return reply
      .code(201)
      .send(
        await service.sessions.create(
          body.requestId,
          body.title,
          body.modelId,
          body.model,
          body.effort,
        ),
      );
  });
  app.get("/api/conversations/:id", async (request) => {
    const { id } = identifier.parse(request.params),
      { cursor } = z.object({ cursor: transcriptCursor }).parse(request.query);
    return service.sanitize(
      cursor === undefined
        ? desktopView(await service.history.view(id, "desktop"))
        : desktopPage(await service.history.page(id, cursor, "desktop")),
    );
  });
  app.get("/api/conversations/:id/activity", async (request) => {
    const { id } = identifier.parse(request.params);
    const query = activityQuery.parse(request.query);
    const detail = await activityDetail(
      await service.sessions.piConversation(id),
      query,
      (value) => service.redact(value),
    );
    return { sessionId: id, ...detail };
  });
  app.get("/api/conversations/:id/usage", async (request) =>
    service.sanitize(
      await service.history.usageStatistics(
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
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0)
      .parse(request.body);
    return service.sanitize(
      conversationView(await service.sessions.update(id, change)),
    );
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
      .send(
        await service.sessions.branch(
          id,
          body.requestId,
          body.entryId,
          body.mode,
        ),
      );
  });
  app.post("/api/conversations/:id/continue", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const body = z.object({ requestId }).strict().parse(request.body);
    return reply.code(202).send(
      await service.admission.send(id, body.requestId, "", false, [], {
        continuing: true,
      }),
    );
  });
  app.put("/api/recent-models", async (request) => {
    return service.sanitize(
      await service.sessions.rememberModel(modelSelection.parse(request.body)),
    );
  });
  app.put("/api/conversations/:id/model", async (request) => {
    const { id } = identifier.parse(request.params);
    const { modelId, model, effort } = modelSelection.parse(request.body);
    return service.sanitize(
      await service.sessions.selectModel(id, modelId, model, effort),
    );
  });
  // Allow escaped surrogate pairs, plus attachment names and metadata.
  app.post(
    "/api/conversations/:id/messages",
    { bodyLimit: 12 * maxMessageChars + 32 * 1024 },
    async (request, reply) => {
      const { id } = identifier.parse(request.params),
        body = z
          .object({
            requestId,
            text: messageText,
            replacesQuestion: z.number().int().positive().optional(),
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
          await service.admission.send(
            id,
            body.requestId,
            body.text,
            false,
            body.attachments,
            { source: body.source, replacesQuestion: body.replacesQuestion },
          ),
        );
    },
  );
  app.post("/api/conversations/:id/choices", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { requestId: key, choice } = z
      .object({ requestId, choice: choiceInput })
      .strict()
      .parse(request.body);
    return reply
      .code(202)
      .send(await service.admission.send(id, key, "", false, [], { choice }));
  });
  app.post("/api/conversations/:id/resume", async (request, reply) => {
    const { id } = identifier.parse(request.params),
      body = z.object({ requestId }).strict().parse(request.body);
    return reply
      .code(202)
      .send(await service.admission.send(id, body.requestId, "", true));
  });
  app.post("/api/conversations/:id/stop", async (request) => {
    const { id } = identifier.parse(request.params);
    z.object({}).strict().parse(request.body);
    return service.lifecycle.stop(id);
  });
  app.get("/api/conversations/:id/export", async (request, reply) => {
    const { id } = identifier.parse(request.params);
    return reply
      .header("Content-Type", "text/markdown; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="session-${id}.md"`)
      .header("Content-Security-Policy", "sandbox; default-src 'none'")
      .send(await service.history.export(id));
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
    return service.sanitize(await service.history.search(id, q, cursor));
  });
}
