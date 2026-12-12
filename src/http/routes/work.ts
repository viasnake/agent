import { candidateKey, workControlInput } from "../../parallel/state.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AgentService } from "../../app.js";

export function registerWork(app: FastifyInstance, service: AgentService) {
  const workRoute = z.object({ id: z.uuid(), workId: z.uuid() });
  app.post("/api/conversations/:id/work/:workId/control", async (request) => {
    const { id, workId } = workRoute.parse(request.params);
    const control = workControlInput.parse(request.body);
    return service.parallel.control(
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
        await service.sessions.conversation(id),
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
      return service.parallel.exportPatch(id, workId, candidate);
    },
  );
  app.get(
    "/api/conversations/:id/work/:workId/patch/:candidate",
    async (request, reply) => {
      const { id, workId, candidate } = candidateRoute.parse(request.params);
      const bytes = await service.work.download(
        await service.sessions.conversation(id),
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
}
