import { z } from "zod";
import { AppError } from "../security.js";
import { recordedQuestion } from "./choices.js";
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

// A positional argument may be sensitive, even when it looks like a word.
const commands = new Map([
  [
    "git",
    /^(?:add|apply|branch|checkout|clone|commit|diff|fetch|log|merge|pull|push|restore|show|status|switch|worktree)$/,
  ],
  ["gh", /^(?:api|issue|pr|release|repo|run)$/],
  ["cargo", /^(?:build|check|clippy|fmt|run|test)$/],
  ...["npm", "pnpm", "yarn"].map(
    (name) => [name, /^(?:add|build|ci|install|run|test)$/] as const,
  ),
]);

// Project only known subjects, never command bodies, file contents or arbitrary arguments.
function toolTarget(
  name: string,
  args: Record<string, unknown>,
  output: { redact(text: string): string },
  labels: ReadonlyMap<string, string>,
) {
  const subject =
    labels.get(name) ??
    (["read", "edit", "write"].includes(name) ? args.path : undefined);
  if (typeof subject === "string") {
    return output
      .redact(subject)
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
      .slice(0, 240)
      .toWellFormed();
  }
  if (
    (name === "bash" || name === "bash_start") &&
    typeof args.command === "string"
  ) {
    const command = output
      .redact(args.command)
      .trimStart()
      .replace(/^(?:set +-[a-z]+|cd +[\w./-]+) *(?:&&|;)\s*/, "");
    const match =
      /^([a-zA-Z][\w.+-]{0,40})(?=[ \t\r\n;|&]|$)(?:[ \t]+([a-z-]+)(?=[ \t\r\n;|&]|$))?/.exec(
        command,
      );
    if (!match) return undefined;
    const program = match[1]!,
      sub = match[2];
    return sub && commands.get(program)?.test(sub)
      ? `${program} ${sub}`
      : program;
  }
  return undefined;
}

export function transcriptEntries(
  id: string,
  entries: readonly EntryRecord[],
  output: { redact(text: string): string },
  labels: ReadonlyMap<string, string> = new Map(),
  desktop = false,
) {
  return entries.map((entry) => ({
    id: entry.id,
    messages: recordedMessages(entry).map(
      ({ message, index: messageIndex }) => {
        const visible = isConversationMessage(message);
        const narration =
          message.role === "assistant" &&
          message.content.some((p) => p.type === "toolCall");
        // The desktop requests an individual result only when it is expanded.
        const content =
          !desktop || visible || narration
            ? output.redact(messageText(message))
            : "";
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
          question: desktop ? recordedQuestion(message, entry.id) : undefined,
          reasoning:
            !desktop && message.role === "assistant"
              ? output.redact(reasoningText(message.content)).slice(-16000)
              : "",
          toolCalls:
            message.role === "assistant"
              ? message.content
                  .filter((block) => block.type === "toolCall")
                  .map((block) => ({
                    id: block.id,
                    name: block.name,
                    target: toolTarget(
                      block.name,
                      block.arguments,
                      output,
                      labels,
                    ),
                  }))
              : [],
          images:
            (desktop && !visible) || typeof message.content === "string"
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
