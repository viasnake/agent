import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  BACKGROUND_CONTEXT as ctx,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { AgentService } from "../../app.js";
import {
  memoryId,
  memoryInput,
  memoryEdit,
  historyInput,
} from "../../memory/store.js";

const usagePeriod = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timezone: z.string().min(1).max(100),
  })
  .strict();

export function registerMemory(app: FastifyInstance, service: AgentService) {
  app.get("/api/memories", async () =>
    service.sanitize({ memories: await service.memory.list() }),
  );
  app.post("/api/memories", async (request) =>
    service.sanitize(
      await service.memory.save(memoryInput.parse(request.body)),
    ),
  );
  app.patch("/api/memories/:id", async (request) => {
    const { id } = z.object({ id: memoryId }).parse(request.params);
    return service.sanitize(
      await service.memory.update(id, memoryEdit.parse(request.body)),
    );
  });
  app.delete("/api/memories/:id", async (request) => {
    const { id } = z.object({ id: memoryId }).parse(request.params);
    const { revision } = z
      .object({ revision: z.number().int().positive() })
      .strict()
      .parse(request.body);
    return service.sanitize(await service.memory.forget(id, revision));
  });
  const historyQuery = historyInput.safeExtend({
    scope: z.enum(["chat", "project"]).optional(),
  });
  app.get("/api/history", async (request) => {
    const { scope, ...input } = historyQuery.parse(request.query);
    return service.sanitize(await service.memory.search(input, true, scope));
  });
  app.get("/api/statistics/usage", async (request) =>
    service.sanitize(
      await service.history.usageStatistics(
        usagePeriod.parse(request.query),
        withAbortSignal(request.signal, ctx),
      ),
    ),
  );
}
