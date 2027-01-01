import type { HistoryPage, View } from "../api/contracts.js";
import { hasActivityDetail } from "../sessions/activity.js";

export function publicProgress({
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

// The initial read, earlier pages and reconnects share one disclosure boundary.
// Keep the record-local call index stable even when a sibling is not inspectable.
export function desktopPage({ transcript, cursor }: HistoryPage) {
  return {
    cursor,
    transcript: transcript.map(({ id, messages }) => {
      let ordinal = 0;
      return {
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
            question,
          }) => ({
            role,
            visibleInTranscript,
            content: visibleInTranscript || toolCalls.length ? content : "",
            images: visibleInTranscript ? images : [],
            toolCalls: toolCalls.map(({ id, name, target }) => {
              const index = ordinal++;
              return {
                id,
                name,
                target,
                detail: hasActivityDetail(name) ? index : undefined,
              };
            }),
            toolCallId,
            isError,
            question,
          }),
        ),
      };
    }),
  };
}

export function desktopView({
  progress,
  command,
  transcript,
  cursor,
  ...view
}: View) {
  return {
    ...view,
    ...desktopPage({ transcript, cursor }),
    progress: publicProgress(progress),
    command: command && { state: command.state },
  };
}
