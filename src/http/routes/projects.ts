import { timelinePageSize, filteredPosts } from "../../projects/timeline.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AgentService } from "../../app.js";
import { identifier } from "../schema.js";

export function registerProjects(app: FastifyInstance, service: AgentService) {
  app.get("/api/project-dashboard/activity", async () =>
    service.sanitize({ posts: await service.projects.recentPosts() }),
  );
  app.get("/api/conversations/:id/deliveries", async (request) => {
    const { before } = z
      .object({ before: z.coerce.number().int().positive().optional() })
      .parse(request.query);
    return service.sanitize(
      await service.projects.deliveries(
        identifier.parse(request.params).id,
        before,
      ),
    );
  });
  app.get("/api/conversations/:id/project-source", async (request) => {
    const { entryId, offset } = z
      .object({
        entryId: z.coerce.number().int().positive(),
        offset: z.coerce.number().int().nonnegative().default(0),
      })
      .parse(request.query);
    return service.sanitize(
      await service.projects.reference(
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
      const owner = await service.sessions.conversation(
        identifier.parse(request.params).id,
      );
      const project = await service.team.read(owner);
      return service.sanitize(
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
    return service.sanitize(
      await service.projects.timeline(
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
    return service.sanitize(await service.projects.dashboard(since));
  });
}
