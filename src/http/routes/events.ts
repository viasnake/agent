import type { FastifyInstance } from "fastify";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { View } from "../../api/contracts.js";
import type { AgentService } from "../../app.js";
import { AppError } from "../../security.js";
import { identifier } from "../schema.js";

function publicProgress({
  partial,
  note,
  compacting,
  generating,
  tools,
}: View["progress"]) {
  return {
    partial,
    note,
    compacting,
    generating,
    tools: tools.map(({ callId, name, status }) => ({ callId, name, status })),
  };
}

// Reconnects and entry changes use full snapshots. Keep the same disclosure
// boundary on these events as on the incremental progress stream.
function snapshot({ progress, transcript, command, work, ...view }: View) {
  return {
    ...view,
    progress: publicProgress(progress),
    command: command && { state: command.state },
    work: work.map(({ id, status, assignments }) => ({
      id,
      status,
      assignments: assignments.map(({ path }) => ({ path })),
    })),
    transcript: transcript.map(({ id, messages }) => ({
      id,
      messages: messages.map(
        ({
          role,
          visibleInTranscript,
          content,
          images,
          toolCalls,
          toolCallId,
          isError,
        }) => ({
          role,
          visibleInTranscript,
          content: visibleInTranscript || toolCalls.length ? content : "",
          images: visibleInTranscript ? images : [],
          toolCalls: toolCalls.map(({ id, name, target }) => ({
            id,
            name,
            target,
          })),
          toolCallId,
          isError,
        }),
      ),
    })),
  };
}

export function registerEvents(
  app: FastifyInstance,
  service: AgentService,
  sessionValid: (token: string) => boolean,
  isClosing: () => boolean,
) {
  const maxStreams = 8;
  const streamClosers = new Set<() => void>();
  app.addHook("preClose", async () => {
    for (const close of streamClosers) close();
  });
  app.get("/api/conversations/:id/events", async (request, reply) => {
    const { id } = identifier.parse(request.params),
      pi = await service.sessions.piConversation(id);
    const harness = service.harness,
      watch = await pi.watch(ctx, { min: 1, max: 1 }),
      token = request.cookies.agent_session!;
    if (isClosing()) {
      await watch.stop();
      throw new AppError(503, "サービスを停止しています");
    }
    // Other subscriptions can open while Pi creates the watcher.
    if (streamClosers.size >= maxStreams) {
      await watch.stop();
      throw new AppError(429, "進捗接続の上限に達しました");
    }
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
      clearInterval(heartbeat);
      service.notifications.delete(changed);
      void watch.stop();
      reply.raw.end();
    };
    const valid = () =>
      service.healthy() && service.harness === harness && sessionValid(token);
    let refresh = true;
    let lastEntry = watch.value.entries.at(-1)?.id;
    let lastProgress: string | undefined;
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
          const entry = watch.value.entries.at(-1)?.id;
          const full = refresh || entry !== lastEntry;
          refresh = false;
          lastEntry = entry;
          let wire: string;
          if (full) {
            lastProgress = undefined;
            const view = await service.history.view(id);
            wire = `event: snapshot\ndata: ${JSON.stringify(service.sanitize(snapshot(view)))}\n\n`;
          } else {
            // Send only public reply text and state between entries.
            const progress = await service.history.progress(pi.id);
            const data = JSON.stringify(
              service.sanitize({ id, ...publicProgress(progress) }),
            );
            if (data === lastProgress) continue;
            lastProgress = data;
            wire = `event: progress\ndata: ${data}\n\n`;
          }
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
      if (!changedId || changedId === id) {
        // Session status, pending inputs and project updates can change without an entry.
        refresh = true;
        void send();
      }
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
}
