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
} from "@earendil-works/pi-ai";

// Generation hooks may be skipped on failure. The provider boundary must refuse dispatch itself.
export function guardedProvider(
  provider: Provider,
  reserve: (sessionId: string | undefined, modelId: string) => Promise<void>,
  effort?: ModelThinkingLevel,
): Provider {
  function limits(
    model: Model<Api>,
    context: TranscriptContext,
    options?: StreamOptions,
  ) {
    if (
      !model.input.includes("image") &&
      context.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "image"),
      )
    )
      throw new Error("Image input is not supported");
    return {
      // Provider threads can outlive the credential bound to a conversation run.
      disableContinuation: true,
      maxRetries: 0,
      // Keep Pi's smaller summary budget when it supplies one.
      maxTokens: Math.min(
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
        await reserve(sessionId, modelId);
        const upstream = start();
        for await (const event of upstream) {
          stream.push(event);
        }
        stream.end(await upstream.result());
      } catch {
        // No request was dispatched when admission fails; don't expose host exceptions to prompts.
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
