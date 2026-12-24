import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  Provider,
  Api,
  Model,
  StreamOptions,
  TranscriptContext,
  AssistantMessage,
  AssistantMessageEventStream,
  ModelThinkingLevel,
  Message,
} from "@earendil-works/pi-ai";

// Leave space for both the summary and a response on small-context models.
export function compaction(window: number) {
  const { reserveTokens, keepRecentTokens } = DEFAULT_COMPACTION_POLICY;
  if (
    window <= 0 ||
    (window >= reserveTokens * 4 && window >= keepRecentTokens * 2)
  )
    return null;
  return {
    reserveTokens: Math.max(1, Math.min(reserveTokens, Math.floor(window / 4))),
    keepRecentTokens: Math.min(keepRecentTokens, Math.floor(window / 2)),
  };
}

export function hasImage({ content }: Pick<Message, "content">) {
  return (
    Array.isArray(content) && content.some((part) => part.type === "image")
  );
}

// Generation hooks may be skipped on failure. The provider boundary must refuse dispatch itself.
export function guardedProvider(
  provider: Provider,
  reserve: (
    sessionId: string | undefined,
    modelId: string,
  ) => Promise<void | ((message: AssistantMessage) => Promise<void>)>,
  effort?: ModelThinkingLevel,
): Provider {
  function limits(
    model: Model<Api>,
    context: TranscriptContext,
    options?: StreamOptions,
  ) {
    if (!model.input.includes("image") && context.messages.some(hasImage))
      throw new Error("Image input is not supported");
    return {
      // Provider threads can outlive the credential bound to a conversation run.
      disableContinuation: true,
      maxRetries: 0,
      // Keep Pi's smaller summary budget when it supplies one.
      maxTokens: Math.min(
        compaction(model.contextWindow)?.reserveTokens ??
          DEFAULT_COMPACTION_POLICY.reserveTokens,
        8192,
        model.maxTokens > 0 ? model.maxTokens : 8192,
        options?.maxTokens ?? 8192,
      ),
    };
  }
  function guarded(
    start: () => AssistantMessageEventStream,
    sessionId: string | undefined,
    modelId: string,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        const record = await reserve(sessionId, modelId);
        const upstream = start();
        // A terminal event resolves result() too. Publish it only after saving
        // the same result Pi will consume, including streams that only end().
        let terminal;
        for await (const event of upstream) {
          if (event.type === "done" || event.type === "error") terminal = event;
          else stream.push(event);
        }
        const message = await upstream.result();
        if (record) await record(message);
        if (terminal) stream.push(terminal);
        stream.end(message);
      } catch {
        // Don't expose host exceptions to prompts.
        const error: AssistantMessage = {
          role: "assistant",
          api: "host-gate",
          provider: provider.id,
          model: "",
          content: [],
          stopReason: "error",
          errorMessage: "HOST_GATE: dispatch refused",
          timestamp: Date.now(),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        stream.push({ type: "error", reason: "error", error });
        stream.end(error);
      }
    })();
    return stream;
  }
  return {
    ...provider,
    stream: (model, context, options) =>
      guarded(
        () =>
          provider.stream(
            model,
            context,
            Object.assign({}, options, limits(model, context, options)),
          ),
        options?.sessionId,
        model.id,
      ),
    streamSimple: (model, context, options) =>
      guarded(
        () =>
          provider.streamSimple(model, context, {
            ...options,
            ...limits(model, context, options),
            ...(effort
              ? { reasoning: effort === "off" ? undefined : effort }
              : {}),
          }),
        options?.sessionId,
        model.id,
      ),
  };
}
