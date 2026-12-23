import { z } from "zod";
import { AppError } from "../security.js";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  ResetEntry,
  type Cursor,
  type EntryRecord,
  type InboxState,
} from "@earendil-works/pi-durable";

export const resumePrompt =
  "実行を中断しました。Shell・CLI・外部更新は完了した可能性があります。履歴と作業ファイルを確認し、通常の CLI/API で状態を調べてから続けてください。判断できない場合は利用者に確認し、同じ更新を無条件に再送しないでください。\n\n状態を確認して、前の依頼を続けてください。";

export function recordedMessages(entry: EntryRecord) {
  return (entry.model ?? []).flatMap((message, index) => {
    if (message.role === "user") {
      if (
        entry.kind === "agent.project-followup" ||
        CompactionEntry.is(entry) ||
        ResetEntry.is(entry)
      )
        return [];
      if (entry.kind === "agent.resume") {
        // The first block is the recovery instruction. A second block is the user's own note.
        if (!Array.isArray(message.content) || message.content.length < 2)
          return [];
        return [
          { message: { ...message, content: message.content.slice(1) }, index },
        ];
      }
    }
    return [{ message, index }];
  });
}

export function recordedInput(entry: EntryRecord) {
  return recordedMessages(entry).find(({ message }) => message.role === "user")
    ?.message;
}

export function queuedInputs(inbox: InboxState | undefined) {
  return (
    inbox?.items.flatMap((item) =>
      "content" in item && item.entry?.kind === "agent.user-input"
        ? [item]
        : [],
    ) ?? []
  );
}

export function isConversationMessage(message: Message): boolean {
  if (message.role === "user") return true;
  if (message.role !== "assistant") return false;
  // Pi ends a turn on these reasons, except when toolUse starts another round.
  return (
    message.stopReason === "stop" ||
    message.stopReason === "length" ||
    (message.stopReason === "toolUse" &&
      !message.content.some((part) => part.type === "toolCall"))
  );
}

export function messageText(message: Pick<Message, "content">): string {
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

export function encodeCursor(cursor: object | undefined | null) {
  return cursor
    ? Buffer.from(JSON.stringify(cursor)).toString("base64url")
    : null;
}

export function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(
      JSON.parse(Buffer.from(cursor, "base64url").toString()),
    );
  } catch {
    throw new AppError(400, "履歴の検索位置が不正です");
  }
}

const entryCursor = z.record(z.string(), z.json());

export function transcriptCursor(value: string | undefined) {
  return value === undefined
    ? undefined
    : (decodeCursor(value, entryCursor) as Cursor);
}

export function reasoningText(content: AssistantMessage["content"]) {
  return content
    .flatMap((block) =>
      block.type === "thinking" && !block.redacted ? [block.thinking] : [],
    )
    .join("\n");
}

export function transcriptEntries(
  id: string,
  entries: readonly EntryRecord[],
  output: { redact(text: string): string; sanitize(value: unknown): unknown },
) {
  return entries.map((entry) => ({
    id: entry.id,
    messages: recordedMessages(entry).map(
      ({ message, index: messageIndex }) => {
        const content = output.redact(messageText(message));
        const visible = isConversationMessage(message);
        return {
          role: message.role,
          visibleInTranscript: visible,
          timestamp: message.timestamp,
          ...(message.role === "assistant" && message.model
            ? { model: message.model }
            : {}),
          ...(message.role === "assistant" &&
          message.thinkingLevel &&
          message.thinkingLevel !== "off"
            ? { effort: message.thinkingLevel }
            : {}),
          isError: message.role === "toolResult" ? message.isError : false,
          toolName: message.role === "toolResult" ? message.toolName : null,
          toolCallId: message.role === "toolResult" ? message.toolCallId : null,
          reasoning:
            message.role === "assistant"
              ? output.redact(reasoningText(message.content)).slice(-16000)
              : "",
          toolCalls:
            message.role === "assistant"
              ? message.content
                  .filter((block) => block.type === "toolCall")
                  .map((block) => ({
                    id: block.id,
                    name: block.name,
                    argsText: output
                      .redact(JSON.stringify(output.sanitize(block.arguments)))
                      .slice(0, 2000),
                  }))
              : [],
          images:
            typeof message.content === "string"
              ? []
              : message.content.flatMap((block, blockIndex) =>
                  block.type === "image"
                    ? [
                        {
                          url: `/api/conversations/${id}/images?entry=${entry.id}&message=${messageIndex}&block=${blockIndex}`,
                        },
                      ]
                    : [],
                ),
          // The transcript is authoritative for displayed messages, even after reconnect.
          content: visible ? content : content.slice(-16000),
        };
      },
    ),
  }));
}
