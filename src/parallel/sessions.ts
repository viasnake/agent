import { type retryInput } from "./anchor.js";
import { type workControlInput, type Plan } from "./state.js";
import type { z } from "zod";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AppError, byteHash } from "../security.js";
import type { AgentService } from "../app.js";

export class ParallelSessions {
  constructor(
    private readonly app: Pick<
      AgentService,
      "exclusive" | "runner" | "runs" | "sessions" | "toolConversation" | "work"
    >,
  ) {}

  async start(piId: ConversationId, plan: Plan, signal?: AbortSignal) {
    const owner = await this.app.exclusive(async () => {
      signal?.throwIfAborted();
      const id = await this.app.toolConversation(piId),
        active = this.app.runs.get(id)!;
      const session = await this.app.sessions.conversation(id);
      const workId = await this.app.work.start(
        session,
        plan,
        {
          model: active.model.model,
          ...(active.model.configId
            ? { connection: active.model.configId }
            : {}),
          ...(session.effort ? { effort: session.effort } : {}),
        },
        { deadline: active.deadlineAt, limit: active.limits.modelRequests },
        active.limits.modelRequests - session.requests,
        active.limits.commandSeconds,
      );
      return { id, piId, workId };
    });
    return this.app.work.wait(owner, owner.workId);
  }

  async retry(
    piId: ConversationId,
    args: z.infer<typeof retryInput>,
    signal?: AbortSignal,
  ) {
    const owner = await this.app.exclusive(async () => {
      signal?.throwIfAborted();
      const id = await this.app.toolConversation(piId);
      const owner = { id, piId };
      if (
        (await this.app.work.view(owner)).find((w) => w.id === args.id)
          ?.status !== "failed"
      )
        throw new AppError(409, "失敗した作業を指定してください");
      const run = this.app.runs.get(id)!;
      await this.app.work.resume(owner, args, {
        deadline: run.deadlineAt,
        limit: run.limits.modelRequests,
      });
      return owner;
    });
    return this.app.work.wait(owner, args.id);
  }

  async control(
    id: string,
    workId: string,
    action:
      | "pause"
      | "cancel"
      | "resume"
      | Extract<z.infer<typeof workControlInput>, { action: "repair" }>,
  ) {
    return this.app.exclusive(async () => {
      const owner = await this.app.sessions.conversation(id);
      if (typeof action === "object") {
        const current = (await this.app.work.view(owner)).find(
          (w) => w.id === workId,
        );
        if (
          current?.status !== "failed" ||
          current.revision !== action.revision
        )
          throw new AppError(
            409,
            "作業の状態が変わりました。最新の検証結果を確認してください",
          );
        await this.app.work.resume(owner, {
          id: workId,
          path: action.path,
          guidance: action.guidance,
        });
      } else if (action === "resume")
        await this.app.work.resume(owner, { id: workId });
      else await this.app.work.control(owner, workId, action);
      return { id: workId };
    });
  }

  async exportPatch(
    id: string,
    workId: string,
    candidate: string,
    signal?: AbortSignal,
  ) {
    return this.app.exclusive(async () => {
      const owner = await this.app.sessions.conversation(id);
      signal?.throwIfAborted();
      const bytes = await this.app.work.download(owner, workId, candidate);
      await this.app.runner.ready();
      const result = await this.app.runner.call(
        id,
        "export_patch",
        { candidate, data: bytes.toString("base64") },
        signal,
      );
      if (!result.path) throw new Error("Missing exported path");
      return { path: result.path, sha256: byteHash(bytes) };
    });
  }
}
